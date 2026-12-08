import copy
import datetime
import json
import operator
import time
from unittest import mock

import pytest
from django.core.management import call_command
from django.db import IntegrityError

from tests.etl.test_perf_data_adapters import _verify_signature
from tests.test_utils import create_generic_job
from treeherder.etl.perf import store_performance_artifact
from treeherder.model.models import Push
from treeherder.perf.models import (
    MultiCommitDatum,
    PerformanceDatum,
    PerformanceDatumReplicate,
    PerformanceFramework,
    PerformanceSignature,
)

FRAMEWORK_NAME = "browsertime"
MEASUREMENT_UNIT = "ms"
UPDATED_MEASUREMENT_UNIT = "seconds"
DATA_PER_ARTIFACT = 8  # related to sample_perf_artifact fixture


@pytest.fixture
def sample_perf_artifact() -> dict:
    return {
        "job_guid": "fake_job_guid",
        "name": "test",
        "type": "test",
        "blob": {
            "framework": {"name": FRAMEWORK_NAME},
            "suites": [
                {
                    "name": "youtube-watch",
                    "extraOptions": ["shell", "e10s"],
                    "lowerIsBetter": True,
                    "value": 10.0,
                    "unit": MEASUREMENT_UNIT,
                    "subtests": [
                        {
                            "name": "fcp",
                            "value": 20.0,
                            "unit": MEASUREMENT_UNIT,
                            "lowerIsBetter": True,
                        },
                        {
                            "name": "loadtime",
                            "value": 30.0,
                            "unit": MEASUREMENT_UNIT,
                            "lowerIsBetter": False,
                        },
                        {
                            "name": "fnbpaint",
                            "value": 40.0,
                            "unit": MEASUREMENT_UNIT,
                        },
                    ],
                },
                {
                    "name": "youtube-watch 2",
                    "lowerIsBetter": False,
                    "value": 10.0,
                    "unit": MEASUREMENT_UNIT,
                    "subtests": [
                        {
                            "name": "fcp",
                            "value": 20.0,
                            "unit": MEASUREMENT_UNIT,
                        }
                    ],
                },
                {
                    "name": "youtube-watch 3",
                    "value": 10.0,
                    "unit": MEASUREMENT_UNIT,
                    "subtests": [{"name": "fcp", "value": 20.0, "unit": MEASUREMENT_UNIT}],
                },
            ],
            "logurl": "https://sample.com/perfherder-data.json",
        },
    }


@pytest.fixture
def sibling_perf_artifacts(sample_perf_artifact: dict) -> list[dict]:
    """intended to belong to the same job"""
    artifacts = [copy.deepcopy(sample_perf_artifact) for _ in range(3)]

    for idx, artifact in enumerate(artifacts):
        mocked_push_timestamp = (
            datetime.datetime.utcnow() + datetime.timedelta(hours=idx)
        ).timestamp()
        artifact["blob"]["pushTimestamp"] = int(mocked_push_timestamp)

        # having distinct values for suites & subtests
        # will make it easier to write tests
        for suite in artifact["blob"]["suites"]:
            suite["value"] = suite["value"] + idx
            for subtest in suite["subtests"]:
                subtest["value"] = subtest["value"] + idx

    return artifacts


@pytest.fixture
def sample_perf_artifact_with_new_unit():
    return {
        "job_guid": "new_fake_job_guid",
        "name": "test",
        "type": "test",
        "blob": {
            "framework": {"name": FRAMEWORK_NAME},
            "suites": [
                {
                    "name": "youtube-watch",
                    "extraOptions": ["shell", "e10s"],
                    "lowerIsBetter": True,
                    "value": 10.0,
                    "unit": UPDATED_MEASUREMENT_UNIT,
                    "subtests": [
                        {
                            "name": "fcp",
                            "value": 20.0,
                            "unit": UPDATED_MEASUREMENT_UNIT,
                            "lowerIsBetter": True,
                        },
                        {
                            "name": "loadtime",
                            "value": 30.0,
                            "unit": MEASUREMENT_UNIT,
                            "lowerIsBetter": False,
                        },
                        {
                            "name": "fnbpaint",
                            "value": 40.0,
                            "unit": MEASUREMENT_UNIT,
                        },
                    ],
                }
            ],
            "logurl": "https://sample.com/perfherder-data.json",
        },
    }


