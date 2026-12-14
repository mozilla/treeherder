import datetime

import pytest
from django.utils import timezone

from treeherder.model.models import JobLog, JobType, TaskclusterMetadata
from treeherder.perf import backfill_status

ACTION = "ActionTaskAAAAAAAAAAAA"
TARGET = "TargetTaskBBBBBBBBBBBB"
DECISION = "DecisionTaskCCCCCCCCCC"
PUSH_ACTION = "PushActionDDDDDDDDDDDD"
TEST_TASK = "TestTaskEEEEEEEEEEEEEE"
LABEL = "test-linux1804-64-shippable-qr/opt-browsertime-speedometer3"

ACTION_LOG = "https://logs.example/action"
PUSH_ACTION_LOG = "https://logs.example/push-action"

ACTION_LOG_TEXT = f"""
[task] BACKFILL_STARTED: {{"label": "{LABEL}", "times": 1}}
[task] BACKFILL_DATA: {{"decision_task_id": "{DECISION}"}}
[task] Task seen here: https://firefox-ci-tc.services.mozilla.com/tasks/{PUSH_ACTION}
"""
PUSH_ACTION_LOG_TEXT = f"[task] Creating task with taskId {TEST_TASK} for {LABEL}\n"

DECISION_2 = "DecisionTask2CCCCCCCCC"
PUSH_ACTION_2 = "PushAction2DDDDDDDDDDD"
TEST_TASK_2 = "TestTask2EEEEEEEEEEEEE"
PUSH_ACTION_LOG_2 = "https://logs.example/push-action-2"
INTERLEAVED_ACTION_LOG_TEXT = f"""
[task] BACKFILL_STARTED: {{"label": "{LABEL}", "times": 1}}
[task] BACKFILL_DATA: {{"decision_task_id": "{DECISION}"}}
[task] BACKFILL_DATA: {{"decision_task_id": "{DECISION_2}"}}
[task] Task seen here: http://172.18.0.1:80/tasks/{PUSH_ACTION}
[task] Task seen here: http://172.18.0.1:80/tasks/{PUSH_ACTION_2}
"""


def _definition(target=TARGET, name="backfill"):
    return {"extra": {"action": {"name": name, "context": {"taskId": target}}}}


# --- Parsers -----------------------------------------------------------------


def test_parse_target_task_id():
    assert backfill_status.parse_target_task_id(_definition()) == TARGET
    assert backfill_status.parse_target_task_id(_definition(name="retrigger")) is None
    assert backfill_status.parse_target_task_id(_definition(target=["list"])) is None
    assert backfill_status.parse_target_task_id(_definition(target="short")) is None
    assert backfill_status.parse_target_task_id({"extra": "x"}) is None
    assert backfill_status.parse_target_task_id(None) is None


def test_parse_action_log():
    parsed = backfill_status.parse_action_log(
        ACTION_LOG_TEXT + "[task] BACKFILL_DATA: {not json}\n"
    )
    assert parsed == {
        "label": LABEL,
        "decision_task_ids": [DECISION],
        "push_action_task_ids": [PUSH_ACTION],
    }
    assert backfill_status.parse_action_log("BACKFILL_STARTED: [1]") == {
        "label": None,
        "decision_task_ids": [],
        "push_action_task_ids": [],
    }


def test_parse_action_log_with_interleaved_pushes():
    # The per-push tasks are created in parallel: the log lists the pushes
    # first, then the created tasks (order of a production log).
    parsed = backfill_status.parse_action_log(INTERLEAVED_ACTION_LOG_TEXT)
    assert parsed["decision_task_ids"] == [DECISION, DECISION_2]
    assert parsed["push_action_task_ids"] == [PUSH_ACTION, PUSH_ACTION_2]


def test_parse_push_action_log():
    assert backfill_status.parse_push_action_log(PUSH_ACTION_LOG_TEXT, LABEL) == {
        "kind": "created",
        "task_id": TEST_TASK,
    }
    assert backfill_status.parse_push_action_log(PUSH_ACTION_LOG_TEXT, "other-label") == {
        "kind": "unknown"
    }
    assert backfill_status.parse_push_action_log(
        f"Skipping push with decision task ID {DECISION}", LABEL
    ) == {"kind": "skipped"}


# --- Chain -------------------------------------------------------------------


class _Response:
    def __init__(self, body):
        self.body = body
        self.text = body if isinstance(body, str) else ""

    def json(self):
        return self.body


@pytest.fixture
def taskcluster(monkeypatch):
    """Fake Taskcluster: definitions and logs by URL; records the requests."""
    responses = {
        f"task/{ACTION}": _definition(),
        ACTION_LOG: ACTION_LOG_TEXT,
        PUSH_ACTION_LOG: PUSH_ACTION_LOG_TEXT,
    }
    calls = []

    def fake_make_request(url, timeout=None):
        calls.append(url)
        for suffix, body in responses.items():
            if url.endswith(suffix):
                if isinstance(body, Exception):
                    raise body
                return _Response(body)
        raise ConnectionError(url)

    monkeypatch.setattr(backfill_status, "make_request", fake_make_request)
    return responses, calls


