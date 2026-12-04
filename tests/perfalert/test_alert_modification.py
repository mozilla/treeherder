import datetime

import pytest
from django.core.exceptions import ValidationError

from tests.conftest import create_perf_alert
from treeherder.perf.models import (
    PerformanceAlert,
    PerformanceAlertSummary,
    PerformanceSignature,
)


def test_summary_modification(
    test_repository, test_perf_signature, test_perf_alert_summary, test_perf_alert
):
    (s, a) = (test_perf_alert_summary, test_perf_alert)

    assert s.bug_number is None
    assert s.status == PerformanceAlertSummary.NEW

    # acknowledging a regression alone doesn't resolve the summary or assign it
    a.status = PerformanceAlert.ACKNOWLEDGED
    a.save()
    s = PerformanceAlertSummary.objects.get(id=1)
    assert s.status == PerformanceAlertSummary.NEW
    assert s.resolution is None

    # reset alert to untriaged, likewise make sure summary status
    # gets updated
    a.status = PerformanceAlert.UNTRIAGED
    a.save()
    s = PerformanceAlertSummary.objects.get(id=1)
    assert s.status == PerformanceAlertSummary.NEW


def test_summary_status(
    test_repository,
    test_perf_signature,
    test_perf_alert_summary,
    test_perf_framework,
    test_perf_alert_summary_2,
):
    signature1 = test_perf_signature
    signature2 = PerformanceSignature.objects.create(
        repository=test_repository,
        signature_hash=(40 * "u"),
        framework=test_perf_signature.framework,
        platform=test_perf_signature.platform,
        option_collection=test_perf_signature.option_collection,
        suite="mysuite_2",
        test="mytest_2",
        has_subtests=False,
        last_updated=datetime.datetime.now(),
    )
    s = test_perf_alert_summary

    create_perf_alert(
        summary=s,
        series_signature=signature1,
        is_regression=False,
        # this is the test case
        # ignore downstream and reassigned to update the summary status
        related_summary=test_perf_alert_summary_2,
        status=PerformanceAlert.REASSIGNED,
    )

    create_perf_alert(
        summary=s,
        series_signature=signature2,
        is_regression=False,
        status=PerformanceAlert.ACKNOWLEDGED,
    )

    s = PerformanceAlertSummary.objects.get(id=1)
    assert s.status == PerformanceAlertSummary.RESOLVED
    assert s.resolution == "valid"


def test_reassigning_regression(
    test_repository,
    test_perf_signature,
    test_perf_alert_summary,
    test_perf_framework,
    test_perf_alert_summary_2,
):
    signature1 = test_perf_signature
    signature2 = PerformanceSignature.objects.create(
        repository=test_repository,
        signature_hash=(40 * "u"),
        framework=test_perf_signature.framework,
        platform=test_perf_signature.platform,
        option_collection=test_perf_signature.option_collection,
        suite="mysuite_2",
        test="mytest_2",
        has_subtests=False,
        last_updated=datetime.datetime.now(),
    )
    s = test_perf_alert_summary

    untriaged_improvement_alert = create_perf_alert(
        summary=s,
        series_signature=signature2,
        is_regression=False,
        status=PerformanceAlert.UNTRIAGED,
    )

    assert s.status == PerformanceAlertSummary.NEW

    # reassigning a regression that was in the first summary
    # to the second summary should leave the status as NEW
    reassigned_alert = create_perf_alert(
        summary=s,
        series_signature=signature1,
        related_summary=test_perf_alert_summary_2,
        is_regression=True,
        status=PerformanceAlert.REASSIGNED,
    )

    assert s.status == PerformanceAlertSummary.NEW

    # acknowledging only the untriaged improvement alert, mimicking the UI behaviour
    # the regression alert will keep it's status of REASSIGNED
    untriaged_improvement_alert.status = PerformanceAlert.ACKNOWLEDGED
    untriaged_improvement_alert.save()
    assert reassigned_alert.status == PerformanceAlert.REASSIGNED

    # A summary with only improvements should automatically be resolved as valid
    s = PerformanceAlertSummary.objects.get(id=1)
    assert s.status == PerformanceAlertSummary.RESOLVED
    assert s.resolution == "valid"


