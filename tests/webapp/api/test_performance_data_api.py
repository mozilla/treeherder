import copy
import datetime
from collections import defaultdict
from urllib.parse import urlencode

import pytest
from django.urls import reverse

from tests.conftest import create_perf_alert
from treeherder.model.models import Job, MachinePlatform, Push
from treeherder.perf import backfill_status
from treeherder.perf.models import (
    PerformanceAlert,
    PerformanceDatum,
    PerformanceDatumReplicate,
    PerformanceFramework,
    PerformanceSignature,
)
from treeherder.webapp.api.performance_data import PerformanceSummary

pytestmark = pytest.mark.perf

NOW = datetime.datetime.now()
ONE_DAY_AGO = NOW - datetime.timedelta(days=1)
THREE_DAYS_AGO = NOW - datetime.timedelta(days=3)
SEVEN_DAYS_AGO = NOW - datetime.timedelta(days=7)


@pytest.fixture
def summary_perf_signature(test_perf_signature):
    # summary performance signature don't have test value
    signature = PerformanceSignature.objects.create(
        repository=test_perf_signature.repository,
        signature_hash=(40 * "s"),
        framework=test_perf_signature.framework,
        platform=test_perf_signature.platform,
        option_collection=test_perf_signature.option_collection,
        suite="mysuite",
        test="",
        extra_options="e10s shell",
        has_subtests=True,
        last_updated=datetime.datetime.now(),
    )
    test_perf_signature.parent_signature = signature
    test_perf_signature.save()
    return signature


@pytest.fixture
def test_perf_signature_same_hash_different_framework(test_perf_signature):
    # a new signature, same as the test_perf_signature in every
    # way, except it belongs to a different "framework"
    new_framework = PerformanceFramework.objects.create(name="test_talos_2", enabled=True)
    new_signature = PerformanceSignature.objects.create(
        repository=test_perf_signature.repository,
        signature_hash=test_perf_signature.signature_hash,
        framework=new_framework,
        platform=test_perf_signature.platform,
        option_collection=test_perf_signature.option_collection,
        suite=test_perf_signature.suite,
        test=test_perf_signature.test,
        has_subtests=test_perf_signature.has_subtests,
        last_updated=test_perf_signature.last_updated,
    )
    return new_signature


def test_no_summary_performance_data(client, test_perf_signature, test_repository):
    resp = client.get(
        reverse("performance-signatures-list", kwargs={"project": test_repository.name})
    )
    assert resp.status_code == 200
    assert resp.json() == {
        str(test_perf_signature.id): {
            "id": test_perf_signature.id,
            "signature_hash": test_perf_signature.signature_hash,
            "test": test_perf_signature.test,
            "application": test_perf_signature.application,
            "suite": test_perf_signature.suite,
            "tags": test_perf_signature.tags.split(" "),
            "option_collection_hash": test_perf_signature.option_collection.option_collection_hash,
            "framework_id": test_perf_signature.framework.id,
            "machine_platform": test_perf_signature.platform.platform,
            "extra_options": test_perf_signature.extra_options.split(" "),
            "measurement_unit": test_perf_signature.measurement_unit,
            "should_alert": test_perf_signature.should_alert,
        }
    }


def test_performance_platforms(client, test_perf_signature):
    resp = client.get(
        reverse(
            "performance-signatures-platforms-list",
            kwargs={"project": test_perf_signature.repository.name},
        )
    )
    assert resp.status_code == 200
    assert resp.json() == ["win7"]


def test_performance_platforms_expired_test(client, test_perf_signature):
    # check that we have no performance platform if the signatures are too old
    test_perf_signature.last_updated = datetime.datetime.utcfromtimestamp(0)
    test_perf_signature.save()
    resp = client.get(
        reverse(
            "performance-signatures-platforms-list",
            kwargs={"project": test_perf_signature.repository.name},
        )
        + "?interval=86400"
    )
    assert resp.status_code == 200
    assert resp.json() == []


def test_performance_platforms_framework_filtering(client, test_perf_signature):
    # check framework filtering
    framework2 = PerformanceFramework.objects.create(name="test_talos2", enabled=True)
    platform2 = MachinePlatform.objects.create(os_name="win", platform="win7-a", architecture="x86")
    PerformanceSignature.objects.create(
        repository=test_perf_signature.repository,
        signature_hash=test_perf_signature.signature_hash,
        framework=framework2,
        platform=platform2,
        option_collection=test_perf_signature.option_collection,
        suite=test_perf_signature.suite,
        test=test_perf_signature.test,
        has_subtests=test_perf_signature.has_subtests,
        last_updated=test_perf_signature.last_updated,
    )

    # by default should return both
    resp = client.get(
        reverse(
            "performance-signatures-platforms-list",
            kwargs={"project": test_perf_signature.repository.name},
        )
    )
    assert resp.status_code == 200
    assert sorted(resp.json()) == ["win7", "win7-a"]

    # if we specify just one framework, should only return one
    resp = client.get(
        reverse(
            "performance-signatures-platforms-list",
            kwargs={"project": test_perf_signature.repository.name},
        )
        + f"?framework={framework2.id}"
    )
    assert resp.status_code == 200
    assert resp.json() == ["win7-a"]


