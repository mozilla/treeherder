from django.db import migrations
from django.db.models import Q
from django.utils.timezone import now

from treeherder.perf.utils import BUG_DAYS, TRIAGE_DAYS, calculate_time_to

REASSIGNED, INVALID, INFRA = 2, 3, 5
SEVERITY_RANK = {"normal": 1, "subcritical": 2, "critical": 3}
SHORT_DEADLINE_SEVERITIES = ("critical", "subcritical")


def resolve_due_date(current, candidate):
    # same rule as PerformanceAlertSummaryBase._resolve_due_date
    if current is not None and candidate < current and candidate < now():
        return current
    return candidate


def refresh_severity(apps, schema_editor):
    PerformanceAlert = apps.get_model("perf", "PerformanceAlert")
    PerformanceAlertSummary = apps.get_model("perf", "PerformanceAlertSummary")

    summaries = list(
        PerformanceAlertSummary.objects.filter(severity__in=SHORT_DEADLINE_SEVERITIES).only(
            "severity", "created", "triage_due_date", "bug_due_date"
        )
    )
    summary_ids = [summary.id for summary in summaries]

    # same alerts as PerformanceAlertSummary.update_severity counts
    alerts = (
        PerformanceAlert.objects.filter(
            (Q(summary_id__in=summary_ids) & ~Q(status=REASSIGNED))
            | Q(related_summary_id__in=summary_ids, status=REASSIGNED)
        )
        .exclude(status__in=(INVALID, INFRA))
        .values_list("summary_id", "related_summary_id", "status", "severity")
    )

    most_severe = {}
    for summary_id, related_summary_id, status, severity in alerts:
        owner_id = related_summary_id if status == REASSIGNED else summary_id
        if SEVERITY_RANK.get(severity, 0) > SEVERITY_RANK.get(most_severe.get(owner_id), 0):
            most_severe[owner_id] = severity

    for summary in summaries:
        refreshed = most_severe.get(summary.id)
        if refreshed == summary.severity:
            continue

        fields = {"severity": refreshed}
        # critical and subcritical share their deadlines, so only a drop out of both changes them
        if refreshed not in SHORT_DEADLINE_SEVERITIES:
            fields["triage_due_date"] = resolve_due_date(
                summary.triage_due_date, calculate_time_to(summary.created, TRIAGE_DAYS)
            )
            fields["bug_due_date"] = resolve_due_date(
                summary.bug_due_date, calculate_time_to(summary.created, BUG_DAYS)
            )
        PerformanceAlertSummary.objects.filter(id=summary.id).update(**fields)


class Migration(migrations.Migration):
    dependencies = [
        ("perf", "0088_alert_confidence_level"),
    ]

    operations = [
        migrations.RunPython(refresh_severity, migrations.RunPython.noop),
    ]