def test_improvement_summary_status_after_reassigning_regression(
    test_repository,
    test_perf_signature,
    test_perf_alert_summary,
    test_perf_framework,
    test_perf_alert_summary_2,
):
    signature1 = test_perf_signature
    signature2 = PerformanceSignature.objects.create(
        repository=test_repository,
        signature_hash=(40 * "u"),
        framework=test_perf_signature.framework,
        platform=test_perf_signature.platform,
        option_collection=test_perf_signature.option_collection,
        suite="mysuite_2",
        test="mytest_2",
        has_subtests=False,
        last_updated=datetime.datetime.now(),
    )

    alert = create_perf_alert(
        summary=test_perf_alert_summary,
        series_signature=signature1,
        is_regression=False,
        status=PerformanceAlert.ACKNOWLEDGED,
    )

    assert test_perf_alert_summary.status == PerformanceAlertSummary.RESOLVED
    assert test_perf_alert_summary.resolution == "valid"

    create_perf_alert(
        summary=test_perf_alert_summary_2,
        series_signature=signature2,
        is_regression=True,
        related_summary=test_perf_alert_summary,
        status=PerformanceAlert.REASSIGNED,
    )

    improvement_alert = PerformanceAlert.objects.get(id=alert.id)
    assert improvement_alert.status == PerformanceAlert.UNTRIAGED
    assert test_perf_alert_summary.status == PerformanceAlertSummary.NEW
    assert test_perf_alert_summary.resolution is None


def test_alert_modification(
    test_perf_signature, test_perf_alert_summary, push_stored, test_perf_alert
):
    p = test_perf_alert
    s2 = PerformanceAlertSummary.objects.create(
        id=2,
        repository=test_perf_alert_summary.repository,
        prev_push_id=3,
        push_id=4,
        created=datetime.datetime.now(),
        framework=test_perf_alert_summary.framework,
        manually_created=False,
    )

    assert p.related_summary is None
    assert p.status == PerformanceAlert.UNTRIAGED

    # set related summary, but no status, make sure an exception is thrown
    p.related_summary = s2
    with pytest.raises(ValidationError):
        p.save()

    # set related summary with downstream status, make sure that works
    p = PerformanceAlert.objects.get(id=1)
    p.status = PerformanceAlert.DOWNSTREAM
    p.related_summary = s2
    p.save()
    p = PerformanceAlert.objects.get(id=1)
    assert p.related_summary.id == 2
    assert p.status == PerformanceAlert.DOWNSTREAM

    # unset related summary, but don't set status, make sure we get
    # another exception
    with pytest.raises(ValidationError):
        p.related_summary = None
        p.save()
    p.status = PerformanceAlert.UNTRIAGED
    p.save()

    # then make sure it succeeds when set
    p = PerformanceAlert.objects.get(id=1)
    assert p.related_summary is None
    assert p.status == PerformanceAlert.UNTRIAGED


def test_summary_status_new_with_zero_alerts(test_perf_alert_summary):
    status = test_perf_alert_summary.autodetermine_status()
    assert status == PerformanceAlertSummary.NEW


def test_summary_status_invalid_with_only_invalid_alerts(
    test_perf_alert_summary, test_perf_signature
):
    create_perf_alert(
        summary=test_perf_alert_summary,
        series_signature=test_perf_signature,
        status=PerformanceAlert.INVALID,
        is_regression=True,
    )

    assert test_perf_alert_summary.status == PerformanceAlertSummary.RESOLVED
    assert test_perf_alert_summary.resolution == "invalid"


def test_summary_status_infra_with_only_infra_alerts(test_perf_alert_summary, test_perf_signature):
    create_perf_alert(
        summary=test_perf_alert_summary,
        series_signature=test_perf_signature,
        status=PerformanceAlert.INFRA,
        is_regression=True,
    )

    assert test_perf_alert_summary.status == PerformanceAlertSummary.RESOLVED
    assert test_perf_alert_summary.resolution == "infra"


def test_summary_status_invalid_with_mixed_invalid_and_infra_alerts(
    test_perf_alert_summary, test_perf_signature, test_repository
):
    # second signature to prevent unique constraint violation
    signature2 = PerformanceSignature.objects.create(
        repository=test_repository,
        signature_hash=(40 * "v"),
        framework=test_perf_signature.framework,
        platform=test_perf_signature.platform,
        option_collection=test_perf_signature.option_collection,
        suite="mysuite_2",
        test="mytest_2",
        has_subtests=False,
        last_updated=datetime.datetime.now(),
    )

    create_perf_alert(
        summary=test_perf_alert_summary,
        series_signature=test_perf_signature,
        status=PerformanceAlert.INFRA,
        is_regression=True,
    )
    create_perf_alert(
        summary=test_perf_alert_summary,
        series_signature=signature2,
        status=PerformanceAlert.INVALID,
        is_regression=True,
    )

    assert test_perf_alert_summary.status == PerformanceAlertSummary.RESOLVED
    assert test_perf_alert_summary.resolution == "invalid"


