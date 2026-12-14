"""
Status of the backfills requested on a repository in the last 24 hours, for the
Perfherder graphs view (red "backfilling..." boxes, shared by every sheriff).

A backfill is a chain of Taskcluster tasks:

1. the "Backfill" action task on the selected push. Its definition names the
   backfilled task (extra.action.context.taskId) and its log lists the decision
   task of each earlier push (BACKFILL_DATA) and each per-push action task it
   created ("Task seen here"). The per-push tasks are created in parallel, so
   these lines interleave and are read as two separate lists;
2. one "Backfill task on a push." action task per earlier push. Its log names
   the re-run test task ("Creating task with taskId ... for <label>") or says
   the push was skipped;
3. the re-run test tasks.

Treeherder keeps no link between these, so the chain is read from the task
definition and the logs (with the same patterns as BackfillTracker). Those are
immutable once the task finished, so they are cached and fetched only once.
External fetches are bounded per refresh; anything not fetched yet keeps the
backfill "active" and is picked up by the next refresh. A backfill is "done"
when every task of the chain finished (or never will). A periodic Celery task
keeps the per-repository status warm; the API only refreshes it inline, once
at a time, when the cached copy is missing or old.
"""

import datetime
import json
import logging
import re
from concurrent.futures import ThreadPoolExecutor

import taskcluster_urls
from django.core.cache import cache
from django.utils import timezone

from treeherder.model import models
from treeherder.perf.auto_perf_sheriffing.backfill_tracker import BackfillTracker
from treeherder.utils.http import make_request

logger = logging.getLogger(__name__)

ACTION_JOB_TYPE = "Action: Backfill"
WINDOW = datetime.timedelta(hours=24)
# An "unscheduled" job (e.g. a test waiting for a rebuilt build) that has not
# started after this long never will (its dependency failed).
UNSCHEDULED_EXPIRY = datetime.timedelta(hours=72)
# A finished action without a log after this long has no chain to follow.
MISSING_LOG_GRACE = datetime.timedelta(hours=1)
# An "unscheduled" test this old is checked in Taskcluster: when a task it
# depends on (or one level further up) failed or expired, it never runs.
BLOCKED_CHECK_AFTER = datetime.timedelta(minutes=30)
BLOCKED_RECHECK = 10 * 60  # seconds between checks of a test that can still run
FAILED_STATES = ("exception", "failed")

TASK_ID_RE = re.compile(r"^[A-Za-z0-9_-]{22}$")
FETCH_TIMEOUT = 5  # seconds, per Taskcluster request
FETCH_WORKERS = 8
INLINE_FETCH_BUDGET = 16  # per API-triggered refresh
BACKGROUND_FETCH_BUDGET = 64  # per periodic refresh
MAX_PASSES = 4  # definition -> action log -> per-push logs

IMMUTABLE_TTL = 3 * 24 * 60 * 60
FAILURE_TTL = 5 * 60
STATUS_TTL = 10 * 60
STATUS_MAX_AGE = 90  # seconds before the API refreshes the cached status
LOCK_TTL = 2 * 60

ACTIVE = "active"
DONE = "done"

_FAILED = {"error": True}


def _key(*parts):
    return "perf-backfills:" + ":".join(str(part) for part in parts)


def is_task_id(value):
    return isinstance(value, str) and bool(TASK_ID_RE.match(value))


# --- Pure parsers ----------------------------------------------------------


def parse_target_task_id(task_definition):
    """The task a "backfill" action task backfills, or None."""
    if not isinstance(task_definition, dict):
        return None
    extra = task_definition.get("extra")
    action = extra.get("action") if isinstance(extra, dict) else None
    if not isinstance(action, dict) or action.get("name") != "backfill":
        return None
    context = action.get("context")
    task_id = context.get("taskId") if isinstance(context, dict) else None
    return task_id if is_task_id(task_id) else None


