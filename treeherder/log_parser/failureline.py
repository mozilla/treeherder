import json
import logging
import re
from collections import defaultdict
from contextlib import closing
from itertools import islice

import newrelic.agent
from django.conf import settings
from django.db import transaction
from django.db.utils import DataError, IntegrityError, OperationalError
from requests.exceptions import HTTPError

from treeherder.etl.text import astral_filter
from treeherder.model.models import FailureLine, Group, GroupStatus, JobLog
from treeherder.utils.http import ITER_LINES_CHUNK_SIZE, make_request

logger = logging.getLogger(__name__)


def store_failure_lines(job_log):
    log_iter = fetch_log(job_log)
    if not log_iter:
        return False
    # Only FAILURE_LINES_CUTOFF + 1 records are consumed; close the streamed
    # response as soon as they are, rather than when the generator is collected.
    with closing(log_iter):
        return write_failure_lines(job_log, log_iter)


def fetch_log(job_log):
    """Return an iterator of parsed JSON records from the errorsummary log, or
    ``None`` if the log is missing or empty.

    The log is streamed line by line rather than downloaded whole: only
    ``FAILURE_LINES_CUTOFF + 1`` records are ever consumed, and a large
    errorsummary log would otherwise cost several times its decompressed size
    in memory before the first line is parsed.
    """
    try:
        response = make_request(job_log.url, stream=True)
    except HTTPError as e:
        job_log.update_status(JobLog.FAILED)
        if e.response is not None and e.response.status_code in (403, 404):
            logger.warning("Unable to retrieve log for %s: %s", job_log.url, e)
            return
        raise

    log_iter = _iter_json_lines(response, job_log.url)
    try:
        first = next(log_iter)
    except StopIteration:
        # Nothing to store. Mark it parsed so it isn't left pending forever.
        logger.info("Errorsummary log %s has no usable records", job_log.url)
        job_log.update_status(JobLog.PARSED)
        return

    return _prepend(first, log_iter)


def _prepend(first, rest):
    """Yield ``first`` then everything from ``rest``, closing ``rest`` (and
    with it the underlying HTTP response) when this generator is closed."""
    try:
        yield first
        yield from rest
    finally:
        rest.close()


# A crash record's ``stackwalk_stdout`` can be tens of MB (a stack overflow lists
# every recursive frame); a 36 MB one was seen in a wpt job. Reading a line that
# long costs several times its size per worker process, and with seven workers per
# pod already close to their memory limit, a few such lines crash the pod, and the
# redelivered task crashes the next one. Longer lines are never held whole: only
# their start and end are kept, and the record is rebuilt from those (see
# ``_salvage_oversized_line``). The largest normal records seen are about 650 KB.
MAX_ERRORSUMMARY_LINE_BYTES = 2 * 1024 * 1024
OVERSIZED_LINE_HEAD_BYTES = 64 * 1024
OVERSIZED_LINE_TAIL_BYTES = 64 * 1024


class _OversizedLine:
    """The first and last bytes of a line too long to keep, and its length."""

    def __init__(self, start):
        self.head = bytes(start[:OVERSIZED_LINE_HEAD_BYTES])
        self.tail = bytes(start[-OVERSIZED_LINE_TAIL_BYTES:])
        self.size = len(start)

    def add(self, piece):
        self.size += len(piece)
        self.tail = (self.tail + piece)[-OVERSIZED_LINE_TAIL_BYTES:]


def _iter_raw_lines(response):
    """Yield the newline-separated lines of a streamed response as bytes, or as
    an ``_OversizedLine`` for a line longer than ``MAX_ERRORSUMMARY_LINE_BYTES``,
    so memory use stays bounded however long a line is.

    ``Response.iter_lines`` can't be used: it holds the whole of a line. Only
    ``\n`` separates records, since JSON strings can't contain a raw newline.
    """
    buf = bytearray()
    oversized = None
    for chunk in response.iter_content(chunk_size=ITER_LINES_CHUNK_SIZE):
        start = 0
        while True:
            end = chunk.find(b"\n", start)
            piece = chunk[start:] if end == -1 else chunk[start:end]
            if oversized is not None:
                oversized.add(piece)
            else:
                buf += piece
                if len(buf) > MAX_ERRORSUMMARY_LINE_BYTES:
                    oversized = _OversizedLine(buf)
                    buf = bytearray()
            if end == -1:
                break
            yield oversized if oversized is not None else bytes(buf)
            buf = bytearray()
            oversized = None
            start = end + 1
    if oversized is not None:
        yield oversized
    elif buf:
        yield bytes(buf)