def test_summary_performance_data(
    client, test_repository, summary_perf_signature, test_perf_signature
):
    summary_signature_id = summary_perf_signature.id
    resp = client.get(
        reverse("performance-signatures-list", kwargs={"project": test_repository.name})
    )
    assert resp.status_code == 200

    resp = client.get(
        reverse("performance-signatures-list", kwargs={"project": test_repository.name})
    )
    assert resp.status_code == 200

    assert len(resp.data.keys()) == 2
    assert set(resp.data.keys()) == {test_perf_signature.id, summary_signature_id}

    for signature in [summary_perf_signature, test_perf_signature]:
        expected = {
            "id": signature.id,
            "signature_hash": signature.signature_hash,
            "suite": signature.suite,
            "option_collection_hash": signature.option_collection.option_collection_hash,
            "framework_id": signature.framework_id,
            "machine_platform": signature.platform.platform,
            "should_alert": signature.should_alert,
        }
        if signature.test:
            expected["test"] = signature.test
        if signature.has_subtests:
            expected["has_subtests"] = True
        if signature.tags:
            # tags stored as charField but api returns as list
            expected["tags"] = signature.tags.split(" ")
        if signature.parent_signature:
            expected["parent_signature"] = signature.parent_signature.signature_hash
        if signature.extra_options:
            # extra_options stored as charField but api returns as list
            expected["extra_options"] = signature.extra_options.split(" ")
        if signature.measurement_unit:
            expected["measurement_unit"] = signature.measurement_unit
        if signature.application:
            expected["application"] = signature.application
        assert resp.data[signature.id] == expected


def test_filter_signatures_by_framework(
    client, test_repository, test_perf_signature, test_perf_signature_same_hash_different_framework
):
    signature2 = test_perf_signature_same_hash_different_framework

    # Filter by original framework
    resp = client.get(
        reverse("performance-signatures-list", kwargs={"project": test_repository.name})
        + f"?framework={test_perf_signature.framework.id}",
    )
    assert resp.status_code == 200
    assert len(resp.data.keys()) == 1
    assert resp.data[test_perf_signature.id]["framework_id"] == test_perf_signature.framework.id

    # Filter by new framework
    resp = client.get(
        reverse("performance-signatures-list", kwargs={"project": test_repository.name})
        + f"?framework={signature2.framework.id}",
    )
    assert resp.status_code == 200
    assert len(resp.data.keys()) == 1
    assert resp.data[signature2.id]["framework_id"] == signature2.framework.id


def test_filter_data_by_no_retriggers(
    client,
    test_repository,
    test_perf_signature,
    test_perf_signature_2,
    push_stored,
    test_perf_signature_same_hash_different_framework,
):
    push = Push.objects.get(id=1)
    push2 = Push.objects.get(id=2)

    signature_for_retrigger_data = test_perf_signature_same_hash_different_framework

    PerformanceDatum.objects.create(
        repository=test_perf_signature.repository,
        push=push,
        signature=test_perf_signature,
        value=0.0,
        push_timestamp=push.time,
    )

    PerformanceDatum.objects.create(
        repository=signature_for_retrigger_data.repository,
        push=push,
        signature=signature_for_retrigger_data,
        value=0.0,
        push_timestamp=push.time,
    )

    # new perf data where the signature has the same hash as the one's above,
    # but the perf data contains different push id
    test_perf_signature_2.signature_hash = test_perf_signature.signature_hash
    test_perf_signature_2.save()
    PerformanceDatum.objects.create(
        repository=test_perf_signature_2.repository,
        push=push2,
        signature=test_perf_signature_2,
        value=0.0,
        push_timestamp=push2.time,
    )

    resp = client.get(
        reverse("performance-data-list", kwargs={"project": test_repository.name})
        + f"?signatures={test_perf_signature.signature_hash}&no_retriggers=true"
    )
    assert resp.status_code == 200
    datums = resp.data[test_perf_signature.signature_hash]
    assert len(datums) == 2
    signature_ids = set(datum["signature_id"] for datum in datums)
    # test_perf_signature_2 is the only option for push2, so it must always appear
    assert test_perf_signature_2.id in signature_ids
    # Exactly one of the two push1 signatures survived deduplication
    push1_signature_ids = {test_perf_signature.id, signature_for_retrigger_data.id}
    assert len(signature_ids & push1_signature_ids) == 1


def test_filter_data_by_framework(
    client,
    test_repository,
    test_perf_signature,
    push_stored,
    test_perf_signature_same_hash_different_framework,
):
    signature2 = test_perf_signature_same_hash_different_framework
    push = Push.objects.get(id=1)
    for signature in [test_perf_signature, signature2]:
        PerformanceDatum.objects.create(
            repository=signature.repository,
            push=push,
            signature=signature,
            value=0.0,
            push_timestamp=push.time,
        )

    # No filtering, return two datapoints (this behaviour actually sucks,
    # but it's "by design" for now, see bug 1265709)
    resp = client.get(
        reverse("performance-data-list", kwargs={"project": test_repository.name})
        + "?signatures="
        + test_perf_signature.signature_hash
    )
    assert resp.status_code == 200
    datums = resp.data[test_perf_signature.signature_hash]
    assert len(datums) == 2
    assert set(datum["signature_id"] for datum in datums) == {1, 2}

    # Filtering by first framework
    resp = client.get(
        reverse("performance-data-list", kwargs={"project": test_repository.name})
        + f"?signatures={test_perf_signature.signature_hash}&framework={test_perf_signature.framework.id}"
    )
    assert resp.status_code == 200
    datums = resp.data[test_perf_signature.signature_hash]
    assert len(datums) == 1
    assert datums[0]["signature_id"] == 1

    # Filtering by second framework
    resp = client.get(
        reverse("performance-data-list", kwargs={"project": test_repository.name})
        + f"?signatures={test_perf_signature.signature_hash}&framework={signature2.framework.id}"
    )
    assert resp.status_code == 200
    datums = resp.data[test_perf_signature.signature_hash]
    assert len(datums) == 1
    assert datums[0]["signature_id"] == 2


def test_filter_signatures_by_interval(client, test_perf_signature):
    # interval for the last 24 hours, only one signature exists last updated within that timeframe
    resp = client.get(
        reverse(
            "performance-signatures-list", kwargs={"project": test_perf_signature.repository.name}
        )
        + "?interval=86400"
    )
    assert resp.status_code == 200
    assert len(resp.json().keys()) == 1
    assert resp.json()[str(test_perf_signature.id)]["id"] == 1