@pytest.fixture
def later_perf_push(test_repository):
    later_timestamp = datetime.datetime.fromtimestamp(int(time.time()) + 5)
    return Push.objects.create(
        repository=test_repository,
        revision="1234abcd12",
        author="foo@bar.com",
        time=later_timestamp,
    )


def _verify_datum(suitename, testname, value, push_timestamp):
    datum = PerformanceDatum.objects.get(
        signature=PerformanceSignature.objects.get(suite=suitename, test=testname)
    )
    assert datum.value == value
    assert datum.push_timestamp == push_timestamp


def _prepare_test_data(datum):
    PerformanceFramework.objects.get_or_create(name=FRAMEWORK_NAME, enabled=True)
    # the perf data adapter expects unserialized performance data
    submit_datum = copy.copy(datum)
    blob_data = {"performance_data": submit_datum["blob"]}
    blob_data["logurl"] = submit_datum["blob"]["logurl"]
    submit_datum["blob"] = json.dumps(blob_data)
    perf_datum = datum["blob"]
    return perf_datum, submit_datum


def _assert_hash_remains_unchanged():
    summary_signature = PerformanceSignature.objects.get(suite="youtube-watch", test="")
    # Ensure we don't inadvertently change the way we generate signature hashes.
    assert summary_signature.signature_hash == "78aaeaf7d3a0170f8a1fb0c4dc34ca276da47e1c"
    subtest_signatures = PerformanceSignature.objects.filter(
        parent_signature=summary_signature
    ).values_list("signature_hash", flat=True)
    assert len(subtest_signatures) == 3


# Default (the tried & old) ingestion workflow
def test_default_ingest_workflow(
    test_repository,
    perf_push,
    later_perf_push,
    perf_job,
    generic_reference_data,
    sample_perf_artifact,
):
    """
    Assumes the job has a single PERFHERDER_DATA record in the log
    """
    perf_datum, submit_datum = _prepare_test_data(sample_perf_artifact)

    store_performance_artifact(perf_job, submit_datum)

    assert DATA_PER_ARTIFACT == PerformanceSignature.objects.all().count()
    assert 1 == PerformanceFramework.objects.all().count()
    framework = PerformanceFramework.objects.first()
    assert FRAMEWORK_NAME == framework.name
    for suite in perf_datum["suites"]:
        # verify summary, then subtests
        _verify_signature(
            test_repository.name,
            perf_datum["framework"]["name"],
            suite["name"],
            "",
            "my_option_hash",
            "my_platform",
            suite.get("lowerIsBetter", True),
            suite.get("extraOptions"),
            suite.get("unit"),
            perf_push.time,
        )
        _verify_datum(suite["name"], "", suite["value"], perf_push.time)
        for subtest in suite["subtests"]:
            _verify_signature(
                test_repository.name,
                perf_datum["framework"]["name"],
                suite["name"],
                subtest["name"],
                "my_option_hash",
                "my_platform",
                subtest.get("lowerIsBetter", True),
                suite.get("extraOptions"),
                suite.get("unit"),
                perf_push.time,
            )
            _verify_datum(suite["name"], subtest["name"], subtest["value"], perf_push.time)


@mock.patch("treeherder.etl.perf.generate_alerts")
def test_monitored_perf_data(
    mocked_generate_alerts,
    test_repository,
    perf_push,
    later_perf_push,
    perf_job_nonsheriffed,
    generic_reference_data,
    sample_perf_artifact,
):
    for suite in sample_perf_artifact["blob"]["suites"]:
        suite["monitor"] = True
    perf_datum, submit_datum = _prepare_test_data(sample_perf_artifact)

    store_performance_artifact(perf_job_nonsheriffed, submit_datum)

    assert DATA_PER_ARTIFACT == PerformanceSignature.objects.all().count()
    assert 1 == PerformanceFramework.objects.all().count()

    # Ensure that alert generation gets triggered on a tier-3 test with
    # monitor set to True
    mocked_generate_alerts.apply_async.assert_called()


