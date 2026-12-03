import json

import pytest
import responses
from django.conf import settings
from django.db import connection
from django.db.utils import DataError, OperationalError
from requests.exceptions import HTTPError

from treeherder.log_parser import failureline
from treeherder.log_parser.failureline import get_group_results, write_failure_lines

# Imported before the test_job fixture replaces tasks.parse_logs with a mock.
from treeherder.log_parser.tasks import parse_logs, store_failure_lines
from treeherder.model.models import FailureLine, Group, GroupStatus, Job, JobLog

from ..sampledata import SampleData


def test_store_error_summary(activate_responses, test_repository, test_job):
    log_path = SampleData().get_log_path("plain-chunked_errorsummary.log")
    log_url = "http://my-log.mozilla.org"

    with open(log_path) as log_handler:
        responses.add(responses.GET, log_url, body=log_handler.read(), status=200)

    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    store_failure_lines(log_obj)

    assert FailureLine.objects.count() == 1

    failure = FailureLine.objects.get(pk=1)

    assert failure.job_guid == test_job.guid

    assert failure.repository == test_repository


def test_store_error_summary_default_group(activate_responses, test_repository, test_job):
    log_path = SampleData().get_log_path("plain-chunked_errorsummary.log")
    log_url = "http://my-log.mozilla.org"

    with open(log_path) as log_handler:
        resp_body = json.load(log_handler)

    resp_body["group"] = "default"
    responses.add(responses.GET, log_url, body=json.dumps(resp_body), status=200)

    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    store_failure_lines(log_obj)

    assert FailureLine.objects.count() == 1


def test_store_error_summary_truncated(activate_responses, test_repository, test_job, monkeypatch):
    log_path = SampleData().get_log_path("plain-chunked_errorsummary_10_lines.log")
    log_url = "http://my-log.mozilla.org"

    monkeypatch.setattr(settings, "FAILURE_LINES_CUTOFF", 5)

    with open(log_path) as log_handler:
        responses.add(responses.GET, log_url, body=log_handler.read(), status=200)

    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    store_failure_lines(log_obj)

    assert FailureLine.objects.count() == 5 + 1

    failure = FailureLine.objects.get(action="truncated")

    assert failure.job_guid == test_job.guid

    assert failure.repository == test_repository


def test_store_error_summary_astral(activate_responses, test_repository, test_job):
    log_path = SampleData().get_log_path("plain-chunked_errorsummary_astral.log")
    log_url = "http://my-log.mozilla.org"

    with open(log_path, encoding="utf8") as log_handler:
        responses.add(
            responses.GET,
            log_url,
            content_type="text/plain;charset=utf-8",
            body=log_handler.read(),
            status=200,
        )

    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    store_failure_lines(log_obj)

    assert FailureLine.objects.count() == 1

    failure = FailureLine.objects.get(pk=1)

    assert failure.job_guid == test_job.guid

    assert failure.repository == test_repository

    assert (
        failure.test == "toolkit/content/tests/widgets/test_videocontrols_video_direction.html 🍆"
    )
    assert failure.subtest == "Test timed out. 𐂁"
    assert failure.message == "󰅑"
    assert failure.stack.endswith("󰅑")
    assert failure.stackwalk_stdout is None
    assert failure.stackwalk_stderr is None


def test_store_error_summary_404(activate_responses, test_repository, test_job):
    log_path = SampleData().get_log_path("plain-chunked_errorsummary.log")
    log_url = "http://my-log.mozilla.org"

    with open(log_path) as log_handler:
        responses.add(responses.GET, log_url, body=log_handler.read(), status=404)

    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    store_failure_lines(log_obj)

    log_obj.refresh_from_db()
    assert log_obj.status == JobLog.FAILED


def test_store_error_summary_500(activate_responses, test_repository, test_job):
    log_path = SampleData().get_log_path("plain-chunked_errorsummary.log")
    log_url = "http://my-log.mozilla.org"

    with open(log_path) as log_handler:
        responses.add(responses.GET, log_url, body=log_handler.read(), status=500)

    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    with pytest.raises(HTTPError):
        store_failure_lines(log_obj)

    log_obj.refresh_from_db()
    assert log_obj.status == JobLog.FAILED


