import datetime

import pytest
from dateutil import parser
from django.urls import reverse
from rest_framework.status import HTTP_400_BAD_REQUEST

from treeherder.model.models import Bugscache, Job, TaskclusterMetadata, TextLogError


@pytest.mark.parametrize(
    ("offset", "count", "expected_num"),
    [(None, None, 10), (None, 5, 5), (5, None, 10), (0, 5, 5), (10, 10, 10)],
)
def test_job_list(client, eleven_jobs_stored, test_repository, offset, count, expected_num):
    """
    test retrieving a list of json blobs from the jobs-list
    endpoint.
    """
    url = reverse("jobs-list", kwargs={"project": test_repository.name})
    params = "&".join([f"{k}={v}" for k, v in [("offset", offset), ("count", count)] if v])
    if params:
        url += f"?{params}"
    resp = client.get(url)
    assert resp.status_code == 200
    response_dict = resp.json()
    jobs = response_dict["results"]
    assert isinstance(jobs, list)
    assert len(jobs) == expected_num
    exp_keys = [
        "submit_timestamp",
        "start_timestamp",
        "push_id",
        "result_set_id",
        "who",
        "option_collection_hash",
        "reason",
        "id",
        "job_guid",
        "state",
        "result",
        "build_platform_id",
        "end_timestamp",
        "build_platform",
        "machine_name",
        "job_group_id",
        "job_group_symbol",
        "job_group_name",
        "job_type_id",
        "job_type_name",
        "job_type_description",
        "build_architecture",
        "build_system_type",
        "job_type_symbol",
        "platform",
        "job_group_description",
        "platform_option",
        "machine_platform_os",
        "build_os",
        "machine_platform_architecture",
        "failure_classification_id",
        "tier",
        "last_modified",
        "ref_data_name",
        "signature",
        "task_id",
        "retry_id",
    ]
    for job in jobs:
        assert set(job.keys()) == set(exp_keys)


def test_job_list_bad_project(client, transactional_db):
    """
    test retrieving a job list with a bad project throws 404.
    """
    badurl = reverse("jobs-list", kwargs={"project": "badproject"})

    resp = client.get(badurl)
    assert resp.status_code == 404


def test_job_list_equals_filter(client, eleven_jobs_stored, test_repository):
    """
    test retrieving a job list with a querystring filter.
    """
    url = reverse("jobs-list", kwargs={"project": test_repository.name})
    final_url = url + "?job_guid=688ae21b-be45-4312-91e0-756482665dce/0"

    resp = client.get(final_url)
    assert resp.status_code == 200
    assert len(resp.json()["results"]) == 1


job_filter_values = [
    ("build_platform", "linux1804-64-qr"),
    ("build_platform_id", 1),
    ("build_system_type", "buildbot"),
    ("end_timestamp", 1740652931),
    ("failure_classification_id", 1),
    ("id", 1),
    ("job_group_id", 1),
    ("job_group_name", "Mochitests with networking on socket process enabled"),
    ("job_group_symbol", "M-spi-nw"),
    ("job_guid", "01d9cc37-abcd-499c-8b2f-6e0d42d1c2de/0"),
    ("job_type_id", 1),
    ("job_type_name", "test-linux1804-64-qr/debug-mochitest-browser-chrome-spi-nw-3"),
    ("job_type_symbol", "bc3"),
    ("machine_name", "8449071809674708830"),
    ("option_collection_hash", "32faaecac742100f7753f0c1d0aa0add01b4046b"),
    ("platform", "linux1804-64-qr"),
    ("reason", "scheduled"),
    (
        "ref_data_name",
        "373a024b3b2d5dcbadbd7b5b8154485e821176c1",
    ),
    ("result", "success"),
    ("result_set_id", 1),
    ("signature", "20f8025db58df9ced153cf0d304640b3c99e85be"),
    ("start_timestamp", 1740652656),
    ("state", "completed"),
    ("submit_timestamp", 1740651602),
    ("tier", 1),
    ("who", "8449071809674708830@example.com"),
]


@pytest.mark.parametrize(("fieldname", "expected"), job_filter_values)
def test_job_list_filter_fields(client, eleven_jobs_stored, test_repository, fieldname, expected):
    """
    test retrieving a job list with a querystring filter.

    values chosen above are from the 3rd of the ``eleven_stored_jobs`` so that
    we aren't just getting the first one every time.

    The field of ``last_modified`` is auto-generated, so just skipping that
    to make this test easy.
    """
    url = reverse("jobs-list", kwargs={"project": test_repository.name})
    final_url = url + f"?{fieldname}={expected}"
    resp = client.get(final_url)
    assert resp.status_code == 200
    first = resp.json()["results"][0]
    assert first[fieldname] == expected