@pytest.mark.parametrize(
    "start_date, end_date, exp_count, exp_id",
    [(SEVEN_DAYS_AGO, ONE_DAY_AGO, 1, 1), (THREE_DAYS_AGO, "", 1, 1), (ONE_DAY_AGO, "", 0, 0)],
)
def test_filter_signatures_by_range(
    client, test_perf_signature, start_date, end_date, exp_count, exp_id
):
    # set signature last updated to 3 days ago
    test_perf_signature.last_updated = THREE_DAYS_AGO
    test_perf_signature.save()

    resp = client.get(
        reverse(
            "performance-signatures-list", kwargs={"project": test_perf_signature.repository.name}
        )
        + f"?start_date={start_date}&end_date={end_date}"
    )
    assert resp.status_code == 200
    assert len(resp.json().keys()) == exp_count
    if exp_count != 0:
        assert resp.json()[str(test_perf_signature.id)]["id"] == exp_id


@pytest.mark.parametrize("interval, exp_push_ids", [(86400, {1}), (86400 * 3, {2, 1})])
def test_filter_data_by_interval(
    client, test_repository, test_perf_signature, interval, exp_push_ids
):
    # create some test data
    for i, timestamp in enumerate(
        [NOW, NOW - datetime.timedelta(days=2), NOW - datetime.timedelta(days=7)]
    ):
        push = Push.objects.create(
            repository=test_repository,
            revision=f"abcdefgh{i}",
            author="foo@bar.com",
            time=timestamp,
        )
        PerformanceDatum.objects.create(
            repository=test_perf_signature.repository,
            push=push,
            signature=test_perf_signature,
            value=i,
            push_timestamp=timestamp,
        )

    # going back interval of 1 day, should find 1 item
    resp = client.get(
        reverse("performance-data-list", kwargs={"project": test_repository.name})
        + f"?signature_id={test_perf_signature.id}&interval={interval}"
    )

    assert resp.status_code == 200

    perf_data = resp.data[test_perf_signature.signature_hash]
    push_ids = {datum["push_id"] for datum in perf_data}
    assert push_ids == exp_push_ids


@pytest.mark.parametrize(
    "start_date, end_date, exp_push_ids",
    [(SEVEN_DAYS_AGO, THREE_DAYS_AGO, {3}), (THREE_DAYS_AGO, "", {2, 1})],
)
def test_filter_data_by_range(
    client, test_repository, test_perf_signature, start_date, end_date, exp_push_ids
):
    # create some test data
    for i, timestamp in enumerate(
        [NOW, NOW - datetime.timedelta(days=2), NOW - datetime.timedelta(days=5)]
    ):
        push = Push.objects.create(
            repository=test_repository,
            revision=f"abcdefgh{i}",
            author="foo@bar.com",
            time=timestamp,
        )
        PerformanceDatum.objects.create(
            repository=test_perf_signature.repository,
            push=push,
            signature=test_perf_signature,
            value=i,
            push_timestamp=timestamp,
        )

    resp = client.get(
        reverse("performance-data-list", kwargs={"project": test_repository.name})
        + f"?signature_id={test_perf_signature.id}&start_date={start_date}&end_date={end_date}"
    )

    assert resp.status_code == 200

    perf_data = resp.data[test_perf_signature.signature_hash]
    push_ids = {datum["push_id"] for datum in perf_data}
    assert push_ids == exp_push_ids


def test_job_ids_validity(client, test_repository):
    resp = client.get(
        reverse("performance-data-list", kwargs={"project": test_repository.name}) + "?job_id=1"
    )
    assert resp.status_code == 200

    resp = client.get(
        reverse("performance-data-list", kwargs={"project": test_repository.name}) + "?job_id=foo"
    )
    assert resp.status_code == 400


def test_filter_data_by_signature(
    client, test_repository, test_perf_signature, summary_perf_signature
):
    push = Push.objects.create(
        repository=test_repository, revision="abcdefghi", author="foo@bar.com", time=NOW
    )
    for i, signature in enumerate([test_perf_signature, summary_perf_signature]):
        PerformanceDatum.objects.create(
            repository=signature.repository,
            push=push,
            signature=signature,
            value=i,
            push_timestamp=NOW,
        )

    # test that we get the expected value for all different permutations of
    # passing in signature_id and signature hash
    for i, signature in enumerate([test_perf_signature, summary_perf_signature]):
        for param, value in [
            ("signatures", signature.signature_hash),
            ("signature_id", signature.id),
        ]:
            resp = client.get(
                reverse("performance-data-list", kwargs={"project": test_repository.name})
                + f"?{param}={value}"
            )
            assert resp.status_code == 200
            assert len(resp.data.keys()) == 1
            assert len(resp.data[signature.signature_hash]) == 1
            assert resp.data[signature.signature_hash][0]["signature_id"] == signature.id
            assert resp.data[signature.signature_hash][0]["value"] == float(i)


