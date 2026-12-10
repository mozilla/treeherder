import gzip
import json

import pytest
import responses

from treeherder.model.models import JobLog
from treeherder.perf import ingest_data
from treeherder.perf.ingest_data import post_perfherder_artifacts
from treeherder.perf.models import PerformanceDatum, PerformanceFramework

PERF_URL = "https://tc.example/artifacts/public/test_info/perfherder-data-browsertime.json"


@pytest.fixture
def perf_data():
    PerformanceFramework.objects.get_or_create(name="browsertime", enabled=True)
    return {
        "framework": {"name": "browsertime"},
        "suites": [
            {
                "name": "youtube-watch",
                "lowerIsBetter": True,
                "value": 10.0,
                "unit": "ms",
                "subtests": [{"name": "fcp", "value": 20.0, "unit": "ms"}],
            }
        ],
    }


@pytest.fixture
def perf_job_log(perf_job):
    return JobLog.objects.create(job=perf_job, name="perfherder-data-browsertime", url=PERF_URL)


def _serve(body, **headers):
    responses.add(responses.GET, PERF_URL, body=body, adding_headers=headers or None)


@responses.activate
def test_stores_perf_data(perf_job_log, perf_data, generic_reference_data):
    _serve(gzip.compress(json.dumps(perf_data).encode()), **{"Content-Encoding": "gzip"})

    post_perfherder_artifacts(perf_job_log)

    perf_job_log.refresh_from_db()
    assert perf_job_log.status == JobLog.PARSED
    assert sorted(PerformanceDatum.objects.values_list("value", flat=True)) == [10.0, 20.0]


@responses.activate
def test_parses_the_json_once(perf_job_log, perf_data, generic_reference_data, monkeypatch):
    """The payload used to be parsed, serialized again and parsed a second time."""
    from treeherder.etl import perf

    calls = []
    # ingest_data uses the json module and etl.perf uses simplejson: count both.
    for module in (ingest_data.json, perf.json):
        real_loads = module.loads
        monkeypatch.setattr(
            module, "loads", lambda s, real_loads=real_loads: calls.append(1) or real_loads(s)
        )
    _serve(json.dumps(perf_data).encode())

    post_perfherder_artifacts(perf_job_log)

    assert len(calls) == 1
    assert PerformanceDatum.objects.count() == 2


@responses.activate
def test_skips_a_large_content_length(perf_job_log, perf_data):
    _serve(b"{}", **{"Content-Length": str(ingest_data.MAX_JSON_SIZE + 1)})

    post_perfherder_artifacts(perf_job_log)

    perf_job_log.refresh_from_db()
    assert perf_job_log.status == JobLog.SKIPPED_SIZE


@responses.activate
def test_skips_json_over_the_decompressed_limit(perf_job_log, perf_data, monkeypatch):
    """Content-Length is the compressed size, so a small gzipped download can
    still be large once decompressed; it is limited as it is read."""
    body = json.dumps(perf_data).encode()
    monkeypatch.setattr(ingest_data, "MAX_DECOMPRESSED_JSON_SIZE", len(body) - 1)
    _serve(gzip.compress(body), **{"Content-Encoding": "gzip"})

    post_perfherder_artifacts(perf_job_log)

    perf_job_log.refresh_from_db()
    assert perf_job_log.status == JobLog.SKIPPED_SIZE
    assert PerformanceDatum.objects.count() == 0


@responses.activate
def test_marks_invalid_json_failed(perf_job_log):
    _serve(b'{"framework": ')

    post_perfherder_artifacts(perf_job_log)

    perf_job_log.refresh_from_db()
    assert perf_job_log.status == JobLog.FAILED