def _set_task(job, task_id, retry_id=0):
    TaskclusterMetadata.objects.update_or_create(
        job=job, defaults={"task_id": task_id, "retry_id": retry_id}
    )


def _set_job(job, state="completed", result="success", job_type=None, submit_time=None):
    job.state = state
    job.result = result
    job.submit_time = submit_time or timezone.now()
    if job_type:
        job.job_type = JobType.objects.get_or_create(name=job_type, defaults={"symbol": "x"})[0]
    job.save()


@pytest.fixture
def chain(hundred_job_blobs, create_jobs):
    """
    A complete backfill chain: target job, finished action job (with log),
    decision job on an earlier push, finished per-push action job (with log)
    and the created test job (still unscheduled).
    """
    target, action, decision, push_action, test, push_action_2, test_2 = create_jobs(
        hundred_job_blobs[0:7]
    )
    _set_task(target, TARGET)
    _set_task(action, ACTION)
    _set_task(decision, DECISION)
    _set_task(push_action, PUSH_ACTION)
    _set_task(test, TEST_TASK)
    _set_job(action, job_type=backfill_status.ACTION_JOB_TYPE)
    _set_job(push_action, job_type="Action: Backfill task on a push.")
    _set_job(test, state="unscheduled", result="unknown")
    JobLog.objects.create(job=action, name="live_backing_log", url=ACTION_LOG)
    JobLog.objects.create(job=push_action, name="live_backing_log", url=PUSH_ACTION_LOG)
    return {
        "push_action_2": push_action_2,
        "test_2": test_2,
        "target": target,
        "action": action,
        "decision": decision,
        "push_action": push_action,
        "test": test,
    }


def _status(repository):
    return backfill_status.compute_backfill_status(repository, budget=16)


def test_chain_is_active_while_the_test_job_waits(test_repository, chain, taskcluster):
    [backfill] = _status(test_repository)
    target = chain["target"]
    assert backfill["action_task_id"] == ACTION
    assert backfill["status"] == backfill_status.ACTIVE
    assert backfill["label"] == LABEL
    assert backfill["target_task_id"] == TARGET
    assert backfill["job_ids"] == [target.id]
    assert backfill["push_id"] == target.push_id
    assert backfill["job_type_name"] == target.job_type.name
    assert backfill["platform"] == target.machine_platform.platform
    assert backfill["backfilled_push_ids"] == [chain["decision"].push_id]
    assert backfill["earliest_push_timestamp"] == chain["decision"].push.time


def test_chain_is_done_when_the_test_job_completed(test_repository, chain, taskcluster):
    _set_job(chain["test"])
    [backfill] = _status(test_repository)
    assert backfill["status"] == backfill_status.DONE


def test_unscheduled_test_job_expires_after_72_hours(test_repository, chain, taskcluster):
    _set_job(
        chain["test"],
        state="unscheduled",
        result="unknown",
        submit_time=timezone.now() - datetime.timedelta(hours=73),
    )
    [backfill] = _status(test_repository)
    assert backfill["status"] == backfill_status.DONE


def test_a_retried_test_run_keeps_the_chain_active(test_repository, chain, taskcluster):
    _set_job(chain["test"], result="retry")
    [backfill] = _status(test_repository)
    assert backfill["status"] == backfill_status.ACTIVE


def test_running_action_is_active(test_repository, chain, taskcluster):
    _set_job(chain["action"], state="running", result="unknown")
    [backfill] = _status(test_repository)
    assert backfill["status"] == backfill_status.ACTIVE
    assert backfill["backfilled_push_ids"] == []


def test_unreadable_log_keeps_the_chain_active_and_is_retried_later(
    test_repository, chain, taskcluster
):
    _set_job(chain["test"])
    responses, calls = taskcluster
    responses[ACTION_LOG] = ConnectionError("down")
    [backfill] = _status(test_repository)
    assert backfill["status"] == backfill_status.ACTIVE

    # The failure is cached for a short time only: the definition is not fetched again.
    responses[ACTION_LOG] = ACTION_LOG_TEXT
    from django.core.cache import cache

    cache.delete(backfill_status._key("action-log-v2", chain["action"].id))
    calls.clear()
    [backfill] = _status(test_repository)
    assert backfill["status"] == backfill_status.DONE
    assert not any(url.endswith(f"task/{ACTION}") for url in calls)


def test_other_actions_and_old_actions_are_ignored(test_repository, chain, taskcluster):
    responses, _calls = taskcluster
    responses[f"task/{ACTION}"] = _definition(name="retrigger")
    assert _status(test_repository) == []

    from django.core.cache import cache

    cache.clear()
    responses[f"task/{ACTION}"] = _definition()
    _set_job(
        chain["action"],
        job_type=backfill_status.ACTION_JOB_TYPE,
        submit_time=timezone.now() - datetime.timedelta(hours=25),
    )
    assert _status(test_repository) == []