def test_perf_summary(client, test_perf_signature, test_perf_data):
    test_perf_signature.should_alert = True
    test_perf_signature.alert_change_type = 1
    test_perf_signature.alert_threshold = 2.0
    test_perf_signature.save()

    query_params1 = f"?repository={test_perf_signature.repository.name}&framework={test_perf_signature.framework_id}&interval=172800&no_subtests=true&revision={test_perf_data[0].push.revision}"

    query_params2 = f"?repository={test_perf_signature.repository.name}&framework={test_perf_signature.framework_id}&interval=172800&no_subtests=true&startday=2024-02-01T23%3A28%3A29&endday=2025-03-28T23%3A28%3A29"

    expected = [
        {
            "signature_id": test_perf_signature.id,
            "framework_id": test_perf_signature.framework_id,
            "signature_hash": test_perf_signature.signature_hash,
            "platform": test_perf_signature.platform.platform,
            "test": test_perf_signature.test,
            "application": test_perf_signature.application,
            "submit_times": [test_perf_data[0].job.submit_time.strftime("%Y-%m-%dT%H:%M:%S")],
            "lower_is_better": test_perf_signature.lower_is_better,
            "has_subtests": test_perf_signature.has_subtests,
            "tags": test_perf_signature.tags,
            "measurement_unit": test_perf_signature.measurement_unit,
            "values": [test_perf_data[0].value],
            "name": "mysuite mytest opt e10s opt",
            "parent_signature": None,
            "job_ids": [test_perf_data[0].job_id],
            "suite": test_perf_signature.suite,
            "repository_name": test_perf_signature.repository.name,
            "repository_id": test_perf_signature.repository.id,
            "data": [],
            "should_alert": True,
            "alert_change_type": 1,
            "alert_threshold": 2,
        }
    ]

    resp1 = client.get(reverse("performance-summary") + query_params1)
    assert resp1.status_code == 200
    assert resp1.json() == expected

    expected[0]["values"] = [item.value for item in test_perf_data]
    expected[0]["job_ids"] = [item.job_id for item in test_perf_data]
    expected[0]["submit_times"] = [
        item.job.submit_time.strftime("%Y-%m-%dT%H:%M:%S") for item in test_perf_data
    ]
    resp2 = client.get(reverse("performance-summary") + query_params2)
    assert resp2.status_code == 200
    assert resp2.json() == expected


def summary_query_params(signature, perf_data, **extra):
    """
    An `all_data` query for one signature, spanning the data it was given.

    We expand the time window outwards by one day so that it definitely
    covers the entire data and we don't end up checking an empty list.
    """
    timestamps = [datum.push_timestamp for datum in perf_data]
    one_day = datetime.timedelta(days=1)
    return "?" + urlencode(
        {
            "repository": signature.repository.name,
            "framework": signature.framework_id,
            "signature": signature.id,
            "startday": (min(timestamps) - one_day).isoformat(),
            "endday": (max(timestamps) + one_day).isoformat(),
            "all_data": "true",
            **extra,
        }
    )


@pytest.mark.parametrize("replicates", ["true", "false"])
def test_perf_summary_data_includes_submit_time(
    client, test_perf_signature, test_perf_data, replicates
):
    """
    Test that `submit_time` is not null when using `replicates=true`.

    The `replicates=false` case goes through a code path that was already
    correct; it's covered here as a regression guard.
    """

    # Add a replicate row - the fixture doesn't have any replicates.
    PerformanceDatumReplicate.objects.create(
        performance_datum=test_perf_data[0], value=test_perf_data[0].value
    )

    query_params = summary_query_params(test_perf_signature, test_perf_data, replicates=replicates)

    response = client.get(reverse("performance-summary") + query_params)
    assert response.status_code == 200

    data = response.json()[0]["data"]
    expected = {datum.job.submit_time.strftime("%Y-%m-%dT%H:%M:%S") for datum in test_perf_data}
    # One row per datum: the single replicate we added stands in for its datum's
    # value rather than adding a row.
    assert len(data) == len(test_perf_data)
    assert {row["submit_time"] for row in data} == expected


@pytest.mark.parametrize("replicates", ["true", "false"])
def test_perf_summary_data_includes_machine_name(
    client, test_perf_signature, test_perf_data, replicates
):
    """
    Check that "machine_name" is present on each datum.

    We test both `replicates=true` `replicates=false` because the
    two modes use different code to create the datum objects.
    """
    query_params = summary_query_params(test_perf_signature, test_perf_data, replicates=replicates)

    response = client.get(reverse("performance-summary") + query_params)
    assert response.status_code == 200

    data = response.json()[0]["data"]
    assert len(data) == len(test_perf_data)

    expected_names = {datum.job.machine.name for datum in test_perf_data}
    assert expected_names, "fixture jobs should have machines"
    assert {row["machine_name"] for row in data} == expected_names


def test_perf_summary_should_alert_is_false_edge_case(
    client, test_perf_signature, test_perf_signature_2, test_perf_data
):
    """
    If a suite has a `should_alert` value of either null or True and there is a suite-level value set,
    but the subtests do not have the `should_alert` set to True, then those subtests will not trigger an alert.
    A null value for these subtests indicates that the `should_alert` parameter is set to False.
    """
    parent_signature = test_perf_signature
    subtest_signature = test_perf_signature_2

    # For the subtests signature: the parent_signature needs to be set, should_alert is set to None
    subtest_signature.parent_signature = parent_signature
    subtest_signature.should_alert = None
    subtest_signature.alert_change_type = 1
    subtest_signature.alert_threshold = 2.0
    subtest_signature.save()

    # For the parent signature: should_alert needs to be set to None/True and
    # there is at least one related performance datum value which is not None
    # (condition met by using the test_perf_data fixture).
    parent_signature.should_alert = True
    parent_signature.save()

    query_params = f"?repository={subtest_signature.repository.name}&framework={subtest_signature.framework_id}&interval=172800&signature={subtest_signature.id}&all_data=true&replicates=false"

    expected = [
        {
            "signature_id": subtest_signature.id,
            "framework_id": subtest_signature.framework_id,
            "signature_hash": subtest_signature.signature_hash,
            "platform": subtest_signature.platform.platform,
            "test": subtest_signature.test,
            "application": subtest_signature.application,
            "lower_is_better": subtest_signature.lower_is_better,
            "has_subtests": subtest_signature.has_subtests,
            "tags": subtest_signature.tags,
            "measurement_unit": subtest_signature.measurement_unit,
            "values": [],
            "name": "mysuite2 mytest2 opt e10s opt",
            "parent_signature": parent_signature.id,
            "job_ids": [],
            "submit_times": [],
            "suite": subtest_signature.suite,
            "repository_name": subtest_signature.repository.name,
            "repository_id": subtest_signature.repository.id,
            "data": [],
            "should_alert": False,
            "alert_change_type": 1,
            "alert_threshold": 2.0,
        }
    ]

    response = client.get(reverse("performance-summary") + query_params)
    assert response.status_code == 200
    assert response.json() == expected