@mock.patch("treeherder.etl.perf.generate_alerts")
def test_unmonitored_perf_data(
    mocked_generate_alerts,
    test_repository,
    perf_push,
    later_perf_push,
    perf_job_nonsheriffed,
    generic_reference_data,
    sample_perf_artifact,
):
    perf_datum, submit_datum = _prepare_test_data(sample_perf_artifact)

    store_performance_artifact(perf_job_nonsheriffed, submit_datum)

    assert DATA_PER_ARTIFACT == PerformanceSignature.objects.all().count()
    assert 1 == PerformanceFramework.objects.all().count()

    # Ensure that alert generation does not get triggered when monitor is False
    # on a tier-3 job
    mocked_generate_alerts.apply_async.assert_not_called()


def test_hash_remains_unchanged_for_default_ingestion_workflow(
    test_repository, perf_job, sample_perf_artifact
):
    _, submit_datum = _prepare_test_data(sample_perf_artifact)
    store_performance_artifact(perf_job, submit_datum)

    _assert_hash_remains_unchanged()


def test_timestamp_can_be_updated_for_default_ingestion_workflow(
    test_repository, perf_job, later_perf_push, generic_reference_data, sample_perf_artifact
):
    _, submit_datum = _prepare_test_data(sample_perf_artifact)
    store_performance_artifact(perf_job, submit_datum)

    # send another datum, a little later, verify that signature is changed accordingly
    later_job = create_generic_job(
        "lateguid", test_repository, later_perf_push.id, generic_reference_data
    )
    store_performance_artifact(later_job, submit_datum)

    signature = PerformanceSignature.objects.get(suite="youtube-watch", test="fcp")
    assert signature.last_updated == later_perf_push.time


def test_measurement_unit_can_be_updated(
    test_repository,
    later_perf_push,
    perf_job,
    generic_reference_data,
    sample_perf_artifact,
    sample_perf_artifact_with_new_unit,
):
    _, submit_datum = _prepare_test_data(sample_perf_artifact)
    store_performance_artifact(perf_job, submit_datum)

    _, updated_submit_datum = _prepare_test_data(sample_perf_artifact_with_new_unit)
    later_job = create_generic_job(
        "lateguid", test_repository, later_perf_push.id, generic_reference_data
    )
    store_performance_artifact(later_job, updated_submit_datum)

    summary_signature = PerformanceSignature.objects.get(suite="youtube-watch", test="")
    updated_subtest_signature = PerformanceSignature.objects.get(suite="youtube-watch", test="fcp")
    assert summary_signature.measurement_unit == UPDATED_MEASUREMENT_UNIT
    assert updated_subtest_signature.measurement_unit == UPDATED_MEASUREMENT_UNIT

    # no side effects when parent/sibling signatures
    # change measurement units
    not_changed_subtest_signature = PerformanceSignature.objects.get(
        suite="youtube-watch", test="loadtime"
    )
    assert not_changed_subtest_signature.measurement_unit == MEASUREMENT_UNIT


def test_changing_extra_options_decouples_perf_signatures(
    test_repository, later_perf_push, perf_job, generic_reference_data, sample_perf_artifact
):
    updated_perf_artifact = copy.deepcopy(sample_perf_artifact)
    updated_perf_artifact["blob"]["suites"][0]["extraOptions"] = ["different-extra-options"]
    later_job = create_generic_job(
        "lateguid", test_repository, later_perf_push.id, generic_reference_data
    )
    _, submit_datum = _prepare_test_data(sample_perf_artifact)
    _, updated_submit_datum = _prepare_test_data(updated_perf_artifact)

    store_performance_artifact(perf_job, submit_datum)
    initial_signature_amount = PerformanceSignature.objects.all().count()
    store_performance_artifact(later_job, updated_submit_datum)

    # Perfherder treats perf data with new properties as entirely new data.
    # Thus, it creates new & separate signatures for them.
    assert initial_signature_amount < PerformanceSignature.objects.all().count()


# Multi perf data (for the same job) ingestion workflow
@pytest.mark.parametrize("perfherder_enable_multidata_ingestion", [True, False])
def test_multi_data_can_be_ingested_for_same_job_and_push(
    perfherder_enable_multidata_ingestion,
    test_repository,
    perf_job,
    sibling_perf_artifacts,
    settings,
):
    settings.PERFHERDER_ENABLE_MULTIDATA_INGESTION = perfherder_enable_multidata_ingestion

    try:
        for artifact in sibling_perf_artifacts:
            _, submit_datum = _prepare_test_data(artifact)
            store_performance_artifact(perf_job, submit_datum)
    except IntegrityError:
        pytest.fail()


