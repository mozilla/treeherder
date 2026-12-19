from unittest.mock import MagicMock

import pytest
from requests.exceptions import HTTPError

from treeherder.log_parser import tasks

# The test_job fixture pulls in conftest's mock_log_parser, which replaces
# tasks.parse_logs with a no-op, so keep a reference to the real task.
from treeherder.log_parser.tasks import parse_logs
from treeherder.model.models import JobLog

LOG_URL = "https://example.com/live_backing.log"


@pytest.fixture
def make_job_log(test_job):
    def make(**kwargs):
        return JobLog.objects.create(job=test_job, name="live_backing_log", url=LOG_URL, **kwargs)

    return make


@pytest.fixture
def mock_post_log_artifacts(monkeypatch):
    mock = MagicMock()
    monkeypatch.setattr(tasks, "post_log_artifacts", mock)
    return mock


def run_parse_logs(job_log):
    parse_logs(job_log.job.id, [job_log.id], "normal")
    job_log.refresh_from_db()


def test_post_log_artifacts_counts_attempt(make_job_log, monkeypatch):
    job_log = make_job_log()
    monkeypatch.setattr(tasks, "extract_text_log_artifacts", lambda job_log: [])

    tasks.post_log_artifacts(job_log)

    job_log.refresh_from_db()
    assert job_log.parse_attempts == 1
    assert job_log.status == JobLog.PARSED


@pytest.mark.parametrize("status_code", [403, 404])
def test_post_log_artifacts_counts_unrecoverable_http_error(make_job_log, monkeypatch, status_code):
    job_log = make_job_log()

    def raise_http_error(job_log):
        raise HTTPError(response=MagicMock(status_code=status_code))

    monkeypatch.setattr(tasks, "extract_text_log_artifacts", raise_http_error)

    tasks.post_log_artifacts(job_log)

    job_log.refresh_from_db()
    assert job_log.parse_attempts == 1
    assert job_log.status == JobLog.FAILED


def test_parse_logs_parses_below_attempt_cap(make_job_log, mock_post_log_artifacts):
    job_log = make_job_log(status=JobLog.FAILED, parse_attempts=2)

    run_parse_logs(job_log)

    mock_post_log_artifacts.assert_called_once()
    assert mock_post_log_artifacts.call_args.args[0].id == job_log.id


def test_parse_logs_skips_failed_log_at_attempt_cap(make_job_log, mock_post_log_artifacts):
    job_log = make_job_log(status=JobLog.FAILED, parse_attempts=3)

    run_parse_logs(job_log)

    mock_post_log_artifacts.assert_not_called()
    assert job_log.status == JobLog.FAILED
    assert job_log.parse_attempts == 3


def test_parse_logs_keeps_parsed_status_at_attempt_cap(make_job_log, mock_post_log_artifacts):
    # A log that parsed successfully on its third attempt must stay PARSED when
    # the task is retried because another log for the same job failed.
    job_log = make_job_log(status=JobLog.PARSED, parse_attempts=3)

    run_parse_logs(job_log)

    mock_post_log_artifacts.assert_not_called()
    assert job_log.status == JobLog.PARSED
