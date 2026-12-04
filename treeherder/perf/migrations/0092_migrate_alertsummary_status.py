from django.db import migrations
from django.db.models import Case, IntegerField, Q, Value, When

NEW = 0
ASSIGNED = 1
RESOLVED = 2

LEGACY_UNTRIAGED = 0
LEGACY_INVESTIGATING = 5
LEGACY_WONTFIX = 6
LEGACY_FIXED = 7
LEGACY_BACKED_OUT = 8
LEGACY_STATUS_BY_RESOLUTION = {
    "downstream": 1,
    "reassigned": 2,
    "invalid": 3,
    "infra": 9,
}

BUG_WONTFIX = 5
BACKED_OUT_TAG = "backed-out"
SUMMARY_MODELS = (
    "PerformanceAlertSummary",
    "PerformanceAlertSummaryTesting",
    "PerformanceTelemetryAlertSummary",
)


def to_workflow_status(apps, schema_editor):
    for model_name in SUMMARY_MODELS:
        model = apps.get_model("perf", model_name)

        # the previous backfill resolved these as valid, but they are still open
        model.objects.filter(status=LEGACY_INVESTIGATING).update(resolution=None)

        model.objects.update(
            status=Case(
                When(status=LEGACY_INVESTIGATING, then=Value(ASSIGNED)),
                When(resolution__isnull=False, then=Value(RESOLVED)),
                When(assignee__isnull=False, then=Value(ASSIGNED)),
                default=Value(NEW),
                output_field=IntegerField(),
            )
        )


def to_legacy_status(apps, schema_editor):
    # Lossy: the reverse can't tell improvements from fixed ones, and anything
    # that was only assigned comes back as investigating.
    PerformanceTag = apps.get_model("perf", "PerformanceTag")
    backed_out_ids = PerformanceTag.alert_summaries.through.objects.filter(
        performancetag__name=BACKED_OUT_TAG
    ).values("performancealertsummary_id")

    for model_name in SUMMARY_MODELS:
        model = apps.get_model("perf", model_name)

        resolved_as_valid = Q(status=RESOLVED, resolution="valid")
        whens = [When(status=ASSIGNED, then=Value(LEGACY_INVESTIGATING))]
        whens += [
            When(status=RESOLVED, resolution=resolution, then=Value(legacy_status))
            for resolution, legacy_status in LEGACY_STATUS_BY_RESOLUTION.items()
        ]
        if model_name == "PerformanceAlertSummary":
            whens += [
                When(resolved_as_valid & Q(id__in=backed_out_ids), then=Value(LEGACY_BACKED_OUT)),
                When(resolved_as_valid & Q(bug_resolution=BUG_WONTFIX), then=Value(LEGACY_WONTFIX)),
            ]
        whens.append(When(resolved_as_valid, then=Value(LEGACY_FIXED)))

        model.objects.update(
            status=Case(*whens, default=Value(LEGACY_UNTRIAGED), output_field=IntegerField())
        )


class Migration(migrations.Migration):
    dependencies = [
        ("perf", "0091_alter_performancealertsummary_status_and_more"),
    ]

    operations = [
        migrations.RunPython(to_workflow_status, to_legacy_status),
    ]