@pytest.mark.parametrize(
    "perfherder_enable_multidata_ingestion, based_on_multidata_toggle",
    [(True, operator.truth), (False, operator.not_)],
)
def test_multi_data_ingest_workflow(
    perfherder_enable_multidata_ingestion,
    based_on_multidata_toggle,
    test_repository,
    perf_push,
    later_perf_push,
    perf_job,
    generic_reference_data,
    sibling_perf_artifacts,
    settings,
):
    """
    Assumes the job has multiple PERFHERDER_DATA record in the same log
    """
    settings.PERFHERDER_ENABLE_MULTIDATA_INGESTION = perfherder_enable_multidata_ingestion

    def performance_datum_exists(**with_these_properties) -> bool:
        return based_on_multidata_toggle(
            PerformanceDatum.objects.filter(**with_these_properties).exists()
        )

    # ingest all perf_data
    for perf_artifact in sibling_perf_artifacts:
        _, submit_datum = _prepare_test_data(perf_artifact)
        store_performance_artifact(perf_job, submit_datum)

    # check if all of them were ingested (or not)
    assert based_on_multidata_toggle(
        PerformanceDatum.objects.all().count() == len(sibling_perf_artifacts) * DATA_PER_ARTIFACT
    )  # data per artifact
    # and all were registered (or not)
    assert based_on_multidata_toggle(
        PerformanceDatum.objects.all().count() == MultiCommitDatum.objects.all().count()
    )

    assert DATA_PER_ARTIFACT == PerformanceSignature.objects.all().count()
    assert 1 == PerformanceFramework.objects.all().count()
    framework = PerformanceFramework.objects.first()
    assert FRAMEWORK_NAME == framework.name

    # and their essential properties were correctly stored (or not)
    for artifact in sibling_perf_artifacts:
        artifact_blob = artifact["blob"]
        push_timestamp = datetime.datetime.fromtimestamp(artifact_blob["pushTimestamp"])
        common_properties = dict(  # to both suites & subtests
            repository=perf_job.repository,
            job=perf_job,
            push=perf_job.push,
            push_timestamp=push_timestamp,
        )
        # check suites
        for suite in artifact_blob["suites"]:
            assert performance_datum_exists(
                **common_properties,
                value=suite["value"],
            )

            # and subtests
            for subtest in suite["subtests"]:
                assert performance_datum_exists(
                    **common_properties,
                    value=subtest["value"],
                )


@pytest.mark.parametrize("perfherder_enable_multidata_ingestion", [True, False])
def test_hash_remains_unchanged_for_multi_data_ingestion_workflow(
    perfherder_enable_multidata_ingestion,
    test_repository,
    perf_job,
    sibling_perf_artifacts,
    settings,
):
    settings.PERFHERDER_ENABLE_MULTIDATA_INGESTION = perfherder_enable_multidata_ingestion

    for artifact in sibling_perf_artifacts:
        _, submit_datum = _prepare_test_data(artifact)
        store_performance_artifact(perf_job, submit_datum)

    _assert_hash_remains_unchanged()


@pytest.mark.parametrize(
    "perfherder_enable_multidata_ingestion, operator_", [(True, operator.eq), (False, operator.ne)]
)
def test_timestamp_can_be_updated_for_multi_data_ingestion_workflow(
    perfherder_enable_multidata_ingestion,
    operator_,
    test_repository,
    perf_job,
    later_perf_push,
    generic_reference_data,
    sibling_perf_artifacts,
    settings,
):
    settings.PERFHERDER_ENABLE_MULTIDATA_INGESTION = perfherder_enable_multidata_ingestion

    for artifact in sibling_perf_artifacts:
        _, submit_datum = _prepare_test_data(artifact)
        store_performance_artifact(perf_job, submit_datum)

    signature = PerformanceSignature.objects.get(suite="youtube-watch", test="fcp")
    last_artifact = sibling_perf_artifacts[-1]
    last_push_timestamp = datetime.datetime.fromtimestamp(last_artifact["blob"]["pushTimestamp"])

    assert operator_(signature.last_updated, last_push_timestamp)