def test_data_points_from_same_push_are_ordered_chronologically(
    client, test_perf_signature, test_perf_data
):
    """
    The chronological order for data points associated to a single push
    is based upon the order of their related job. If related jobs are
    ordered, the data points are considered ordered.

    As job ids are auto incremented, older jobs have smaller ids than newer ones.
    Thus, these ids are sufficient to check for chronological order.
    """
    query_params = f"?repository={test_perf_signature.repository.name}&framework={test_perf_signature.framework_id}&interval=172800&no_subtests=true&startday=2013-11-01T23%3A28%3A29&endday=2013-11-30T23%3A28%3A29"

    response = client.get(reverse("performance-summary") + query_params)
    assert response.status_code == 200

    job_ids = response.json()[0]["job_ids"]
    assert job_ids == sorted(job_ids)


def test_perf_summary_omits_missing_data_field_by_default(
    client, test_perf_signature, test_perf_data
):
    """Without include_missing_data, the response omits the missing_data field."""
    query_params = (
        f"?repository={test_perf_signature.repository.name}"
        f"&framework={test_perf_signature.framework_id}"
        f"&interval=172800"
        f"&signature={test_perf_signature.id}"
        f"&all_data=true"
    )
    response = client.get(reverse("performance-summary") + query_params)
    assert response.status_code == 200
    assert "missing_data" not in response.json()[0]


def test_perf_summary_includes_missing_data_field_when_enabled(
    client, test_perf_signature, test_perf_data
):
    """With include_missing_data=true, the response includes a missing_data list."""
    query_params = (
        f"?repository={test_perf_signature.repository.name}"
        f"&framework={test_perf_signature.framework_id}"
        f"&interval=172800"
        f"&signature={test_perf_signature.id}"
        f"&all_data=true"
        f"&include_missing_data=true"
    )
    response = client.get(reverse("performance-summary") + query_params)
    assert response.status_code == 200
    body = response.json()[0]
    assert "missing_data" in body
    assert isinstance(body["missing_data"], list)


def _align_datum_jobs_to_signature(signature):
    """
    Align the datum-producing jobs (pushes 1-4) so their job_type, platform,
    and option_collection_hash match the given signature. Returns the template
    job so callers can assign the same attributes to additional jobs.
    """
    template_job = Job.objects.filter(push_id=1).first()
    template_job.machine_platform = signature.platform
    template_job.option_collection_hash = signature.option_collection.option_collection_hash
    template_job.save()
    jobs_to_update = list(Job.objects.filter(push_id__in=[1, 2, 3, 4]))
    for job in jobs_to_update:
        job.job_type = template_job.job_type
        job.machine_platform = template_job.machine_platform
        job.option_collection_hash = template_job.option_collection_hash
    Job.objects.bulk_update(
        jobs_to_update, ["job_type", "machine_platform", "option_collection_hash"]
    )
    return template_job


def _setup_missing_data_test_pushes(base):
    """
    Assign deterministic times to pushes 1-6 so that pushes 5 and 6 fall
    between the datum-producing pushes (1-4) in chronological order:
      push 1 → base + 0d
      push 2 → base + 1d
      push 5 → base + 1d 12h  (in range, between push 2 and push 3)
      push 6 → base + 2d 12h  (in range, between push 3 and push 4)
      push 3 → base + 2d
      push 4 → base + 3d
    """
    pushes = list(Push.objects.order_by("id")[:6])
    assert len(pushes) >= 6, "Need at least 6 pushes in the test database"
    pushes[0].time = base
    pushes[1].time = base + datetime.timedelta(days=1)
    pushes[4].time = base + datetime.timedelta(days=1, hours=12)
    pushes[5].time = base + datetime.timedelta(days=2, hours=12)
    pushes[2].time = base + datetime.timedelta(days=2)
    pushes[3].time = base + datetime.timedelta(days=3)
    Push.objects.bulk_update(pushes, ["time"])


def _sync_datum_timestamps(signature):
    """Sync each datum's push_timestamp with its push.time for the time-range filter."""
    datums = list(PerformanceDatum.objects.filter(signature=signature).select_related("push"))
    for pd in datums:
        pd.push_timestamp = pd.push.time
    PerformanceDatum.objects.bulk_update(datums, ["push_timestamp"])


def _configure_job(job, template_job, result, state=None):
    """Set job_type/platform/option_collection_hash from template_job, then save."""
    job.job_type = template_job.job_type
    job.machine_platform = template_job.machine_platform
    job.option_collection_hash = template_job.option_collection_hash
    job.result = result
    if state is not None:
        job.state = state
    job.save()


def _missing_data_query_params(signature):
    return (
        f"?repository={signature.repository.name}"
        f"&framework={signature.framework_id}"
        f"&startday=2023-01-01T00%3A00%3A00"
        f"&endday=2025-01-01T00%3A00%3A00"
        f"&signature={signature.id}"
        f"&all_data=true"
        f"&include_missing_data=true"
    )