def test_store_error_summary_duplicate(activate_responses, test_repository, test_job, mock_parser):
    log_url = "http://my-log.mozilla.org"
    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    write_failure_lines(
        log_obj, [{"action": "log", "level": "debug", "message": "test", "line": 1}]
    )
    write_failure_lines(
        log_obj,
        [
            {"action": "log", "level": "debug", "message": "test", "line": 1},
            {"action": "log", "level": "debug", "message": "test 1", "line": 2},
        ],
    )

    assert FailureLine.objects.count() == 2


def test_store_error_summary_duplicate_then_data_error_marks_log_failed(
    activate_responses, test_repository, test_job, mock_parser
):
    # The duplicate line 1 raises IntegrityError on the first pass; the retry
    # skips it and then hits the DataError from line 2's too-long level.
    log_url = "http://my-log.mozilla.org"
    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    write_failure_lines(
        log_obj, [{"action": "log", "level": "debug", "message": "test", "line": 1}]
    )
    write_failure_lines(
        log_obj,
        [
            {"action": "log", "level": "debug", "message": "test", "line": 1},
            {"action": "log", "level": "x" * 20, "message": "test 1", "line": 2},
        ],
    )

    assert FailureLine.objects.count() == 1
    log_obj.refresh_from_db()
    assert log_obj.status == JobLog.FAILED


def test_store_error_summary_group_status(activate_responses, test_repository, test_job):
    log_path = SampleData().get_log_path("mochitest-browser-chrome_errorsummary.log")
    log_url = "http://my-log.mozilla.org"

    with open(log_path) as log_handler:
        responses.add(responses.GET, log_url, body=log_handler.read(), status=200)

    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)
    store_failure_lines(log_obj)

    assert FailureLine.objects.count() == 5

    ok_groups = Group.objects.filter(group_result__status=GroupStatus.OK)
    error_groups = Group.objects.filter(group_result__status=GroupStatus.ERROR)

    assert ok_groups.count() == 26
    assert error_groups.count() == 3
    assert log_obj.groups.count() == 29

    assert log_obj.groups.all().first().name == "dom/base/test/browser.ini"
    assert ok_groups.first().name == "dom/base/test/browser.ini"
    assert error_groups.first().name == "dom/workers/test/browser.ini"


def test_group_status_duration(activate_responses, test_repository, test_job):
    log_path = SampleData().get_log_path("mochitest-browser-chrome_errorsummary.log")
    log_url = "http://my-log.mozilla.org"

    with open(log_path) as log_handler:
        responses.add(responses.GET, log_url, body=log_handler.read(), status=200)

    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)
    store_failure_lines(log_obj)

    assert FailureLine.objects.count() == 5

    ok_groups = Group.objects.filter(group_result__duration__gt=0)
    error_groups = Group.objects.filter(group_result__duration=0)

    assert ok_groups.count() == 27
    assert error_groups.count() == 2
    assert log_obj.groups.count() == 29


def test_get_group_results(activate_responses, test_job):
    log_path = SampleData().get_log_path("mochitest-browser-chrome_errorsummary.log")
    log_url = "http://my-log.mozilla.org"

    with open(log_path) as log_handler:
        responses.add(responses.GET, log_url, body=log_handler.read(), status=200)

    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)
    store_failure_lines(log_obj)

    groups = get_group_results(test_job.repository, test_job.push)
    task_groups = groups["V3SVuxO8TFy37En_6HcXLs"]

    assert task_groups["dom/base/test/browser.ini"]


def test_get_group_results_with_colon(activate_responses, test_job):
    log_path = SampleData().get_log_path("xpcshell-errorsummary-with-colon.log")
    log_url = "http://my-log.mozilla.org"

    with open(log_path) as log_handler:
        responses.add(responses.GET, log_url, body=log_handler.read(), status=200)

    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)
    store_failure_lines(log_obj)

    groups = get_group_results(test_job.repository, test_job.push)
    task_groups = groups["V3SVuxO8TFy37En_6HcXLs"]

    assert task_groups[
        "toolkit/components/extensions/test/xpcshell/xpcshell-e10s.ini:toolkit/components/extensions/test/xpcshell/xpcshell-content.ini"
    ]
    assert task_groups["toolkit/components/places/tests/unit/xpcshell.ini"]
    assert task_groups[
        "toolkit/components/extensions/test/xpcshell/xpcshell-e10s.ini:toolkit/components/extensions/test/xpcshell/xpcshell-common-e10s.ini"
    ]