def parse_action_log(text):
    """
    From a "Backfill" action task log, return the backfilled label, the decision
    task ids of the backfilled pushes and the per-push action task ids. The
    two lists are not paired: the per-push tasks are created in parallel.
    """
    label = None
    decision_task_ids = []
    push_action_task_ids = []
    for line in text.splitlines():
        if "BACKFILL_STARTED:" in line:
            match = BackfillTracker.RE_BACKFILL_STARTED.match(line)
            try:
                entry = json.loads(match.group(1)) if match else None
            except json.JSONDecodeError:
                entry = None
            if isinstance(entry, dict) and isinstance(entry.get("label"), str):
                label = entry["label"]
        elif "BACKFILL_DATA:" in line:
            match = BackfillTracker.RE_BACKFILL_DATA.match(line)
            try:
                entry = json.loads(match.group(1)) if match else None
            except json.JSONDecodeError:
                entry = None
            decision_task_id = entry.get("decision_task_id") if isinstance(entry, dict) else None
            if is_task_id(decision_task_id):
                decision_task_ids.append(decision_task_id)
        elif "Task seen here:" in line:
            match = BackfillTracker.RE_TASK_SEEN_HERE.search(line)
            task_id = match.group(1) if match else None
            if is_task_id(task_id):
                push_action_task_ids.append(task_id)
    return {
        "label": label,
        "decision_task_ids": decision_task_ids,
        "push_action_task_ids": push_action_task_ids,
    }


def parse_push_action_log(text, label):
    """
    From a "Backfill task on a push." log, return {"kind": "created", "task_id": ...},
    {"kind": "skipped"} or {"kind": "unknown"}.
    """
    for line in text.splitlines():
        if "Creating task with taskId" in line:
            match = BackfillTracker.RE_CREATING_TASK.search(line)
            if match and match.group(2) == label and is_task_id(match.group(1)):
                return {"kind": "created", "task_id": match.group(1)}
        elif "Skipping push with decision task ID" in line:
            return {"kind": "skipped"}
    return {"kind": "unknown"}


# --- Task state -------------------------------------------------------------


def _runs_by_task(repository, task_ids):
    """All Treeherder job rows (one per run) of the given tasks, by task id."""
    runs = {}
    if not task_ids:
        return runs
    for row in models.TaskclusterMetadata.objects.filter(
        task_id__in=task_ids, job__repository=repository
    ).values(
        "task_id",
        "retry_id",
        "job_id",
        "job__state",
        "job__result",
        "job__submit_time",
        "job__push_id",
    ):
        runs.setdefault(row["task_id"], []).append(row)
    for task_runs in runs.values():
        task_runs.sort(key=lambda run: run["retry_id"])
    return runs


def _is_finished(task_runs, now):
    """True when the task's latest ingested run finished or never will."""
    if not task_runs:
        return False  # not ingested yet
    latest = task_runs[-1]
    if latest["job__state"] == "completed":
        # A "retry" result means Taskcluster starts another run.
        return latest["job__result"] != "retry"
    if latest["job__state"] == "unscheduled":
        submitted = latest["job__submit_time"]
        return submitted is None or submitted < now - UNSCHEDULED_EXPIRY
    return False


# --- Refresh -------------------------------------------------------------------


class _Fetcher:
    """Runs a bounded number of cached Taskcluster fetches in parallel."""

    def __init__(self, budget):
        self.budget = budget
        self.wanted = {}

    def get(self, key, fetch):
        """Cached value, None if not available yet (queued if budget allows)."""
        value = cache.get(key)
        if value is None and key not in self.wanted and len(self.wanted) < self.budget:
            self.wanted[key] = fetch
        return None if value is None or value == _FAILED else value

    def run(self):
        if not self.wanted:
            return False
        items = list(self.wanted.items())
        self.budget -= len(items)
        self.wanted = {}

        def call(item):
            key, fetch = item
            try:
                return key, fetch(), IMMUTABLE_TTL
            except Exception as error:
                logger.warning("Backfill status: fetching %s failed: %s", key, error)
                return key, _FAILED, FAILURE_TTL

        with ThreadPoolExecutor(max_workers=FETCH_WORKERS) as executor:
            for key, value, ttl in executor.map(call, items):
                cache.set(key, value, timeout=ttl)
        return True