def test_job_list_in_filter(client, eleven_jobs_stored, test_repository):
    """
    test retrieving a job list with a querystring filter.
    """
    url = reverse("jobs-list", kwargs={"project": test_repository.name})
    final_url = url + (
        "?job_guid__in="
        "002f1a2f-9f7e-4460-ba6a-b2bbf6fae336/0,"
        "69ef7298-de71-4ce3-8e38-2eb770bcaeb8/0"
    )

    resp = client.get(final_url)
    assert resp.status_code == 200
    assert len(resp.json()["results"]) == 2


def test_job_detail(client, test_job):
    """
    test retrieving a single job from the jobs-detail
    endpoint.
    """
    resp = client.get(
        reverse(
            "jobs-detail",
            kwargs={"project": test_job.repository.name, "pk": test_job.id},
        )
    )
    assert resp.status_code == 200
    assert isinstance(resp.json(), dict)
    assert resp.json()["id"] == test_job.id

    resp = client.get(
        reverse(
            "jobs-detail",
            kwargs={"project": test_job.repository.name, "pk": test_job.id},
        )
    )
    assert resp.status_code == 200
    assert resp.json()["taskcluster_metadata"] == {
        "task_id": "V3SVuxO8TFy37En_6HcXLs",
        "retry_id": 0,
    }


def test_job_detail_includes_test_manifest_fingerprint(client, test_job):
    TaskclusterMetadata.objects.filter(job=test_job).update(
        manifest_hash="0123456789abcdef", manifest_count=7, chunk_total=10
    )

    resp = client.get(
        reverse("jobs-detail", kwargs={"project": test_job.repository.name, "pk": test_job.id})
    )

    assert resp.status_code == 200
    data = resp.json()
    assert data["manifest_hash"] == "0123456789abcdef"
    assert data["manifest_count"] == 7
    assert data["chunk_total"] == 10


def test_jobs_endpoint_includes_test_manifest_fingerprint(client, test_job):
    TaskclusterMetadata.objects.filter(job=test_job).update(
        manifest_hash="0123456789abcdef", manifest_count=7
    )

    resp = client.get(reverse("jobs-list") + f"?push_id={test_job.push_id}")

    assert resp.status_code == 200
    data = resp.json()
    jobs = [dict(zip(data["job_property_names"], row)) for row in data["results"]]
    assert len(jobs) == 1
    assert jobs[0]["manifest_hash"] == "0123456789abcdef"
    assert jobs[0]["manifest_count"] == 7
    assert jobs[0]["task_id"] == "V3SVuxO8TFy37En_6HcXLs"
    assert jobs[0]["retry_id"] == 0


def test_job_detail_bad_project(client, transactional_db):
    """
    test retrieving a single job from the jobs-detail
    endpoint.
    """
    badurl = reverse("jobs-detail", kwargs={"project": "badproject", "pk": 1})
    resp = client.get(badurl)
    assert resp.status_code == 404


def test_job_detail_not_found(client, test_repository):
    """
    test retrieving a HTTP 404 from the jobs-detail
    endpoint.
    """
    resp = client.get(
        reverse("jobs-detail", kwargs={"project": test_repository.name, "pk": -32767}),
    )
    assert resp.status_code == 404


def test_text_log_errors(client, test_job):
    TextLogError.objects.create(job=test_job, line="failure 1", line_number=101)
    TextLogError.objects.create(job=test_job, line="failure 2", line_number=102)
    resp = client.get(
        reverse(
            "jobs-text-log-errors",
            kwargs={"project": test_job.repository.name, "pk": test_job.id},
        )
    )
    assert resp.status_code == 200
    assert resp.json() == [
        {
            "id": 1,
            "job": 1,
            "line": "failure 1",
            "line_number": 101,
            "new_failure": False,
        },
        {
            "id": 2,
            "job": 1,
            "line": "failure 2",
            "line_number": 102,
            "new_failure": False,
        },
    ]


def _line_bug_suggestions_url(job, pk=None):
    return reverse(
        "jobs-line-bug-suggestions",
        kwargs={"project": job.repository.name, "pk": job.id if pk is None else pk},
    )


def test_line_bug_suggestions(client, test_job):
    """Anyone may ask, and gets one suggestion per line, in order."""
    lines = [
        "TEST-UNEXPECTED-FAIL | dom/tests/test_a.html | boom",
        "TEST-UNEXPECTED-TIMEOUT | dom/tests/test_b.html | took too long",
    ]
    resp = client.post(_line_bug_suggestions_url(test_job), {"lines": lines}, format="json")
    assert resp.status_code == 200
    suggestions = resp.json()
    assert [suggestion["search"] for suggestion in suggestions] == lines
    assert [suggestion["path_end"] for suggestion in suggestions] == [
        "dom/tests/test_a.html",
        "dom/tests/test_b.html",
    ]
    assert all(suggestion["line_number"] is None for suggestion in suggestions)