def mock_full_log_parser(job_logs, mock_parser):
    from treeherder.log_parser.tasks import store_failure_lines

    try:
        # note: I was using parse_logs, but that is less deterministic
        for jl in job_logs:
            # if job is already parsed
            matching = JobLog.objects.filter(job_id=jl.job.id, name=jl.name, status__in=(1, 3))
            if len(matching) == 1:
                continue

            store_failure_lines(jl)
    except:
        raise


def create_errorsummary_job(base_job, create_jobs, log_filenames):
    import copy
    import random

    job_defs = []
    urls = []
    for idx, log_filename in enumerate(log_filenames):
        log_path = SampleData().get_log_path(log_filename)
        log_url = f"http://my-log.mozilla.org/{log_path}"

        with open(log_path) as log_handler:
            responses.add(responses.GET, log_url, body=log_handler.read(), status=200)

        job_def = copy.deepcopy(base_job)

        task_ending = ""
        if "_cf" in log_filename:
            task_ending = "-cf"

        job_def["job"].update(
            {
                "status": "completed",
                "result": "success" if "_pass" in log_filename else "testfailed",
                "name": f"{job_def['job']['name']}{task_ending}",
                "reference_data_name": job_def["job"]["reference_data_name"].replace("a", str(idx)),
                "job_guid": job_def["job"]["job_guid"]
                .replace("e", str(idx))
                .replace("d", str(idx * 10 + random.randint(0, 9))),
                "start_timestamp": job_def["job"]["start_timestamp"]
                + 100
                + idx * 50
                + random.randint(0, 25),
                "taskcluster_task_id": job_def["job"]["taskcluster_task_id"].replace("T", str(idx)),
                "taskcluster_retry_id": str(idx),
            }
        )
        job_defs.append(job_def)
        urls.append(log_url)

    jobs = create_jobs(job_defs)

    index = 0
    for job in jobs:
        log_obj = JobLog.objects.create(job=job, name="errorsummary_json", url=urls[index])
        store_failure_lines(log_obj)
        index += 1

    return jobs


def verify_classification_id(jobs, job1_fcid, job2_fcid):
    j1 = Job.objects.filter(id=jobs[0].id)
    j2 = Job.objects.filter(id=jobs[1].id)
    assert j1[0].failure_classification.id == job1_fcid
    assert j2[0].failure_classification.id == job2_fcid


"""
TODO: test multiple push ids
"""


def test_infra_no_intermittent(activate_responses, hundred_job_blobs, mock_parser, create_jobs):
    # test fails, retrigger fails on infra, both unchanged
    log_filenames = [
        "mochitest-browser-chrome_errorsummary.log",
        "mochitest-browser-chrome_infra_errorsummary.log",
    ]
    jobs = create_errorsummary_job(hundred_job_blobs[0], create_jobs, log_filenames)
    job_logs = JobLog.objects.filter(job_id__in=(j.id for j in jobs))
    assert len(jobs) == len(log_filenames)

    # this will parse and check for intermittents
    mock_full_log_parser(job_logs, mock_parser)
    verify_classification_id(jobs, 1, 8)


def test_infra_intermittent(activate_responses, hundred_job_blobs, mock_parser, create_jobs):
    # test passes, retrigger is infra, infra -> unchanged (new feature needed to make intermittent)
    log_filenames = [
        "mochitest-browser-chrome_infra_errorsummary.log",
        "mochitest-browser-chrome_pass_errorsummary.log",
    ]
    jobs = create_errorsummary_job(hundred_job_blobs[0], create_jobs, log_filenames)
    job_logs = JobLog.objects.filter(job_id__in=(j.id for j in jobs))
    assert len(jobs) == len(log_filenames)

    # this will parse and check for intermittents
    mock_full_log_parser(job_logs, mock_parser)
    verify_classification_id(jobs, 8, 1)


def test_multiple_jobs_intermittent(
    activate_responses, hundred_job_blobs, mock_parser, create_jobs
):
    # two sets of tests fail, both failures should be intermittent
    log_filenames = [
        "mochitest-browser-chrome_errorsummary.log",
        "mochitest-browser-chrome_2_errorsummary.log",
        "mochitest-browser-chrome_pass_errorsummary.log",
    ]
    jobs = create_errorsummary_job(hundred_job_blobs[0], create_jobs, log_filenames)
    job_logs = JobLog.objects.filter(job_id__in=(j.id for j in jobs))
    assert len(jobs) == len(log_filenames)

    # this will parse and check for intermittents
    mock_full_log_parser(job_logs, mock_parser)
    verify_classification_id(jobs, 8, 8)