def _fetch_definition(root_url, task_id):
    url = taskcluster_urls.api(root_url, "queue", "v1", f"task/{task_id}")
    return {"target": parse_target_task_id(make_request(url, timeout=FETCH_TIMEOUT).json())}


def _fetch_log(url, parse):
    return parse(make_request(url, timeout=FETCH_TIMEOUT).text)


def _fetch_blocked(root_url, task_id):
    """
    {"blocked": True} when the task can never run: it failed or expired itself,
    or a task it depends on (directly or one level further up) did.
    """

    def queue(path):
        url = taskcluster_urls.api(root_url, "queue", "v1", path)
        return make_request(url, timeout=FETCH_TIMEOUT).json()

    def state(tid):
        return queue(f"task/{tid}/status")["status"]["state"]

    if state(task_id) in FAILED_STATES:
        return {"blocked": True}
    waiting = []
    for dependency in queue(f"task/{task_id}")["dependencies"]:
        dependency_state = state(dependency)
        if dependency_state in FAILED_STATES:
            return {"blocked": True}
        if dependency_state == "unscheduled":
            waiting.append(dependency)
    for dependency in waiting:
        for upstream in queue(f"task/{dependency}")["dependencies"]:
            if state(upstream) in FAILED_STATES:
                return {"blocked": True}
    return {"blocked": False}


def compute_backfill_status(repository, budget=INLINE_FETCH_BUDGET, now=None):
    """Compute the status list for a repository (see module docstring)."""
    now = now or timezone.now()
    fetcher = _Fetcher(budget)
    result = []
    for attempt in range(MAX_PASSES):
        result = _compute_once(repository, fetcher, now)
        # The last pass only computes, so its result includes every fetch made.
        if attempt == MAX_PASSES - 1 or not fetcher.run():
            break
    return result