def test_perf_summary_missing_data_classifies_failed_and_not_run(
    client, test_repository, test_perf_signature, test_perf_data
):
    """
    Pushes within the data range with no datum are classified as 'failed'
    (matching jobs exist but all failed) or 'not_run' (no matching job exists).
    Multiple failed jobs on the same push collapse to one entry.
    """
    _setup_missing_data_test_pushes(datetime.datetime(2024, 1, 1))
    _sync_datum_timestamps(test_perf_signature)
    template_job = _align_datum_jobs_to_signature(test_perf_signature)

    # Push 5: two matching jobs, both failed → expect one 'failed' entry
    push5_jobs = list(Job.objects.filter(push_id=5)[:2])
    _configure_job(push5_jobs[0], template_job, result="testfailed")
    _configure_job(push5_jobs[1], template_job, result="busted")

    # Push 6: no matching job (force a non-matching option_collection_hash)
    Job.objects.filter(push_id=6).update(option_collection_hash="no-match-hash")

    response = client.get(
        reverse("performance-summary") + _missing_data_query_params(test_perf_signature)
    )
    assert response.status_code == 200

    missing = response.json()[0]["missing_data"]
    by_push = {m["push_id"]: m for m in missing}

    assert sum(1 for m in missing if m["push_id"] == 5) == 1
    assert by_push[5]["status"] == "failed"
    assert by_push[5]["job_id"] is not None
    assert by_push[6]["status"] == "not_run"
    assert by_push[6]["job_id"] is None


def test_perf_summary_missing_data_success_job_no_datum(
    client, test_repository, test_perf_signature, test_perf_data
):
    """
    A push whose matching job succeeded but produced no PerformanceDatum should
    appear in missing_data as 'not_run' (data-collection gap). A push where a
    failure co-exists with a success should appear as 'failed'.
    """
    _setup_missing_data_test_pushes(datetime.datetime(2024, 10, 1))
    _sync_datum_timestamps(test_perf_signature)
    template_job = _align_datum_jobs_to_signature(test_perf_signature)

    # Push 5: job succeeded but left no datum → 'not_run'
    push5_job = Job.objects.filter(push_id=5).first()
    _configure_job(push5_job, template_job, result="success", state="completed")

    # Push 6: one success + one failure, no datum → 'failed'
    push6_jobs = list(Job.objects.filter(push_id=6)[:2])
    _configure_job(push6_jobs[0], template_job, result="success", state="completed")
    _configure_job(push6_jobs[1], template_job, result="testfailed", state="completed")

    response = client.get(
        reverse("performance-summary") + _missing_data_query_params(test_perf_signature)
    )
    assert response.status_code == 200

    missing = response.json()[0]["missing_data"]
    by_push = {m["push_id"]: m for m in missing}

    assert 5 in by_push, "Push with success-but-no-datum job should appear in missing_data"
    assert by_push[5]["status"] == "not_run"
    assert by_push[5]["job_id"] is None

    assert 6 in by_push, "Push with success+testfailed jobs should appear in missing_data"
    assert by_push[6]["status"] == "failed"
    assert by_push[6]["job_id"] is not None


def test_perf_summary_missing_data_handles_retried_jobs(
    client, test_repository, test_perf_signature, test_perf_data
):
    """
    A push where the matching job was auto-retried then failed should still appear
    as 'failed'. A push where ALL matching jobs are 'retry' with no final result
    should be skipped.
    """
    _setup_missing_data_test_pushes(datetime.datetime(2024, 6, 1))
    _sync_datum_timestamps(test_perf_signature)
    template_job = _align_datum_jobs_to_signature(test_perf_signature)

    # Push 5: first attempt auto-retried, retry also failed → 'failed'
    push5_jobs = list(Job.objects.filter(push_id=5)[:2])
    _configure_job(push5_jobs[0], template_job, result="retry")
    _configure_job(push5_jobs[1], template_job, result="busted")

    # Push 6: all attempts still 'retry' (no final result) → skipped
    for job in Job.objects.filter(push_id=6)[:2]:
        _configure_job(job, template_job, result="retry")

    response = client.get(
        reverse("performance-summary") + _missing_data_query_params(test_perf_signature)
    )
    assert response.status_code == 200

    missing = response.json()[0]["missing_data"]
    push_ids = {m["push_id"] for m in missing}
    by_push = {m["push_id"]: m for m in missing}

    assert 5 in push_ids, "Push with retry+busted jobs should appear in missing_data"
    assert by_push[5]["status"] == "failed"
    assert by_push[5]["job_id"] is not None

    assert 6 not in push_ids, "Push with only retry jobs should not appear in missing_data"


def test_perf_summary_missing_data_inconclusive_results(
    client, test_repository, test_perf_signature, test_perf_data
):
    """
    A push with inconclusive results (superseded, usercancel) mixed with a
    definitive failure should still be classified as 'failed'. A push where all
    matching jobs are inconclusive should be skipped entirely.
    """
    _setup_missing_data_test_pushes(datetime.datetime(2024, 8, 1))
    _sync_datum_timestamps(test_perf_signature)
    template_job = _align_datum_jobs_to_signature(test_perf_signature)

    # Push 5: superseded + testfailed → 'failed'
    push5_jobs = list(Job.objects.filter(push_id=5)[:2])
    _configure_job(push5_jobs[0], template_job, result="superseded")
    _configure_job(push5_jobs[1], template_job, result="testfailed")

    # Push 6: only superseded (no definitive result) → skipped
    for job in Job.objects.filter(push_id=6)[:2]:
        _configure_job(job, template_job, result="superseded")

    response = client.get(
        reverse("performance-summary") + _missing_data_query_params(test_perf_signature)
    )
    assert response.status_code == 200

    missing = response.json()[0]["missing_data"]
    push_ids = {m["push_id"] for m in missing}
    by_push = {m["push_id"]: m for m in missing}

    assert 5 in push_ids, "Push with superseded+testfailed jobs should appear in missing_data"
    assert by_push[5]["status"] == "failed"
    assert by_push[5]["job_id"] is not None

    assert 6 not in push_ids, "Push with only superseded jobs should not appear in missing_data"