def test_confirm_failure_no_intermittent(
    activate_responses, hundred_job_blobs, mock_parser, create_jobs
):
    # test fails, -cf fails on same group, both unchanged
    log_filenames = [
        "mochitest-browser-chrome_errorsummary.log",
        "mochitest-browser-chrome_cf1_errorsummary.log",
        "mochitest-browser-chrome_cf2_errorsummary.log",
    ]
    jobs = create_errorsummary_job(hundred_job_blobs[0], create_jobs, log_filenames)
    job_logs = JobLog.objects.filter(job_id__in=(j.id for j in jobs))
    assert len(jobs) == len(log_filenames)

    # this will parse and check for intermittents
    mock_full_log_parser(job_logs, mock_parser)
    verify_classification_id(jobs, 1, 1)


def test_confirm_failure_partial_intermittent(
    activate_responses, hundred_job_blobs, mock_parser, create_jobs
):
    # test fails, -cf fails on same group, both unchanged
    log_filenames = [
        "mochitest-browser-chrome_errorsummary.log",
        "mochitest-browser-chrome_cf1_errorsummary.log",
    ]
    jobs = create_errorsummary_job(hundred_job_blobs[0], create_jobs, log_filenames)
    job_logs = JobLog.objects.filter(job_id__in=(j.id for j in jobs))
    assert len(jobs) == len(log_filenames)

    # this will parse and check for intermittents
    mock_full_log_parser(job_logs, mock_parser)
    verify_classification_id(jobs, 1, 1)


def test_confirm_failure_pass_intermittent(
    activate_responses, hundred_job_blobs, mock_parser, create_jobs
):
    # test fails, -cf passes, original -> intermittent
    log_filenames = [
        "mochitest-browser-chrome_errorsummary.log",
        "mochitest-browser-chrome_cf1_pass_errorsummary.log",
        "mochitest-browser-chrome_cf2_pass_errorsummary.log",
        "mochitest-browser-chrome_cf3_pass_errorsummary.log",
    ]
    jobs = create_errorsummary_job(hundred_job_blobs[0], create_jobs, log_filenames)
    job_logs = JobLog.objects.filter(job_id__in=(j.id for j in jobs))
    assert len(jobs) == len(log_filenames)

    # this will parse and check for intermittents
    mock_full_log_parser(job_logs, mock_parser)
    verify_classification_id(jobs, 8, 1)


def test_retrigger_no_intermittent(activate_responses, hundred_job_blobs, mock_parser, create_jobs):
    # test fails, retrigger fails on same group, both unchanged
    log_filenames = [
        "mochitest-browser-chrome_errorsummary.log",
        "mochitest-browser-chrome_errorsummary.log",
    ]
    jobs = create_errorsummary_job(hundred_job_blobs[0], create_jobs, log_filenames)
    job_logs = JobLog.objects.filter(job_id__in=(j.id for j in jobs))
    assert len(jobs) == len(log_filenames)

    # this will parse and check for intermittents
    mock_full_log_parser(job_logs, mock_parser)
    verify_classification_id(jobs, 1, 1)


def test_retrigger_intermittent(activate_responses, hundred_job_blobs, mock_parser, create_jobs):
    # test fails, retrigger has different failures on same group, both -> intermittent
    log_filenames = [
        "mochitest-browser-chrome_errorsummary.log",
        "mochitest-browser-chrome_2_errorsummary.log",
    ]
    jobs = create_errorsummary_job(hundred_job_blobs[0], create_jobs, log_filenames)
    job_logs = JobLog.objects.filter(job_id__in=(j.id for j in jobs))
    assert len(jobs) == len(log_filenames)

    # this will parse and check for intermittents
    mock_full_log_parser(job_logs, mock_parser)
    verify_classification_id(jobs, 8, 8)


def test_reclassify_group_intermittent(
    activate_responses, hundred_job_blobs, mock_parser, create_jobs
):
    # test fails, retrigger has different failures on same group, both -> intermittent
    log_filenames = [
        "mochitest-browser-chrome_errorsummary.log",
        "mochitest-browser-chrome_2_errorsummary.log",
        "mochitest-browser-chrome_errorsummary.log",
    ]
    jobs = create_errorsummary_job(hundred_job_blobs[0], create_jobs, log_filenames)
    job_logs = JobLog.objects.filter(job_id__in=(j.id for j in jobs))
    assert len(jobs) == len(log_filenames)

    # this will parse and check for intermittents
    mock_full_log_parser(job_logs, mock_parser)
    verify_classification_id(jobs, 1, 8)