def _iter_json_lines(response, url=None):
    """Yield one record per usable non-blank line of a streamed response,
    closing the connection when the consumer stops iterating.

    A line that isn't valid JSON, or a record that can't be stored (see
    ``_is_usable_record``), is skipped rather than raised: one bad line used to
    lose the whole log, since ``ValueError`` isn't retried and the log was left
    pending. Skipped records don't count toward ``FAILURE_LINES_CUTOFF``.
    """
    skipped = 0
    try:
        with response:
            for raw_line in _iter_raw_lines(response):
                if isinstance(raw_line, _OversizedLine):
                    record = _salvage_oversized_line(raw_line)
                    usable = _is_usable_record(record)
                    logger.warning(
                        "Errorsummary line of %d bytes in %s is over the %d byte limit; %s",
                        raw_line.size,
                        url,
                        MAX_ERRORSUMMARY_LINE_BYTES,
                        "stored a truncated record" if usable else "skipped it",
                    )
                    if usable:
                        yield record
                    continue
                # Decode per line (rather than using ``response.text``) so unicode line
                # separators inside a JSON string are not treated as record boundaries,
                # and so malformed bytes cannot break the rest of the log.
                line = raw_line.decode("utf-8", "replace").strip()
                if not line:
                    continue
                try:
                    record = json.loads(line)
                except ValueError:
                    record = None
                if _is_usable_record(record):
                    yield record
                else:
                    skipped += 1
    finally:
        # Runs when the log is exhausted and when the consumer stops early.
        if skipped:
            newrelic.agent.add_custom_attribute("errorsummary_skipped_records", skipped)
            logger.warning(
                "Skipped %d unusable errorsummary record%s in %s",
                skipped,
                "" if skipped == 1 else "s",
                url,
            )


def _is_usable_record(record):
    """Whether ``record`` has what ``create`` needs to store it: an ``action``;
    an integer ``line`` for a failure line; a ``group`` path for a group result.
    Records with an action that isn't stored are passed on, since ``create``
    reports those itself."""
    if not isinstance(record, dict) or not isinstance(record.get("action"), str):
        return False
    action = record["action"]
    if action == "group_result":
        return isinstance(record.get("group"), str)
    if action in FailureLine.ACTION_LIST:
        line = record.get("line")
        return isinstance(line, int) and not isinstance(line, bool)
    return True


_JSON_STRING = r'"(?:[^"\\]|\\.)*"'
_JSON_SCALAR = rf"{_JSON_STRING}|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|true|false|null"
# A key and a scalar (or flat array) value, starting at the ``{`` or ``,`` before
# it. Inside a JSON string every ``"`` is escaped, so ``, "key":`` only matches
# the record's own structure.
# A flat array of scalars. Items must be comma-separated: an optional comma would
# let a run of digits split into numbers in exponentially many ways.
_JSON_FLAT_ARRAY = rf"\[\s*(?:(?:{_JSON_SCALAR})(?:\s*,\s*(?:{_JSON_SCALAR}))*)?\s*\]"
_JSON_MEMBER = re.compile(rf"[{{,]\s*({_JSON_STRING})\s*:\s*({_JSON_SCALAR}|{_JSON_FLAT_ARRAY})\s*")
# A key whose string value runs past the end of the kept head.
_JSON_UNTERMINATED_MEMBER = re.compile(rf'[{{,]\s*({_JSON_STRING})\s*:\s*"((?:[^"\\]|\\.)*)\\?$')
# A trailing ``\u`` escape cut short, and a surrogate pair's first half left
# without its second (either missing or itself cut short).
_PARTIAL_ESCAPE = re.compile(r"(?:\\u[dD][89abAB][0-9a-fA-F]{2})?(?:\\u[0-9a-fA-F]{0,3})?$")