def test_multi_commit_data_is_removed_by_dedicated_management_script(
    test_repository,
    perf_push,
    later_perf_push,
    perf_job,
    generic_reference_data,
    sibling_perf_artifacts,
    settings,
):
    settings.PERFHERDER_ENABLE_MULTIDATA_INGESTION = True
    sibling_perf_artifacts[0]["blob"].pop(
        "pushTimestamp"
    )  # assume 1st PERFORMANCE_DATA is ingested in the old way

    # ingest all perf_data
    for perf_artifact in sibling_perf_artifacts:
        _, submit_datum = _prepare_test_data(perf_artifact)
        store_performance_artifact(perf_job, submit_datum)

    # check if all of them were ingested (or not)
    assert PerformanceDatum.objects.all().count() == len(sibling_perf_artifacts) * DATA_PER_ARTIFACT
    # and all were registered (or not)
    assert (
        MultiCommitDatum.objects.all().count()
        == (len(sibling_perf_artifacts) - 1) * DATA_PER_ARTIFACT
    )

    call_command("remove_multi_commit_data")
    assert MultiCommitDatum.objects.all().count() == 0
    assert (
        PerformanceDatum.objects.all().count() == DATA_PER_ARTIFACT
    )  # data ingested in the old way remains intact


@pytest.mark.parametrize("ordered_trials", [None, False])
def test_suite_replicates_are_ingested(
    test_repository, perf_job, sample_perf_artifact, ordered_trials
):
    suite_replicates = [1.0, 2.0, 3.0]
    suite = sample_perf_artifact["blob"]["suites"][0]
    suite["replicates"] = suite_replicates
    if ordered_trials is not None:
        suite["orderedTrials"] = ordered_trials
    _, submit_datum = _prepare_test_data(sample_perf_artifact)

    store_performance_artifact(perf_job, submit_datum)

    suite_datum = PerformanceDatum.objects.get(
        signature=PerformanceSignature.objects.get(suite="youtube-watch", test="")
    )
    stored_replicates = list(
        PerformanceDatumReplicate.objects.filter(performance_datum=suite_datum).values_list(
            "value", "run_number"
        )
    )
    assert stored_replicates == [(value, None) for value in suite_replicates]


def test_ordered_suite_replicates_are_ingested_with_run_numbers(
    test_repository, perf_job, sample_perf_artifact
):
    suite_replicates = [1.0, 2.0, 3.0]
    suite = sample_perf_artifact["blob"]["suites"][0]
    suite["replicates"] = suite_replicates
    suite["orderedTrials"] = True
    _, submit_datum = _prepare_test_data(sample_perf_artifact)

    store_performance_artifact(perf_job, submit_datum)

    suite_datum = PerformanceDatum.objects.get(
        signature=PerformanceSignature.objects.get(suite="youtube-watch", test="")
    )
    stored_replicates = list(
        PerformanceDatumReplicate.objects.filter(performance_datum=suite_datum).values_list(
            "value", "run_number"
        )
    )
    assert stored_replicates == list(zip(suite_replicates, range(1, len(suite_replicates) + 1)))


def test_ordered_subtest_replicates_are_ingested_with_run_numbers(
    test_repository, perf_job, sample_perf_artifact
):
    subtest_replicates = [1.0, 2.0, 3.0]
    subtest = sample_perf_artifact["blob"]["suites"][0]["subtests"][0]
    subtest["replicates"] = subtest_replicates
    subtest["orderedTrials"] = True
    _, submit_datum = _prepare_test_data(sample_perf_artifact)

    store_performance_artifact(perf_job, submit_datum)

    subtest_datum = PerformanceDatum.objects.get(
        signature=PerformanceSignature.objects.get(suite="youtube-watch", test="fcp")
    )
    stored_replicates = list(
        PerformanceDatumReplicate.objects.filter(performance_datum=subtest_datum).values_list(
            "value", "run_number"
        )
    )
    assert stored_replicates == list(zip(subtest_replicates, range(1, len(subtest_replicates) + 1)))