def test_perf_summary_missing_data_running_retrigger_is_in_progress(
    client, test_repository, test_perf_signature, test_perf_data
):
    """
    A push with a failed job and a still-running retrigger should be reported as
    'in_progress' (no backfill needed), not 'failed'.
    """
    _setup_missing_data_test_pushes(datetime.datetime(2024, 3, 1))
    _sync_datum_timestamps(test_perf_signature)
    template_job = _align_datum_jobs_to_signature(test_perf_signature)

    push5_jobs = list(Job.objects.filter(push_id=5)[:2])
    _configure_job(push5_jobs[0], template_job, result="testfailed", state="completed")
    _configure_job(push5_jobs[1], template_job, result="unknown", state="running")

    response = client.get(
        reverse("performance-summary") + _missing_data_query_params(test_perf_signature)
    )
    assert response.status_code == 200

    by_push = {m["push_id"]: m for m in response.json()[0]["missing_data"]}
    assert by_push[5]["status"] == "in_progress"
    assert by_push[5]["job_id"] is None


def test_perf_summary_missing_data_unscheduled_job_is_in_progress(
    client, test_repository, test_perf_signature, test_perf_data
):
    """
    A backfilled test waits as 'unscheduled' until its build finishes. That push
    should be reported as 'in_progress', not 'not_run'.
    """
    _setup_missing_data_test_pushes(datetime.datetime(2024, 5, 1))
    _sync_datum_timestamps(test_perf_signature)
    template_job = _align_datum_jobs_to_signature(test_perf_signature)

    push5_job = Job.objects.filter(push_id=5).first()
    push5_job.submit_time = datetime.datetime.now()
    _configure_job(push5_job, template_job, result="unknown", state="unscheduled")

    response = client.get(
        reverse("performance-summary") + _missing_data_query_params(test_perf_signature)
    )
    assert response.status_code == 200

    by_push = {m["push_id"]: m for m in response.json()[0]["missing_data"]}
    assert by_push[5]["status"] == "in_progress"
    assert by_push[5]["job_id"] is None


def test_no_retriggers_perf_summary(
    client, push_stored, test_perf_signature, test_perf_signature_2, test_perf_data
):
    push = Push.objects.get(id=1)
    query_params = f"?repository={test_perf_signature.repository.name}&framework={test_perf_signature.framework_id}&no_subtests=true&revision={push.revision}&all_data=true&signature={test_perf_signature.id}"

    PerformanceDatum.objects.create(
        repository=test_perf_signature.repository,
        push=push,
        signature=test_perf_signature,
        value=0.0,
        push_timestamp=push.time,
    )

    PerformanceDatum.objects.create(
        repository=test_perf_signature_2.repository,
        push=push,
        signature=test_perf_signature_2,
        value=0.0,
        push_timestamp=push.time,
    )

    response = client.get(reverse("performance-summary") + query_params)
    content = response.json()
    assert response.status_code == 200
    assert len(content[0]["data"]) == 2

    response = client.get(reverse("performance-summary") + query_params + "&no_retriggers=true")
    content = response.json()
    assert response.status_code == 200
    assert len(content[0]["data"]) == 1


def test_filter_out_retriggers():
    input_data = [
        {
            "signature_id": 2247031,
            "framework_id": 1,
            "signature_hash": "d8a5c7f306f2f4e5f726adebeb075d560fd7a4af",
            "platform": "windows7-32-shippable",
            "test": "",
            "suite": "about_newtab_with_snippets",
            "lower_is_better": True,
            "has_subtests": True,
            "tags": "",
            "values": [],
            "name": "about_newtab_with_snippets opt e10s stylo",
            "parent_signature": None,
            "job_ids": [],
            "repository_name": "autoland",
            "repository_id": 77,
            "data": [
                {
                    "job_id": None,
                    "id": 1023332776,
                    "value": 90.49863386958299,
                    "push_timestamp": "2020-01-19T00:27:51",
                    "push_id": 629514,
                    "revision": "e9a3c8df0fc53e02d6fdd72f0a30e2fa88583077",
                },
                {
                    "job_id": None,
                    "id": 1023470518,
                    "value": 91.74966307216434,
                    "push_timestamp": "2020-01-19T16:00:58",
                    "push_id": 629559,
                    "revision": "045f16984963e58acb06bd7abf3af4f251feb898",
                },
                {
                    "job_id": None,
                    "id": 1023510351,
                    "value": 91.99462350050132,
                    "push_timestamp": "2020-01-19T18:23:40",
                    "push_id": 629559,
                    "revision": "1c9b97bed37830e39642bfa7e73dbc2ea860662a",
                },
                {
                    "job_id": None,
                    "id": 1023598611,
                    "value": 93.74967018412258,
                    "push_timestamp": "2020-01-19T22:19:05",
                    "push_id": 629559,
                    "revision": "bf297c03f0b7605ea3ea64320a3a4ce2b29f591f",
                },
                {
                    "job_id": None,
                    "id": 1023634055,
                    "value": 99.99504938362082,
                    "push_timestamp": "2020-01-20T01:42:32",
                    "push_id": 629630,
                    "revision": "f42dd5b1ffd6651e3ad2a2f218eb48c8a3a6825e",
                },
                {
                    "job_id": None,
                    "id": 1023692975,
                    "value": 89.99999999999997,
                    "push_timestamp": "2020-01-20T06:39:01",
                    "push_id": 629630,
                    "revision": "206cec28723abd20274126812c861e16f9f683d5",
                },
            ],
        }
    ]

    filtered_data = PerformanceSummary._filter_out_retriggers(copy.deepcopy(input_data))
    for perf_summary in filtered_data:
        push_id_count = defaultdict(int)
        for idx, datum in enumerate(perf_summary["data"]):
            push_id_count[datum["push_id"]] += 1
        for push_id in push_id_count:
            assert push_id_count[push_id] == 1

    assert len(filtered_data[0]["data"]) == 3

    no_retriggers_data = [
        {
            "signature_id": 2247031,
            "framework_id": 1,
            "signature_hash": "d8a5c7f306f2f4e5f726adebeb075d560fd7a4af",
            "platform": "windows7-32-shippable",
            "test": "",
            "suite": "about_newtab_with_snippets",
            "lower_is_better": True,
            "has_subtests": True,
            "tags": "",
            "values": [],
            "name": "about_newtab_with_snippets opt e10s stylo",
            "parent_signature": None,
            "job_ids": [],
            "repository_name": "autoland",
            "repository_id": 77,
            "data": [
                {
                    "job_id": None,
                    "id": 1023332776,
                    "value": 90.49863386958299,
                    "push_timestamp": "2020-01-19T00:27:51",
                    "push_id": 629514,
                    "revision": "e9a3c8df0fc53e02d6fdd72f0a30e2fa88583077",
                },
                {
                    "job_id": None,
                    "id": 1023692975,
                    "value": 89.99999999999997,
                    "push_timestamp": "2020-01-20T06:39:01",
                    "push_id": 629630,
                    "revision": "206cec28723abd20274126812c861e16f9f683d5",
                },
            ],
        }
    ]

    filtered_data = PerformanceSummary._filter_out_retriggers(copy.deepcopy(no_retriggers_data))
    assert filtered_data == no_retriggers_data