def test_line_bug_suggestions_find_bugs(client, test_job):
    """A LeakSanitizer line of a job whose log was too big to parse finds the
    bug filed for it."""
    line = (
        "TEST-UNEXPECTED-FAIL | LeakSanitizer | leak at mozilla::dom::AllocateProtoAndIfaceCache, "
        "mozilla::dom::CreateGlobal, mozilla::dom::Window_Binding::Wrap, CreateNativeGlobalForInner"
    )
    Bugscache.objects.create(
        bugzilla_id=1990001,
        status="NEW",
        keywords="intermittent-failure",
        summary=f"Intermittent {line}",
        modified="2010-01-01 00:00:00",
    )
    resp = client.post(_line_bug_suggestions_url(test_job), {"lines": [line]}, format="json")
    assert resp.status_code == 200
    [suggestion] = resp.json()
    assert [bug["id"] for bug in suggestion["bugs"]["open_recent"]] == [1990001]


def test_line_bug_suggestions_capped(client, test_job):
    """No more lines, nor longer ones, than the log parser stores."""
    long_line = "TEST-UNEXPECTED-FAIL | dom/tests/test_long.html | " + "x" * 600
    lines = [long_line] + [
        f"TEST-UNEXPECTED-FAIL | dom/tests/test_{i}.html | boom" for i in range(50)
    ]
    resp = client.post(_line_bug_suggestions_url(test_job), {"lines": lines}, format="json")
    assert resp.status_code == 200
    suggestions = resp.json()
    assert len(suggestions) == 40
    assert suggestions[0]["search"] == long_line[:500]


@pytest.mark.parametrize(
    "body",
    [{}, {"lines": "TEST-UNEXPECTED-FAIL | a | b"}, {"lines": [1]}, ["TEST-UNEXPECTED-FAIL"]],
)
def test_line_bug_suggestions_bad_body(client, test_job, body):
    resp = client.post(_line_bug_suggestions_url(test_job), body, format="json")
    assert resp.status_code == HTTP_400_BAD_REQUEST


def test_line_bug_suggestions_unknown_job(client, test_job):
    resp = client.post(_line_bug_suggestions_url(test_job, pk=-32767), {"lines": []}, format="json")
    assert resp.status_code == 404


@pytest.mark.parametrize(
    ("offset", "count", "expected_num"),
    [(None, None, 6), (None, 2, 6), (1, None, 5), (0, 1, 6), (2, 10, 4)],
)
def test_list_similar_jobs(client, eleven_jobs_stored, offset, count, expected_num):
    """
    test retrieving similar jobs
    """
    job = Job.objects.get(id=1)

    url = reverse("jobs-similar-jobs", kwargs={"project": job.repository.name, "pk": job.id})
    params = "&".join([f"{k}={v}" for k, v in [("offset", offset), ("count", 100)] if v])
    if params:
        url += f"?{params}"
    resp = client.get(url)

    assert resp.status_code == 200

    similar_jobs = resp.json()

    assert "results" in similar_jobs

    assert isinstance(similar_jobs["results"], list)

    assert len(similar_jobs["results"]) == expected_num


@pytest.mark.parametrize(
    "lm_key,lm_value,exp_status, exp_job_count",
    [
        ("last_modified__gt", "2016-07-18T22:16:58.000", 200, 10),
        ("last_modified__lt", "2016-07-18T22:16:58.000", 200, 3),
        ("last_modified__gt", "-Infinity", HTTP_400_BAD_REQUEST, 0),
        ("last_modified__gt", "whatever", HTTP_400_BAD_REQUEST, 0),
    ],
)
def test_last_modified(
    client,
    eleven_jobs_stored,
    test_repository,
    lm_key,
    lm_value,
    exp_status,
    exp_job_count,
):
    try:
        param_date = parser.parse(lm_value)
        newer_date = param_date - datetime.timedelta(minutes=10)

        # modify job last_modified for 3 jobs
        Job.objects.filter(id__in=[j.id for j in Job.objects.all()[:3]]).update(
            last_modified=newer_date
        )
    except ValueError:
        # no problem.  these params are the wrong
        pass

    url = reverse("jobs-list", kwargs={"project": test_repository.name})
    final_url = url + (f"?{lm_key}={lm_value}")

    resp = client.get(final_url)
    assert resp.status_code == exp_status
    if exp_status == 200:
        assert len(resp.json()["results"]) == exp_job_count