def _compute_once(repository, fetcher, now):
    action_rows = list(
        models.Job.objects.filter(
            repository=repository,
            job_type__name=ACTION_JOB_TYPE,
            submit_time__gte=now - WINDOW,
        )
        .exclude(taskcluster_metadata__isnull=True)
        .values(
            "id",
            "state",
            "result",
            "submit_time",
            "taskcluster_metadata__task_id",
            "taskcluster_metadata__retry_id",
        )
    )
    actions = {}
    for row in action_rows:
        actions.setdefault(row["taskcluster_metadata__task_id"], []).append(
            {
                "task_id": row["taskcluster_metadata__task_id"],
                "retry_id": row["taskcluster_metadata__retry_id"],
                "job_id": row["id"],
                "job__state": row["state"],
                "job__result": row["result"],
                "job__submit_time": row["submit_time"],
            }
        )
    for task_runs in actions.values():
        task_runs.sort(key=lambda run: run["retry_id"])

    log_urls = dict(
        models.JobLog.objects.filter(
            job_id__in=[run["job_id"] for runs in actions.values() for run in runs],
            name="live_backing_log",
        ).values_list("job_id", "url")
    )

    # 1. Target of each action (from its definition) and its chain (from the
    #    logs of all finished runs: a failed run may already have created tasks).
    chains = {}
    for action_task_id, runs in actions.items():
        definition = fetcher.get(
            _key("definition", action_task_id),
            lambda tid=action_task_id: _fetch_definition(repository.tc_root_url, tid),
        )
        chain = {"target": definition["target"] if definition else None, "resolved": True}
        chain["label"] = None
        chain["decision_ids"] = []
        chain["push_action_ids"] = []
        for run in runs:
            if run["job__state"] != "completed":
                continue
            url = log_urls.get(run["job_id"])
            if url is None:
                submitted = run["job__submit_time"]
                if submitted is not None and submitted > now - MISSING_LOG_GRACE:
                    chain["resolved"] = False
                continue
            parsed = fetcher.get(
                _key("action-log-v2", run["job_id"]),
                lambda url=url: _fetch_log(url, parse_action_log),
            )
            if parsed is None:
                chain["resolved"] = False
                continue
            chain["label"] = chain["label"] or parsed["label"]
            chain["decision_ids"].extend(parsed["decision_task_ids"])
            chain["push_action_ids"].extend(parsed["push_action_task_ids"])
        chains[action_task_id] = (definition is not None, chain)

    # 2. Per-push action tasks and the decision tasks (for push times).
    push_action_ids = {tid for _, chain in chains.values() for tid in chain["push_action_ids"]}
    decision_ids = {tid for _, chain in chains.values() for tid in chain["decision_ids"]}
    push_action_runs = _runs_by_task(repository, push_action_ids)
    decision_pushes = {
        task_id: runs[-1]["job__push_id"]
        for task_id, runs in _runs_by_task(repository, decision_ids).items()
    }
    push_action_logs = dict(
        models.JobLog.objects.filter(
            job_id__in=[run["job_id"] for runs in push_action_runs.values() for run in runs],
            name="live_backing_log",
        ).values_list("job_id", "url")
    )

    # 3. Test task created by each finished per-push action task.
    test_task_ids = {}
    unresolved_push_actions = set()
    for _, chain in chains.values():
        for push_action_id in chain["push_action_ids"]:
            runs = push_action_runs.get(push_action_id)
            if not _is_finished(runs, now):
                unresolved_push_actions.add(push_action_id)
                continue
            latest = runs[-1]
            url = push_action_logs.get(latest["job_id"])
            if latest["job__state"] != "completed" or url is None:
                continue  # never ran or no log: nothing was created
            label = chain["label"]
            parsed = fetcher.get(
                _key("push-action-log", latest["job_id"], label),
                lambda url=url, label=label: _fetch_log(
                    url, lambda text: parse_push_action_log(text, label)
                ),
            )
            if parsed is None:
                unresolved_push_actions.add(push_action_id)
            elif parsed["kind"] == "created":
                test_task_ids[push_action_id] = parsed["task_id"]
    test_runs = _runs_by_task(repository, set(test_task_ids.values()))

    # 3b. Tests that wait as "unscheduled" for a task that will never run.
    blocked_tests = set()
    recheck = int(now.timestamp() // BLOCKED_RECHECK)
    for test_task_id, runs in test_runs.items():
        latest = runs[-1]
        submitted = latest["job__submit_time"]
        if (
            latest["job__state"] != "unscheduled"
            or _is_finished(runs, now)
            or submitted is None
            or submitted > now - BLOCKED_CHECK_AFTER
        ):
            continue
        if cache.get(_key("blocked", test_task_id)):
            blocked_tests.add(test_task_id)
            continue
        # A test that can still run is checked again after BLOCKED_RECHECK.
        checked = fetcher.get(
            _key("blocked-check", test_task_id, recheck),
            lambda tid=test_task_id: _fetch_blocked(repository.tc_root_url, tid),
        )
        if checked and checked["blocked"]:
            cache.set(_key("blocked", test_task_id), True, timeout=IMMUTABLE_TTL)
            blocked_tests.add(test_task_id)

    # 4. Target jobs (all runs) and push times.
    target_ids = {chain["target"] for _, chain in chains.values() if chain["target"]}
    target_rows = {}
    for row in models.TaskclusterMetadata.objects.filter(
        task_id__in=target_ids, job__repository=repository
    ).values(
        "task_id",
        "job_id",
        "job__push_id",
        "job__push__time",
        "job__job_type__name",
        "job__machine_platform__platform",
        "job__option_collection_hash",
    ):
        target_rows.setdefault(row["task_id"], []).append(row)
    push_times = dict(
        models.Push.objects.filter(id__in=set(decision_pushes.values())).values_list("id", "time")
    )

    backfills = []
    for action_task_id, (has_definition, chain) in chains.items():
        targets = target_rows.get(chain["target"])
        if not has_definition or not targets:
            continue  # target not known yet: nothing to place on a graph
        target = targets[0]
        finished = _is_finished(actions[action_task_id], now) and chain["resolved"]
        backfilled_push_ids = [
            decision_pushes[decision_id]
            for decision_id in chain["decision_ids"]
            if decision_id in decision_pushes
        ]
        for push_action_id in chain["push_action_ids"]:
            if push_action_id in unresolved_push_actions:
                finished = False
            test_task_id = test_task_ids.get(push_action_id)
            if (
                test_task_id
                and test_task_id not in blocked_tests
                and not _is_finished(test_runs.get(test_task_id), now)
            ):
                finished = False
        earliest = min(
            (push_times[push_id] for push_id in backfilled_push_ids if push_id in push_times),
            default=None,
        )
        backfills.append(
            {
                "action_task_id": action_task_id,
                "requested_at": actions[action_task_id][0]["job__submit_time"],
                "status": DONE if finished else ACTIVE,
                "label": chain["label"],
                "target_task_id": chain["target"],
                "job_ids": sorted(row["job_id"] for row in targets),
                "push_id": target["job__push_id"],
                "push_timestamp": target["job__push__time"],
                "job_type_name": target["job__job_type__name"],
                "platform": target["job__machine_platform__platform"],
                "option_collection_hash": target["job__option_collection_hash"],
                "backfilled_push_ids": sorted(set(backfilled_push_ids)),
                "earliest_push_timestamp": earliest,
            }
        )
    backfills.sort(key=lambda backfill: backfill["requested_at"])
    return backfills


# How far back to look for the job types that produced a signature's data.
SIGNATURE_JOB_TYPE_WINDOW = datetime.timedelta(days=30)


def match_signatures(backfills, repository, signature_ids, now=None):
    """
    Copy of `backfills` where each entry gets the ids of the given signatures it
    applies to: same platform and options, and a job type that produced data
    for the signature. This covers every subtest of the backfilled test, even
    when the backfilled job itself has no data point (e.g. it failed).
    """
    from treeherder.perf.models import PerformanceDatum, PerformanceSignature

    now = now or timezone.now()
    signatures = list(
        PerformanceSignature.objects.filter(id__in=signature_ids, repository=repository).values(
            "id", "platform__platform", "option_collection__option_collection_hash"
        )
    )
    job_types = {}
    for signature_id, job_type_name in (
        PerformanceDatum.objects.filter(
            repository=repository,
            signature_id__in=[signature["id"] for signature in signatures],
            push_timestamp__gte=now - SIGNATURE_JOB_TYPE_WINDOW,
        )
        .values_list("signature_id", "job__job_type__name")
        .distinct()
    ):
        job_types.setdefault(signature_id, set()).add(job_type_name)

    matched = []
    for backfill in backfills:
        matched.append(
            {
                **backfill,
                "signature_ids": sorted(
                    signature["id"]
                    for signature in signatures
                    if signature["platform__platform"] == backfill["platform"]
                    and signature["option_collection__option_collection_hash"]
                    == backfill["option_collection_hash"]
                    and backfill["job_type_name"] in job_types.get(signature["id"], ())
                ),
            }
        )
    return matched


def get_backfill_status(repository, budget=INLINE_FETCH_BUDGET, force=False):
    """
    Cached status list for a repository. Refreshed when older than
    STATUS_MAX_AGE (or when forced), by one caller at a time; others get the
    last cached copy (or an empty list on a cold cache).
    """
    status_key = _key("status", repository.id)
    cached = cache.get(status_key)
    now_ts = timezone.now().timestamp()
    if cached and not force and now_ts - cached["generated"] < STATUS_MAX_AGE:
        return cached["backfills"]

    lock_key = _key("lock", repository.id)
    if not cache.add(lock_key, 1, timeout=LOCK_TTL):
        return cached["backfills"] if cached else []
    try:
        backfills = compute_backfill_status(repository, budget=budget)
        cache.set(
            status_key,
            {"generated": timezone.now().timestamp(), "backfills": backfills},
            timeout=STATUS_TTL,
        )
        return backfills
    finally:
        cache.delete(lock_key)


def refresh_all_backfill_status():
    """Refresh the cached status of every repository with recent backfills."""
    since = timezone.now() - WINDOW
    for repository in models.Repository.objects.filter(active_status="active"):
        if models.Job.objects.filter(
            repository=repository, job_type__name=ACTION_JOB_TYPE, submit_time__gte=since
        ).exists():
            try:
                get_backfill_status(repository, budget=BACKGROUND_FETCH_BUDGET, force=True)
            except Exception:
                logger.exception("Backfill status refresh failed for %s", repository.name)