def _salvage_oversized_line(line):
    """Rebuild a record from the start and end of a line too long to keep.

    The keys whose values were kept whole are recovered from both ends, and the
    value cut off by the end of the head (in practice ``stackwalk_stdout``) keeps
    its start, followed by a note that it was truncated. Returns ``None`` when
    ``action`` or ``line`` can't be recovered, as the record can't be stored
    without them.
    """
    head = line.head.decode("utf-8", "replace").lstrip()
    tail = line.tail.decode("utf-8", "replace").rstrip()
    record = {}

    # From the start: consecutive members after the opening brace.
    pos = 0
    if head.startswith("{"):
        while match := _JSON_MEMBER.match(head, pos):
            record[json.loads(match[1])] = json.loads(match[2])
            pos = match.end()
        if partial := _JSON_UNTERMINATED_MEMBER.match(head, pos):
            value = _PARTIAL_ESCAPE.sub("", partial[2])
            try:
                text = json.loads(f'"{value}"')
            except ValueError:
                text = ""
            record[json.loads(partial[1])] = (
                f"{text}\n[truncated: errorsummary line was {line.size} bytes]"
            )

    # From the end: the run of members that closes the record.
    if tail.endswith("}"):
        closing_run = {}
        previous_end = None
        for match in _JSON_MEMBER.finditer(tail):
            if match.start() != previous_end:
                closing_run = {}
            closing_run[json.loads(match[1])] = json.loads(match[2])
            previous_end = match.end()
        if previous_end == len(tail) - 1:
            for key, value in closing_run.items():
                record.setdefault(key, value)

    if "action" not in record or not isinstance(record.get("line"), int):
        return None
    return record


def write_failure_lines(job_log, log_iter):
    failure_lines = []
    failure_lines_cutoff = settings.FAILURE_LINES_CUTOFF
    log_list = list(islice(log_iter, failure_lines_cutoff + 1))

    if len(log_list) > failure_lines_cutoff:
        # Alter the N+1th log line to indicate the list was truncated.
        log_list[-1].update(action="truncated")

    transformer = None
    # Catch outside the atomic block so it rolls back before the handlers run.
    try:
        with transaction.atomic():
            failure_lines = create(job_log, log_list)
    except DataError as e:
        mark_data_error(job_log, e)
    except OperationalError as e:
        logger.warning("Got OperationalError inserting failure_line")
        # Retry iff this error is the "incorrect String Value" error
        if e.args[0] == 1366:
            # Sometimes get an error if we can't save a string as MySQL pseudo-UTF8
            transformer = replace_astral
        else:
            raise
    except IntegrityError:
        logger.warning("Got IntegrityError inserting failure_line")

        def exclude_lines(log_list):
            exclude = set(
                FailureLine.objects.filter(
                    job_log=job_log, line__in=[item["line"] for item in log_list]
                ).values_list("line", flat=True)
            )
            return (item for item in log_list if item["line"] not in exclude)

        transformer = exclude_lines

    # If we hit an error that might be solved by transofrming the data then retry
    if transformer is not None:
        try:
            with transaction.atomic():
                log_list = list(transformer(log_list))
                failure_lines = create(job_log, log_list)
        except DataError as e:
            mark_data_error(job_log, e)

    return failure_lines


def mark_data_error(job_log, error):
    """Nothing from this log was stored. Mark it FAILED rather than leaving it
    PENDING, so the loss is visible. The bad value is in the log itself, so a
    reparse would hit the same DataError; this records the loss rather than
    queueing a retry."""
    newrelic.agent.notice_error()
    logger.error("Got DataError inserting failure_line: %s for job_log: %s", error.args, job_log)
    job_log.update_status(JobLog.FAILED)