def test_reingesting_an_artifact_does_not_duplicate_replicates(
    test_repository, perf_job, sample_perf_artifact
):
    # Tasks can upload the same perfherder file more than once (e.g. under both
    # public/build/ and public/test/), and each copy is ingested.
    suite = sample_perf_artifact["blob"]["suites"][0]
    suite["replicates"] = [1.0, 2.0, 3.0]
    suite["subtests"][0]["replicates"] = [4.0, 5.0]
    _, submit_datum = _prepare_test_data(sample_perf_artifact)

    store_performance_artifact(perf_job, submit_datum)
    datum_count = PerformanceDatum.objects.count()
    store_performance_artifact(perf_job, submit_datum)

    assert PerformanceDatum.objects.count() == datum_count
    assert sorted(PerformanceDatumReplicate.objects.values_list("value", flat=True)) == [
        1.0,
        2.0,
        3.0,
        4.0,
        5.0,
    ]


def test_detection_techniques_are_ingested(test_repository, perf_job, sample_perf_artifact):
    suite_techniques = [
        "ttest",
        {"technique": "mwu", "preset": "sensitive", "args": {"pvalue_threshold": 0.01}},
    ]
    subtest_techniques = [{"name": "mwu-custom", "technique": "mwu"}]
    suite = sample_perf_artifact["blob"]["suites"][0]
    suite["detectionTechniques"] = suite_techniques
    suite["subtests"][0]["detectionTechniques"] = subtest_techniques
    _, submit_datum = _prepare_test_data(sample_perf_artifact)

    store_performance_artifact(perf_job, submit_datum)

    suite_signature = PerformanceSignature.objects.get(suite="youtube-watch", test="")
    assert suite_signature.detection_techniques == suite_techniques
    subtest_signature = PerformanceSignature.objects.get(suite="youtube-watch", test="fcp")
    assert subtest_signature.detection_techniques == subtest_techniques
    # subtests without their own detection techniques use the suite's
    other_subtest_signature = PerformanceSignature.objects.get(
        suite="youtube-watch", test="loadtime"
    )
    assert other_subtest_signature.detection_techniques == suite_techniques


def test_detection_techniques_can_be_updated(test_repository, perf_job, sample_perf_artifact):
    suite = sample_perf_artifact["blob"]["suites"][0]
    suite["detectionTechniques"] = ["ttest"]
    _, submit_datum = _prepare_test_data(sample_perf_artifact)
    store_performance_artifact(perf_job, submit_datum)

    signature = PerformanceSignature.objects.get(suite="youtube-watch", test="")
    original_hash = signature.signature_hash
    assert signature.detection_techniques == ["ttest"]

    suite["detectionTechniques"] = ["mwu"]
    _, submit_datum = _prepare_test_data(sample_perf_artifact)
    store_performance_artifact(perf_job, submit_datum)

    signature.refresh_from_db()
    # changing the detection techniques doesn't decouple the signature
    assert signature.signature_hash == original_hash
    assert signature.detection_techniques == ["mwu"]


def test_older_push_does_not_update_signature(
    test_repository, later_perf_push, perf_job, generic_reference_data, sample_perf_artifact
):
    later_job = create_generic_job(
        "lateguid", test_repository, later_perf_push.id, generic_reference_data
    )
    _, submit_datum = _prepare_test_data(sample_perf_artifact)
    store_performance_artifact(later_job, submit_datum)

    # a job from an older push (e.g. a backfill) with different settings
    suite = sample_perf_artifact["blob"]["suites"][0]
    suite["detectionTechniques"] = ["mwu"]
    suite["alertThreshold"] = 5.0
    _, older_submit_datum = _prepare_test_data(sample_perf_artifact)
    store_performance_artifact(perf_job, older_submit_datum)

    for test in ("", "fcp"):
        signature = PerformanceSignature.objects.get(suite="youtube-watch", test=test)
        assert signature.detection_techniques is None
        assert signature.alert_threshold is None
        assert signature.last_updated == later_perf_push.time
        # the data from the older push is still ingested
        assert PerformanceDatum.objects.filter(signature=signature).count() == 2


def test_subtests_without_suite_detection_techniques(
    test_repository, perf_job, sample_perf_artifact
):
    _, submit_datum = _prepare_test_data(sample_perf_artifact)

    store_performance_artifact(perf_job, submit_datum)

    assert not PerformanceSignature.objects.filter(detection_techniques__isnull=False).exists()