def test_reclassify_infra_intermittent(
    activate_responses, hundred_job_blobs, mock_parser, create_jobs
):
    # test fails, retrigger has different failures on same group, both -> intermittent
    log_filenames = [
        "mochitest-browser-chrome_infra_errorsummary.log",
        "mochitest-browser-chrome_pass_errorsummary.log",
        "mochitest-browser-chrome_infra_errorsummary.log",
    ]
    jobs = create_errorsummary_job(hundred_job_blobs[0], create_jobs, log_filenames)
    job_logs = JobLog.objects.filter(job_id__in=(j.id for j in jobs))
    assert len(jobs) == len(log_filenames)

    # this will parse and check for intermittents
    mock_full_log_parser(job_logs, mock_parser)
    verify_classification_id(jobs, 1, 1)


def test_store_error_summary_known_intermittent(activate_responses, test_repository, test_job):
    log_url = "http://my-log.mozilla.org"

    log_content = [
        {
            "action": "test_end",
            "test": "test_foo.js",
            "sub_test": "test_bar.js",
            "status": "FAIL",
            "known_intermittent": ["FAIL", "TIMEOUT"],
            "line": 1,
        }
    ]

    responses.add(
        responses.GET,
        log_url,
        body="\n".join(json.dumps(log_line) for log_line in log_content),
        status=200,
    )

    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    store_failure_lines(log_obj)

    assert FailureLine.objects.count() == 1

    failure = FailureLine.objects.first()
    assert failure.known_intermittent == ["FAIL", "TIMEOUT"]


class FakeStreamingResponse:
    """Stand-in for a `requests.Response` opened with ``stream=True``.

    Yields ``lines`` lazily and fails loudly if the caller reads past them, so a
    test can prove the consumer stops reading once it has what it needs.
    """

    def __init__(self, lines):
        self.lines = lines
        self.iter_content_kwargs = None
        self.closed = False

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        self.close()

    def close(self):
        self.closed = True

    def iter_content(self, **kwargs):
        self.iter_content_kwargs = kwargs
        for line in self.lines:
            yield line + b"\n"
        raise AssertionError("read past the last line the consumer should need")


def test_fetch_log_streams_and_stops_at_cutoff(test_job, monkeypatch):
    """The errorsummary log must be streamed line by line (never loaded whole)
    and reading must stop once FAILURE_LINES_CUTOFF + 1 lines are consumed."""
    from treeherder.log_parser import failureline
    from treeherder.utils.http import ITER_LINES_CHUNK_SIZE

    cutoff = 5
    monkeypatch.setattr(settings, "FAILURE_LINES_CUTOFF", cutoff)

    lines = [
        json.dumps({"action": "log", "line": i, "level": "ERROR", "message": f"m{i}"}).encode()
        for i in range(cutoff + 1)
    ]
    fake = FakeStreamingResponse(lines)
    calls = []

    def fake_make_request(url, **kwargs):
        calls.append((url, kwargs))
        return fake

    monkeypatch.setattr(failureline, "make_request", fake_make_request)
    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url="http://x/es.log")

    store_failure_lines(log_obj)

    assert calls == [("http://x/es.log", {"stream": True})]
    assert fake.iter_content_kwargs == {"chunk_size": ITER_LINES_CHUNK_SIZE}
    assert fake.closed
    assert FailureLine.objects.count() == cutoff + 1
    assert FailureLine.objects.filter(action="truncated").count() == 1


def test_store_error_summary_blank_lines_and_unicode_line_separator(
    activate_responses, test_repository, test_job
):
    """Blank lines are skipped and a JSON string containing U+2028 (which
    str.splitlines() treats as a line break) must not split the record."""
    log_url = "http://my-log.mozilla.org"
    first = {"action": "log", "line": 1, "level": "ERROR", "message": "first"}
    second = {"action": "log", "line": 2, "level": "ERROR", "message": "a b"}
    body = json.dumps(first) + "\n\n" + json.dumps(second, ensure_ascii=False) + "\n"
    responses.add(
        responses.GET,
        log_url,
        content_type="text/plain;charset=utf-8",
        body=body.encode("utf-8"),
        status=200,
    )
    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    store_failure_lines(log_obj)

    assert FailureLine.objects.count() == 2
    assert FailureLine.objects.get(line=2).message == "a b"