def test_summary_status_preserves_terminal_states_on_acknowledgement(
    test_perf_alert_summary, test_perf_signature
):
    test_perf_alert_summary.status = PerformanceAlertSummary.RESOLVED
    test_perf_alert_summary.resolution = "valid"
    test_perf_alert_summary.save()

    create_perf_alert(
        summary=test_perf_alert_summary,
        series_signature=test_perf_signature,
        status=PerformanceAlert.ACKNOWLEDGED,
        is_regression=True,
    )

    assert test_perf_alert_summary.status == PerformanceAlertSummary.RESOLVED
    assert test_perf_alert_summary.resolution == "valid"


def test_summary_status_reassigned_with_only_reassigned_alerts(
    test_perf_alert_summary, test_perf_alert_summary_2, test_perf_signature
):
    create_perf_alert(
        summary=test_perf_alert_summary,
        related_summary=test_perf_alert_summary_2,
        series_signature=test_perf_signature,
        status=PerformanceAlert.REASSIGNED,
        is_regression=True,
    )

    assert test_perf_alert_summary.status == PerformanceAlertSummary.RESOLVED
    assert test_perf_alert_summary.resolution == "reassigned"


def test_summary_status_downstream_with_only_downstream_alerts(
    test_perf_alert_summary, test_perf_alert_summary_2, test_perf_signature
):
    create_perf_alert(
        summary=test_perf_alert_summary,
        related_summary=test_perf_alert_summary_2,
        series_signature=test_perf_signature,
        status=PerformanceAlert.DOWNSTREAM,
        is_regression=True,
    )

    assert test_perf_alert_summary.status == PerformanceAlertSummary.RESOLVED
    assert test_perf_alert_summary.resolution == "downstream"


def test_summary_resolution_follows_alert_status_changes(
    test_perf_alert_summary, test_perf_signature
):
    alert = create_perf_alert(
        summary=test_perf_alert_summary,
        series_signature=test_perf_signature,
        status=PerformanceAlert.ACKNOWLEDGED,
        is_regression=False,
    )
    test_perf_alert_summary.refresh_from_db()
    assert test_perf_alert_summary.resolution == "valid"

    alert.status = PerformanceAlert.INVALID
    alert.save()
    test_perf_alert_summary.refresh_from_db()
    assert test_perf_alert_summary.resolution == "invalid"

    alert.status = PerformanceAlert.UNTRIAGED
    alert.save()
    test_perf_alert_summary.refresh_from_db()
    assert test_perf_alert_summary.resolution is None
    assert test_perf_alert_summary.status == PerformanceAlertSummary.NEW


def test_summary_status_assigned_with_assignee(test_perf_alert_summary, test_sheriff):
    test_perf_alert_summary.assignee = test_sheriff
    test_perf_alert_summary.update_status()

    assert test_perf_alert_summary.status == PerformanceAlertSummary.ASSIGNED
    assert test_perf_alert_summary.resolution is None


def test_summary_status_keeps_manual_assigned_without_assignee(test_perf_alert_summary):
    test_perf_alert_summary.status = PerformanceAlertSummary.ASSIGNED
    test_perf_alert_summary.update_status()

    assert test_perf_alert_summary.status == PerformanceAlertSummary.ASSIGNED


def test_resolved_summary_reopens_if_new_untriaged_alert(
    test_perf_alert_summary, test_perf_signature, test_sheriff
):
    test_perf_alert_summary.assignee = test_sheriff
    alert = create_perf_alert(
        summary=test_perf_alert_summary,
        series_signature=test_perf_signature,
        status=PerformanceAlert.ACKNOWLEDGED,
        is_regression=False,
    )
    assert test_perf_alert_summary.status == PerformanceAlertSummary.RESOLVED

    alert.status = PerformanceAlert.UNTRIAGED
    alert.save()

    assert test_perf_alert_summary.status == PerformanceAlertSummary.ASSIGNED
    assert test_perf_alert_summary.resolution is None