_failure_line_keys = [
    "action",
    "line",
    "test",
    "subtest",
    "status",
    "expected",
    "message",
    "signature",
    "level",
    "stack",
    "stackwalk_stdout",
    "stackwalk_stderr",
    "known_intermittent",
]


def get_kwargs(failure_line):
    return {key: failure_line[key] for key in _failure_line_keys if key in failure_line}


def create_failure_line(job_log, failure_line):
    return FailureLine.objects.create(
        repository=job_log.job.repository,
        job_guid=job_log.job.guid,
        job_log=job_log,
        **get_kwargs(failure_line),
    )


def create_group_result(job_log, line):
    group_path = line["group"]

    # Log to New Relic if it's not in a form we like.  We can enter
    # Bugs to upstream to remedy them.
    if "\\" in group_path or len(group_path) > 255:
        newrelic.agent.record_custom_event(
            "malformed_test_group",
            {
                "message": "Group paths must be relative, with no backslashes and <255 chars",
                "group": line["group"],
                "group_path": group_path,
                "length": len(group_path),
                "repository": job_log.job.repository,
                "job_guid": job_log.job.guid,
            },
        )
    else:
        group, _ = Group.objects.get_or_create(name=group_path[:255])
        duration = line.get("duration", 0)
        if type(duration) not in [float, int]:
            duration = 0
        else:
            duration = int(duration)
        # duration > 2 hours (milliseconds) or negative, something is wrong
        if duration > 7200 * 1000 or duration < 0:
            duration = 0
        duration = int(duration / 1000)
        GroupStatus.objects.create(
            job_log=job_log,
            group=group,
            status=GroupStatus.get_status(line["status"]),
            duration=duration,
        )


def store_group_results(job_log, group_results):
    """Store a log's group results in their own savepoint, so that a
    ``DataError`` here (for example an exhausted ``group_status`` id sequence,
    bug 2084135) loses only the group results instead of rolling back the log's
    failure lines and parse status too.

    Other database errors (deadlocks, lock timeouts, duplicate keys) are left to
    propagate so the parse task retries rather than marking the log PARSED with
    its group results missing."""
    try:
        with transaction.atomic():
            for group in group_results:
                create_group_result(job_log, group)
    except DataError as e:
        newrelic.agent.notice_error()
        logger.error("Failed to store group results for job_log %s: %s", job_log.id, e)


def create(job_log, log_list):
    # Split the lines of this log between group_results and failure_lines because we
    # store them in separate tables.
    group_results = []
    failure_lines = []
    for line in log_list:
        action = line["action"]
        if action not in FailureLine.ACTION_LIST:
            newrelic.agent.record_custom_event("unsupported_failure_line_action", line)
            # Unfortunately, these errors flood the logs, but we want to report any
            # others that we didn't expect.  We know about the following action we choose
            # to ignore.
            if action != "test_groups":
                logger.exception(ValueError(f"Unsupported FailureLine ACTION: {action}"))
        elif action == "group_result":
            group_results.append(line)
        else:
            failure_lines.append(line)

    store_group_results(job_log, group_results)

    failure_line_results = [
        create_failure_line(job_log, failure_line) for failure_line in failure_lines
    ]
    job_log.update_status(JobLog.PARSED)
    return failure_line_results


def replace_astral(log_list):
    for item in log_list:
        for key in [
            "test",
            "subtest",
            "message",
            "stack",
            "stackwalk_stdout",
            "stackwalk_stderr",
        ]:
            if key in item:
                item[key] = astral_filter(item[key])
        yield item


def get_group_results(repository, push):
    groups = Group.objects.filter(
        job_logs__job__push__revision=push.revision,
        job_logs__job__push__repository=repository,
        group_result__status__in=[GroupStatus.OK, GroupStatus.ERROR],
    ).values(
        "group_result__status",
        "name",
        "job_logs__job__taskcluster_metadata__task_id",
    )

    by_task_id = defaultdict(dict)
    for group in groups:
        by_task_id[group["job_logs__job__taskcluster_metadata__task_id"]][group["name"]] = bool(
            GroupStatus.STATUS_LOOKUP[group["group_result__status"]] == "OK"
        )

    return by_task_id