def test_store_error_summary_empty_body(activate_responses, test_repository, test_job):
    """An empty errorsummary log stores nothing and is marked parsed, rather
    than being left pending forever."""
    log_url = "http://my-log.mozilla.org"
    responses.add(responses.GET, log_url, body="", status=200)
    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    assert store_failure_lines(log_obj) is None
    assert FailureLine.objects.count() == 0
    log_obj.refresh_from_db()
    assert log_obj.status == JobLog.PARSED


def _add_errorsummary(lines):
    log_url = "http://my-log.mozilla.org"
    responses.add(responses.GET, log_url, body="\n".join(lines) + "\n", status=200)
    return log_url


@pytest.mark.parametrize(
    "bad_line",
    [
        pytest.param('{"action": "log", "line": 2, "message": "cut off', id="truncated-json"),
        pytest.param("<html>not json</html>", id="not-json"),
        pytest.param("[1, 2, 3]", id="not-an-object"),
        pytest.param('{"line": 2, "message": "no action"}', id="no-action"),
        pytest.param('{"action": "log", "message": "no line"}', id="no-line"),
        pytest.param('{"action": "log", "line": "2"}', id="line-not-int"),
        pytest.param('{"action": "group_result", "status": "OK"}', id="group-without-group"),
    ],
)
def test_store_error_summary_skips_unusable_records(
    activate_responses, test_repository, test_job, caplog, bad_line
):
    """An unusable record is skipped and counted, and the rest of the log is
    still stored. It used to raise a non-retryable error that lost the whole log
    and left it pending."""
    good = {"action": "log", "line": 1, "level": "ERROR", "message": "kept"}
    also_good = {"action": "log", "line": 3, "level": "ERROR", "message": "also kept"}
    log_url = _add_errorsummary([json.dumps(good), bad_line, json.dumps(also_good)])
    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    store_failure_lines(log_obj)

    assert sorted(FailureLine.objects.values_list("line", flat=True)) == [1, 3]
    log_obj.refresh_from_db()
    assert log_obj.status == JobLog.PARSED
    assert "Skipped 1 unusable errorsummary record" in caplog.text


def test_store_error_summary_with_only_unusable_records(
    activate_responses, test_repository, test_job, caplog
):
    log_url = _add_errorsummary(["not json", '{"no": "action"}'])
    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    store_failure_lines(log_obj)

    assert FailureLine.objects.count() == 0
    log_obj.refresh_from_db()
    assert log_obj.status == JobLog.PARSED
    assert "Skipped 2 unusable errorsummary records" in caplog.text


def test_unusable_records_do_not_count_toward_the_cutoff(
    activate_responses, test_repository, test_job, monkeypatch
):
    monkeypatch.setattr(settings, "FAILURE_LINES_CUTOFF", 2)
    records = [
        json.dumps({"action": "log", "line": n, "level": "ERROR", "message": "m"})
        for n in range(1, 4)
    ]
    log_url = _add_errorsummary(["bad", "bad", *records])
    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    store_failure_lines(log_obj)

    assert sorted(FailureLine.objects.values_list("line", "action")) == [
        (1, "log"),
        (2, "log"),
        (3, "truncated"),
    ]


def _store_mochitest_errorsummary(test_job):
    log_path = SampleData().get_log_path("mochitest-browser-chrome_errorsummary.log")
    log_url = "http://my-log.mozilla.org"

    with open(log_path) as log_handler:
        responses.add(responses.GET, log_url, body=log_handler.read(), status=200)

    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)
    store_failure_lines(log_obj)
    log_obj.refresh_from_db()
    return log_obj


@pytest.mark.usefixtures("restore_group_status_id_seq")
def test_group_result_failure_keeps_failure_lines(activate_responses, test_repository, test_job):
    # Bug 2084135: an exhausted group_status id sequence used to roll back the
    # failure lines and the parse status along with the group results.
    with connection.cursor() as cursor:
        cursor.execute("SELECT setval('group_status_id_seq', 2147483647)")

    log_obj = _store_mochitest_errorsummary(test_job)

    assert GroupStatus.objects.count() == 0
    assert FailureLine.objects.count() == 5
    assert log_obj.status == JobLog.PARSED