def test_alert_summary_tasks_get(client, test_perf_alert_summary, test_perf_data):
    create_perf_alert(
        summary=test_perf_alert_summary,
        series_signature=test_perf_data.first().signature,
        related_summary=test_perf_alert_summary,
        status=PerformanceAlert.REASSIGNED,
    )
    resp = client.get(
        reverse("performance-alertsummary-tasks") + f"?id={test_perf_alert_summary.id}"
    )
    assert resp.status_code == 200
    assert resp.json() == {
        "id": test_perf_alert_summary.id,
        "tasks": [
            "test-linux1804-64-qr/debug-mochitest-browser-chrome-spi-nw-10",
            "test-linux1804-64-qr/debug-mochitest-browser-chrome-spi-nw-11",
            "test-linux1804-64-qr/debug-mochitest-devtools-chrome-9",
            "test-linux1804-64-qr/debug-xpcshell-3",
        ],
    }


def test_alert_summary_tasks_get_failure(client, test_perf_alert_summary):
    # verify that we fail if PerformanceAlertSummary does not exist
    not_exist_summary_id = test_perf_alert_summary.id
    test_perf_alert_summary.delete()
    resp = client.get(reverse("performance-alertsummary-tasks") + f"?id={not_exist_summary_id}")
    assert resp.status_code == 400
    assert resp.json() == {"message": ["PerformanceAlertSummary does not exist."]}

    # verify that we fail if id does not exist as a query parameter
    resp = client.get(reverse("performance-alertsummary-tasks"))
    assert resp.status_code == 400
    assert resp.json() == {"id": ["This field is required."]}


def test_perf_summary_missing_data_stale_unscheduled_job_is_ignored(
    client, test_repository, test_perf_signature, test_perf_data
):
    """
    An 'unscheduled' job that never started within 72 hours never will: it must
    not hide a failed job on the same push.
    """
    _setup_missing_data_test_pushes(datetime.datetime(2024, 6, 1))
    _sync_datum_timestamps(test_perf_signature)
    template_job = _align_datum_jobs_to_signature(test_perf_signature)

    failed, stale = list(Job.objects.filter(push_id=5)[:2])
    _configure_job(failed, template_job, result="testfailed", state="completed")
    stale.submit_time = datetime.datetime.now() - datetime.timedelta(hours=73)
    _configure_job(stale, template_job, result="unknown", state="unscheduled")

    response = client.get(
        reverse("performance-summary") + _missing_data_query_params(test_perf_signature)
    )
    assert response.status_code == 200

    by_push = {m["push_id"]: m for m in response.json()[0]["missing_data"]}
    assert by_push[5]["status"] == "failed"
    assert by_push[5]["job_id"] == failed.id


BACKFILL = {
    "action_task_id": "ActionTaskAAAAAAAAAAAA",
    "status": "active",
    "platform": "linux64",
    "option_collection_hash": "opt",
    "job_type_name": "test-a",
}


def test_perf_backfills_returns_the_repository_status(client, test_repository, monkeypatch):
    seen = []

    def fake_status(repository):
        seen.append(repository.name)
        return [BACKFILL]

    monkeypatch.setattr(backfill_status, "get_backfill_status", fake_status)
    response = client.get(reverse("performance-backfills") + f"?repository={test_repository.name}")
    assert response.status_code == 200
    assert response.json() == [BACKFILL]
    assert seen == [test_repository.name]


def test_perf_backfills_matches_signatures(client, test_repository, monkeypatch):
    monkeypatch.setattr(backfill_status, "get_backfill_status", lambda repository: [BACKFILL])
    calls = []

    def fake_match(backfills, repository, signature_ids):
        calls.append(signature_ids)
        return [{**backfill, "signature_ids": signature_ids} for backfill in backfills]

    monkeypatch.setattr(backfill_status, "match_signatures", fake_match)
    url = reverse("performance-backfills") + f"?repository={test_repository.name}"
    response = client.get(url + "&signature=1&signature=2")
    assert response.status_code == 200
    assert response.json()[0]["signature_ids"] == [1, 2]
    assert calls == [[1, 2]]


def test_perf_backfills_validates_the_query(client, test_repository, monkeypatch):
    monkeypatch.setattr(backfill_status, "get_backfill_status", lambda repository: [])
    url = reverse("performance-backfills")
    assert client.get(url).status_code == 400
    assert client.get(url + "?repository=nope").status_code == 404
    assert client.get(url + f"?repository={test_repository.name}&signature=x").status_code == 400
    too_many = "".join(f"&signature={i}" for i in range(51))
    assert client.get(url + f"?repository={test_repository.name}{too_many}").status_code == 400