def test_fetch_budget_limits_requests(test_repository, chain, taskcluster):
    _responses, calls = taskcluster
    [backfill] = backfill_status.compute_backfill_status(test_repository, budget=1)
    assert len(calls) == 1
    assert backfill["status"] == backfill_status.ACTIVE


def test_get_backfill_status_is_cached(test_repository, chain, taskcluster):
    _responses, calls = taskcluster
    first = backfill_status.get_backfill_status(test_repository)
    count = len(calls)
    assert backfill_status.get_backfill_status(test_repository) == first
    assert len(calls) == count


# --- Signatures --------------------------------------------------------------


def test_match_signatures(test_repository, chain, test_perf_signature, test_perf_signature_2):
    from treeherder.perf.models import PerformanceDatum

    target = chain["target"]
    for signature in (test_perf_signature, test_perf_signature_2):
        signature.platform = target.machine_platform
        signature.save()
    PerformanceDatum.objects.create(
        repository=test_repository,
        signature=test_perf_signature,
        job=target,
        push=target.push,
        push_timestamp=timezone.now(),
        value=1,
    )
    backfill = {
        "platform": target.machine_platform.platform,
        "option_collection_hash": test_perf_signature.option_collection.option_collection_hash,
        "job_type_name": target.job_type.name,
    }
    [matched] = backfill_status.match_signatures(
        [backfill], test_repository, [test_perf_signature.id, test_perf_signature_2.id]
    )
    # Only the signature the backfilled job type produced data for.
    assert matched["signature_ids"] == [test_perf_signature.id]

    other_options = {**backfill, "option_collection_hash": "other"}
    [matched] = backfill_status.match_signatures(
        [other_options], test_repository, [test_perf_signature.id]
    )
    assert matched["signature_ids"] == []


# --- Tests that wait for a task that never runs ------------------------------

BUILD = "BuildTaskFFFFFFFFFFFFF"
TOOLCHAIN = "ToolchainGGGGGGGGGGGGG"


def _waiting_test(chain, hours=2):
    _set_job(
        chain["test"],
        state="unscheduled",
        result="unknown",
        submit_time=timezone.now() - datetime.timedelta(hours=hours),
    )


def _task_graph(responses, toolchain_state):
    # The test waits for a rebuilt build, which waits for a toolchain task.
    responses[f"task/{TEST_TASK}/status"] = {"status": {"state": "unscheduled"}}
    responses[f"task/{TEST_TASK}"] = {"dependencies": [BUILD]}
    responses[f"task/{BUILD}/status"] = {"status": {"state": "unscheduled"}}
    responses[f"task/{BUILD}"] = {"dependencies": [TOOLCHAIN]}
    responses[f"task/{TOOLCHAIN}/status"] = {"status": {"state": toolchain_state}}


def test_test_blocked_by_an_expired_upstream_task_is_done(test_repository, chain, taskcluster):
    responses, _calls = taskcluster
    _task_graph(responses, toolchain_state="exception")
    _waiting_test(chain)
    [backfill] = _status(test_repository)
    assert backfill["status"] == backfill_status.DONE


def test_test_that_can_still_run_keeps_the_chain_active(test_repository, chain, taskcluster):
    responses, _calls = taskcluster
    _task_graph(responses, toolchain_state="running")
    _waiting_test(chain)
    [backfill] = _status(test_repository)
    assert backfill["status"] == backfill_status.ACTIVE


def test_recent_unscheduled_test_is_not_checked(test_repository, chain, taskcluster):
    responses, calls = taskcluster
    _task_graph(responses, toolchain_state="exception")
    _waiting_test(chain, hours=0)
    [backfill] = _status(test_repository)
    assert backfill["status"] == backfill_status.ACTIVE
    assert not any(TEST_TASK in url for url in calls)


def test_interleaved_log_follows_every_push(test_repository, chain, taskcluster):
    # Two pushes: the first test completed, the second one still runs.
    responses, _calls = taskcluster
    responses[ACTION_LOG] = INTERLEAVED_ACTION_LOG_TEXT
    responses[PUSH_ACTION_LOG_2] = f"Creating task with taskId {TEST_TASK_2} for {LABEL}\n"
    _set_task(chain["push_action_2"], PUSH_ACTION_2)
    _set_task(chain["test_2"], TEST_TASK_2)
    _set_job(chain["push_action_2"], job_type="Action: Backfill task on a push.")
    JobLog.objects.create(
        job=chain["push_action_2"], name="live_backing_log", url=PUSH_ACTION_LOG_2
    )
    _set_job(chain["test"])
    _set_job(chain["test_2"], state="running", result="unknown")

    [backfill] = _status(test_repository)
    assert backfill["status"] == backfill_status.ACTIVE

    _set_job(chain["test_2"])
    [backfill] = _status(test_repository)
    assert backfill["status"] == backfill_status.DONE