def test_failure_line_data_error_marks_log_failed(
    activate_responses, test_repository, test_job, monkeypatch
):
    def raise_data_error(job_log, failure_line):
        raise DataError("value too long")

    monkeypatch.setattr(failureline, "create_failure_line", raise_data_error)

    log_obj = _store_mochitest_errorsummary(test_job)

    assert FailureLine.objects.count() == 0
    assert GroupStatus.objects.count() == 0
    assert log_obj.status == JobLog.FAILED


def test_group_result_operational_error_propagates(
    activate_responses, test_repository, test_job, monkeypatch
):
    # Only DataError is contained to the group results. Transient errors such as
    # deadlocks must reach the task's retry instead of marking the log PARSED
    # with its group results silently missing.
    def raise_operational_error(job_log, line):
        raise OperationalError("deadlock detected")

    monkeypatch.setattr(failureline, "create_group_result", raise_operational_error)

    with pytest.raises(OperationalError):
        _store_mochitest_errorsummary(test_job)

    assert FailureLine.objects.count() == 0
    assert JobLog.objects.get(url="http://my-log.mozilla.org").status == JobLog.PENDING


def _crash_record(stackwalk_stdout, line=51424):
    # Same keys, in the same order, as the crash records mozlog writes: the
    # stack comes before ``action`` and ``line``.
    return {
        "test": "/html/syntax/parsing/custom-element-reparenting-shadow-cycle.html",
        "signature": "@ nsStyledElement::BindToTree",
        "stackwalk_stdout": stackwalk_stdout,
        "stackwalk_stderr": "",
        "group": "/html/syntax/parsing",
        "action": "crash",
        "line": line,
    }


class FakeChunkedResponse(FakeStreamingResponse):
    """Serves ``body`` in fixed-size chunks, as ``iter_content`` would."""

    def __init__(self, body, chunk_size):
        super().__init__([])
        self.body = body
        self.chunk_size = chunk_size

    def iter_content(self, **kwargs):
        for start in range(0, len(self.body), self.chunk_size):
            yield self.body[start : start + self.chunk_size]


@pytest.fixture
def small_line_limit(monkeypatch):
    monkeypatch.setattr(failureline, "MAX_ERRORSUMMARY_LINE_BYTES", 1000)
    monkeypatch.setattr(failureline, "OVERSIZED_LINE_HEAD_BYTES", 300)
    monkeypatch.setattr(failureline, "OVERSIZED_LINE_TAIL_BYTES", 300)


def test_iter_raw_lines_splits_across_chunks(small_line_limit):
    long_line = b"x" * 5000
    body = b"first\r\n\nsecond\n" + long_line + b"\nlast"
    raw = list(failureline._iter_raw_lines(FakeChunkedResponse(body, chunk_size=7)))

    assert raw[:3] == [b"first\r", b"", b"second"]
    oversized = raw[3]
    assert isinstance(oversized, failureline._OversizedLine)
    assert oversized.size == len(long_line)
    assert oversized.head == long_line[:300]
    assert oversized.tail == long_line[-300:]
    assert raw[4:] == [b"last"]


def test_iter_raw_lines_memory_is_bounded_by_the_line_limit():
    """A 40 MB line (the poison errorsummary lines were 36 MB) must not be held
    in memory whole."""
    import tracemalloc

    chunk = b"x" * (1024 * 1024)

    class FortyMegLine(FakeStreamingResponse):
        def iter_content(self, **kwargs):
            yield b'{"action": "crash", "stackwalk_stdout": "'
            for _ in range(40):
                yield chunk
            yield b'", "line": 1}\n'

    tracemalloc.start()
    try:
        (raw,) = failureline._iter_raw_lines(FortyMegLine([]))
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()

    assert isinstance(raw, failureline._OversizedLine)
    assert raw.size > 40 * 1024 * 1024
    assert peak < 3 * failureline.MAX_ERRORSUMMARY_LINE_BYTES


def test_salvage_oversized_crash_line(small_line_limit):
    stack = "Crash reason:  SIGSEGV\n" + 'frame "x" é\n' * 500
    raw_line = json.dumps(_crash_record(stack)).encode()
    oversized = failureline._OversizedLine(raw_line[:1001])
    oversized.add(raw_line[1001:])

    record = failureline._salvage_oversized_line(oversized)

    expected = _crash_record(None)
    del expected["stackwalk_stdout"]
    stackwalk_stdout = record.pop("stackwalk_stdout")
    assert record == expected
    kept, note = stackwalk_stdout.rsplit("\n", 1)
    assert stack.startswith(kept)
    assert kept.startswith("Crash reason:  SIGSEGV\n")
    assert note == f"[truncated: errorsummary line was {len(raw_line)} bytes]"


@pytest.mark.parametrize("cut", ["\\u00", "\\", "\\ud83d", "\\ud83d\\ude"])
def test_salvage_drops_an_escape_cut_off_by_the_head(cut):
    head = b'{"action": "crash", "line": 3, "stackwalk_stdout": "abc' + cut.encode()
    oversized = failureline._OversizedLine(head)

    record = failureline._salvage_oversized_line(oversized)

    assert record["stackwalk_stdout"].startswith("abc\n[truncated:")


def test_salvage_handles_arrays_without_catastrophic_backtracking():
    import time

    head = (
        b'{"action": "crash", "line": 7, "known_intermittent": ["FAIL", "TIMEOUT"], '
        b'"ids": [' + b"1" * 40 + b', {"nested": 1}], "stack": "abc'
    )
    started = time.monotonic()
    record = failureline._salvage_oversized_line(failureline._OversizedLine(head))

    assert time.monotonic() - started < 1
    assert record["known_intermittent"] == ["FAIL", "TIMEOUT"]
    assert record["line"] == 7


def test_salvage_returns_none_without_action_and_line(small_line_limit):
    # The huge value is the last one, so the tail does not hold ``line`` either.
    raw_line = json.dumps({"action": "crash", "stackwalk_stdout": "x" * 5000}).encode()
    oversized = failureline._OversizedLine(raw_line)

    assert failureline._salvage_oversized_line(oversized) is None


def test_store_error_summary_with_oversized_line(
    activate_responses, test_repository, test_job, small_line_limit
):
    log_url = "http://my-log.mozilla.org"
    before = {"action": "log", "line": 1, "level": "ERROR", "message": "before"}
    after = {"action": "log", "line": 9, "level": "ERROR", "message": "after"}
    no_line = {"action": "crash", "stackwalk_stdout": "y" * 5000}
    body = "\n".join(
        json.dumps(record) for record in [before, _crash_record("z" * 5000, line=5), no_line, after]
    )
    responses.add(responses.GET, log_url, body=body.encode(), status=200)
    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url=log_url)

    store_failure_lines(log_obj)

    assert list(FailureLine.objects.order_by("line").values_list("line", "action")) == [
        (1, "log"),
        (5, "crash"),
        (9, "log"),
    ]
    crash = FailureLine.objects.get(line=5)
    assert crash.signature == "@ nsStyledElement::BindToTree"
    assert crash.test == _crash_record("")["test"]
    assert crash.stackwalk_stdout.startswith("zzz")
    assert "[truncated: errorsummary line was" in crash.stackwalk_stdout
    log_obj.refresh_from_db()
    assert log_obj.status == JobLog.PARSED


def test_store_failure_lines_counts_the_attempt_before_parsing(test_job, monkeypatch):
    """The attempt must be saved before parsing starts, so an attempt that kills
    the worker still counts towards the parse_logs attempt limit."""
    from treeherder.log_parser import tasks

    log_obj = JobLog.objects.create(job=test_job, name="errorsummary_json", url="http://x/es.log")
    saved_attempts = []

    def fake_store(job_log):
        saved_attempts.append(JobLog.objects.get(id=job_log.id).parse_attempts)
        raise MemoryError

    monkeypatch.setattr(tasks.failureline, "store_failure_lines", fake_store)

    with pytest.raises(MemoryError):
        tasks.store_failure_lines(log_obj)

    assert saved_attempts == [1]


def test_parse_logs_gives_up_on_errorsummary_after_three_attempts(test_job, monkeypatch):
    from treeherder.log_parser import tasks

    log_obj = JobLog.objects.create(
        job=test_job, name="errorsummary_json", url="http://x/es.log", parse_attempts=3
    )

    def fail_if_called(job_log):
        raise AssertionError("parsed a log that is out of attempts")

    monkeypatch.setattr(tasks.failureline, "store_failure_lines", fail_if_called)

    parse_logs(test_job.id, [log_obj.id], "normal")

    log_obj.refresh_from_db()
    assert log_obj.status == JobLog.FAILED
