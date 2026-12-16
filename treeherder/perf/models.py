import copy
import functools
import json
import logging
from datetime import datetime, timedelta

from django.contrib.auth.models import User
from django.core.exceptions import ValidationError
from django.core.validators import MinLengthValidator
from django.db import models
from django.db.models import OuterRef, Q, Subquery
from django.utils.timezone import now as django_now

from treeherder.model.models import (
    Job,
    JobGroup,
    JobType,
    MachinePlatform,
    OptionCollection,
    Push,
    Repository,
)
from treeherder.perf.utils import (
    BUG_DAYS,
    CRITICAL_BUG_DAYS,
    CRITICAL_TRIAGE_DAYS,
    TRIAGE_DAYS,
    calculate_time_to,
)
from treeherder.utils import default_serializer

logger = logging.getLogger(__name__)

SIGNATURE_HASH_LENGTH = 40


class PerformanceFramework(models.Model):
    name = models.SlugField(max_length=255, unique=True)
    enabled = models.BooleanField(default=False)

    class Meta:
        db_table = "performance_framework"

    @classmethod
    def fetch_all_names(cls) -> list[str]:
        return cls.objects.values_list("name", flat=True)

    def __str__(self):
        return self.name


class PerformanceSignature(models.Model):
    signature_hash = models.CharField(
        max_length=SIGNATURE_HASH_LENGTH, validators=[MinLengthValidator(SIGNATURE_HASH_LENGTH)]
    )

    repository = models.ForeignKey(Repository, on_delete=models.CASCADE)
    framework = models.ForeignKey(PerformanceFramework, on_delete=models.CASCADE)
    platform = models.ForeignKey(MachinePlatform, on_delete=models.CASCADE)
    option_collection = models.ForeignKey(OptionCollection, on_delete=models.CASCADE)
    suite = models.CharField(max_length=80)
    test = models.CharField(max_length=80, blank=True)
    application = models.CharField(
        max_length=10,
        default="",
        help_text="Application that runs the signature's tests. "
        "Generally used to record browser's name, but not necessarily.",
    )
    lower_is_better = models.BooleanField(default=True)
    last_updated = models.DateTimeField(db_index=True)
    parent_signature = models.ForeignKey(
        "self", on_delete=models.CASCADE, related_name="subtests", null=True, blank=True
    )
    has_subtests = models.BooleanField()

    # we treat suite & test as human unreadable identifiers
    #  these are their human readable form
    suite_public_name = models.CharField(max_length=30, null=True)
    test_public_name = models.CharField(max_length=30, null=True)

    # free form tags which data producers can specify;
    # enhances semantic labeling & search capabilities,
    # without decoupling perf data
    tags = models.CharField(max_length=360, blank=True)

    # extra options to distinguish the test (that don't fit into
    # option collection for whatever reason)
    # generous max_length permits up to 8 verbose option names
    extra_options = models.CharField(max_length=422, blank=True)

    # TODO: reduce length to minimum value
    # TODO: make this nonnullable, once we demand
    #  all PERFHERDER_DATA dumps to provide the unit field
    measurement_unit = models.CharField(max_length=50, null=True)

    # these properties override the default settings for how alert
    # generation works
    ALERT_PCT = 0
    ALERT_ABS = 1
    ALERT_CHANGE_TYPES = ((ALERT_PCT, "percentage"), (ALERT_ABS, "absolute"))

    CRITICAL = "critical"
    SUBCRITICAL = "subcritical"
    NORMAL = "normal"
    ALERT_SEVERITIES = ((CRITICAL, "critical"), (SUBCRITICAL, "subcritical"), (NORMAL, "normal"))
    # None ranks lowest: it means a signature or alert that predates the severity
    SEVERITY_RANK = {None: 0, NORMAL: 1, SUBCRITICAL: 2, CRITICAL: 3}

    should_alert = models.BooleanField(null=True)
    monitor = models.BooleanField(null=True)
    alert_notify_emails = models.CharField(max_length=422, null=True)
    alert_change_type = models.IntegerField(choices=ALERT_CHANGE_TYPES, null=True)
    alert_threshold = models.FloatField(null=True)
    min_back_window = models.IntegerField(null=True)
    max_back_window = models.IntegerField(null=True)
    fore_window = models.IntegerField(null=True)
    alert_severity = models.CharField(max_length=80, choices=ALERT_SEVERITIES, default=NORMAL)
    detection_techniques = models.JSONField(null=True)

    @staticmethod
    def _get_alert_change_type(alert_change_type_input):
        """
        Maps a schema-specified alert change type to the internal index
        value
        """
        for idx, enum_val in PerformanceSignature.ALERT_CHANGE_TYPES:
            if enum_val == alert_change_type_input:
                return idx
        return None

    def has_performance_data(self):
        return PerformanceDatum.objects.filter(
            repository_id=self.repository_id,  # leverages (repository, signature) compound index
            signature_id=self.id,
        ).exists()

    class Meta:
        db_table = "performance_signature"

        unique_together = (
            # ensure there is only one signature per repository with a
            # particular set of properties
            (
                "repository",
                "suite",
                "test",
                "framework",
                "platform",
                "option_collection",
                "extra_options",
                "last_updated",
                "application",
            ),
            # suite_public_name/test_public_name must be unique
            # and different than suite/test
            (
                "repository",
                "suite_public_name",
                "test_public_name",
                "framework",
                "platform",
                "option_collection",
                "extra_options",
            ),
            # ensure there is only one signature of any hash per
            # repository (same hash in different repositories is allowed)
            ("repository", "framework", "application", "signature_hash"),
        )

    def __str__(self):
        name = self.suite
        if self.test:
            name += f" {self.test}"
        else:
            name += " summary"

        return f"{self.signature_hash} {name} {self.platform} {self.last_updated}"


class PerformanceTelemetrySignature(models.Model):
    id = models.BigAutoField(primary_key=True)

    NIGHTLY = "Nightly"
    BETA = "Beta"
    RELEASE = "Release"

    CHANNELS = (
        (NIGHTLY, "Mozilla-central Builds"),
        (BETA, "Mozilla-beta Builds"),
        (RELEASE, "Mozilla-release Builds"),
    )
    channel = models.CharField(max_length=30, choices=CHANNELS)
    platform = models.CharField(max_length=80)
    probe = models.CharField(max_length=80)
    label = models.CharField(
        max_length=255,
        default="",
        blank=True,
        help_text="Label of the probe for labeled probe types (e.g. "
        "labeled_timing_distribution). Each label of those probes holds its own "
        "timeseries so it needs its own signature. Empty for unlabeled probes.",
    )

    GLEAN = "Glean"
    LEGACY = "Legacy"

    PROBE_TYPES = (
        (GLEAN, "Probes that are from the Glean Telemetry System"),
        (LEGACY, "Probes that are from the Legacy Telemetry System"),
    )
    probe_type = models.CharField(max_length=30, choices=PROBE_TYPES)
    application = models.CharField(
        max_length=80,
        default="",
        help_text="Application that runs the signature's tests. "
        "Generally used to record browser's name, but not necessarily.",
    )
    # Null when the probe's direction can't be determined (e.g. lower_is_better is unset)
    lower_is_better = models.BooleanField(null=True)
    created = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "performance_telemetry_signature"

        unique_together = ("channel", "probe", "probe_type", "platform", "application", "label")

    @property
    def pretty_name(self):
        if self.label:
            return f"{self.probe} ({self.label})"
        return self.probe

    def __str__(self):
        return (
            f"{self.pretty_name} {self.probe_type} {self.channel} "
            f"{self.platform} {self.application}"
        )


class PerformanceDatum(models.Model):
    id = models.BigAutoField(primary_key=True)
    repository = models.ForeignKey(Repository, on_delete=models.CASCADE)
    signature = models.ForeignKey(PerformanceSignature, on_delete=models.CASCADE)
    value = models.FloatField()
    push_timestamp = models.DateTimeField(db_index=True)
    application_version = models.CharField(max_length=50, blank=True)

    # job information can expire before the performance datum
    job = models.ForeignKey(Job, null=True, default=None, on_delete=models.SET_NULL)
    push = models.ForeignKey(Push, on_delete=models.CASCADE)

    os_name = models.CharField(max_length=100, null=True, blank=True)
    platform_version = models.CharField(max_length=100, null=True, blank=True)

    class Meta:
        db_table = "performance_datum"
        indexes = [
            # Speeds up the typical "get a range of performance datums" query
            models.Index(fields=["repository", "signature", "push_timestamp"]),
            # Speeds up the compare view in treeherder (we only index on
            # repository because we currently filter on it in the query)
            models.Index(fields=["repository", "signature", "push"]),
        ]
        unique_together = ("repository", "job", "push", "push_timestamp", "signature")

    @staticmethod
    def should_mark_as_multi_commit(is_multi_commit: bool, was_created: bool) -> bool:
        return is_multi_commit and was_created

    def save(self, *args, **kwargs):
        super().save(*args, **kwargs)  # Call the "real" save() method.
        if self.signature.last_updated < self.push_timestamp:
            self.signature.last_updated = self.push_timestamp
            self.signature.save()

    def __str__(self):
        return f"{self.value} {self.push_timestamp}"


class PerformanceDatumReplicate(models.Model):
    id = models.BigAutoField(primary_key=True)
    performance_datum = models.ForeignKey(PerformanceDatum, on_delete=models.CASCADE)
    value = models.FloatField()
    # 1-based index of the trial run the value comes from; null when the
    # artifact does not declare its replicates as ordered by trial run
    run_number = models.PositiveIntegerField(null=True)

    class Meta:
        db_table = "performance_datum_replicate"


class MultiCommitDatum(models.Model):
    perf_datum = models.OneToOneField(
        PerformanceDatum,
        on_delete=models.CASCADE,
        primary_key=True,
        related_name="multi_commit_datum",
    )


class IssueTracker(models.Model):
    id = models.AutoField(primary_key=True)
    name = models.CharField(max_length=255, blank=False)
    task_base_url = models.URLField(max_length=512, null=False)

    class Meta:
        db_table = "issue_tracker"

    def __str__(self):
        return f"{self.name} (tasks via {self.task_base_url})"


class PerformanceAlertSummaryBase(models.Model):
    """
    A summarization of performance alerts

    A summary of "alerts" that the performance numbers for a specific
    repository have changed at a particular time.

    See also the :ref:`PerformanceAlert` class below.
    """

    id = models.AutoField(primary_key=True)
    repository = models.ForeignKey(Repository, on_delete=models.CASCADE)
    framework = models.ForeignKey(PerformanceFramework, on_delete=models.CASCADE)

    prev_push = models.ForeignKey(Push, on_delete=models.CASCADE, related_name="+")
    original_prev_push = models.ForeignKey(
        Push, on_delete=models.CASCADE, related_name="+", null=True, default=None
    )
    push = models.ForeignKey(Push, on_delete=models.CASCADE, related_name="+")
    original_push = models.ForeignKey(
        Push, on_delete=models.CASCADE, related_name="+", null=True, default=None
    )
    manually_created = models.BooleanField(default=False)

    notes = models.TextField(null=True, blank=True)
    assignee = models.ForeignKey(
        User, on_delete=models.SET_NULL, null=True, related_name="assigned_alerts"
    )
    sheriffed = models.BooleanField(default=True)

    created = models.DateTimeField(auto_now_add=True, db_index=True)
    triage_due_date = models.DateTimeField(null=True, default=None)
    first_triaged = models.DateTimeField(null=True, default=None)
    last_updated = models.DateTimeField(auto_now=True, null=True)

    UNTRIAGED = 0
    DOWNSTREAM = 1
    REASSIGNED = 2
    INVALID = 3
    IMPROVEMENT = 4
    INVESTIGATING = 5
    WONTFIX = 6
    FIXED = 7
    BACKED_OUT = 8
    INFRA = 9

    STATUSES = (
        (UNTRIAGED, "Untriaged"),
        (DOWNSTREAM, "Downstream"),
        (REASSIGNED, "Reassigned"),
        (INVALID, "Invalid"),
        (IMPROVEMENT, "Improvement"),
        (INVESTIGATING, "Investigating"),
        (WONTFIX, "Won't fix"),
        (FIXED, "Fixed"),
        (BACKED_OUT, "Backed out"),
        (INFRA, "Infra"),
    )

    status = models.IntegerField(choices=STATUSES, default=UNTRIAGED)

    bug_number = models.PositiveIntegerField(null=True)
    bug_due_date = models.DateTimeField(null=True, default=None)
    bug_updated = models.DateTimeField(null=True)

    issue_tracker = models.ForeignKey(IssueTracker, on_delete=models.PROTECT, default=1)  # Bugzilla

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)

        # allows updating timestamps only on new values
        self.__prev_bug_number = self.bug_number

    def save(self, *args, update_fields=None, **kwargs):
        if self.bug_number is not None and self.bug_number != self.__prev_bug_number:
            has_bug_resolution = hasattr(self, "bug_resolution")
            self.bug_updated = datetime.now()
            if has_bug_resolution:
                # always reset bug_resolution, even if the caller set it in this same save() call
                self.bug_resolution = None

            if update_fields is not None:
                update_fields = {"bug_updated"}.union(update_fields)
                if has_bug_resolution:
                    update_fields.add("bug_resolution")

        triage_days, bug_days = self.get_due_days()

        triage_due = self._resolve_due_date(
            self.triage_due_date, calculate_time_to(self.created, triage_days)
        )
        # created is initially PerformanceDatum.push_timestamp and due to a potential race condition
        # triage_due_date is not always calculated after the real created date
        if self.triage_due_date != triage_due:
            self.triage_due_date = triage_due

            if update_fields is not None:
                update_fields = {"triage_due_date"}.union(update_fields)

        bug_due = self._resolve_due_date(
            self.bug_due_date, calculate_time_to(self.created, bug_days)
        )
        if self.bug_due_date != bug_due:
            self.bug_due_date = bug_due

            if update_fields is not None:
                update_fields = {"bug_due_date"}.union(update_fields)

        if not self.original_push:
            self.original_push = self.push

        if not self.original_prev_push:
            self.original_prev_push = self.prev_push

        super().save(*args, update_fields=update_fields, **kwargs)
        self.__prev_bug_number = self.bug_number

    def get_due_days(self):
        # only PerformanceAlertSummary carries a severity; the telemetry and testing
        # summaries keep the standard deadlines
        if getattr(self, "severity", None) in (
            PerformanceSignature.CRITICAL,
            PerformanceSignature.SUBCRITICAL,
        ):
            return CRITICAL_TRIAGE_DAYS, CRITICAL_BUG_DAYS
        return TRIAGE_DAYS, BUG_DAYS

    @staticmethod
    def _resolve_due_date(current, candidate):
        # Validate that the due date is strictly in the future to prevent immediate
        # overdue status and ensure triagers have adequate response time.
        if current is not None and candidate < current and candidate < django_now():
            return current
        return candidate

    def update_status(self, using=None):
        self.status = self.autodetermine_status()
        self.save(using=using)

    def autodetermine_status(self, alert_model=None):
        summary_class = self.__class__
        if not alert_model:
            alert_model = PerformanceAlert

        alerts = alert_model.objects.filter(summary=self) | alert_model.objects.filter(
            related_summary=self
        )

        # if no alerts yet, we'll say untriaged
        if not alerts:
            return summary_class.UNTRIAGED

        # if any untriaged, then set to untriaged
        if any(alert.status == alert_model.UNTRIAGED for alert in alerts):
            return summary_class.UNTRIAGED

        # if the summary's status is IMPROVEMENT, but a regression is
        # reassigned to that summary then set the summary's status to untriaged
        # and change all acknowledged statuses to untriaged
        if self.status == summary_class.IMPROVEMENT:
            if any(
                alert.status == alert_model.REASSIGNED and alert.is_regression for alert in alerts
            ):
                acknowledged_alerts = [
                    alert for alert in alerts if alert.status == alert_model.ACKNOWLEDGED
                ]
                for alert in acknowledged_alerts:
                    alert.status = alert_model.UNTRIAGED
                    alert.save()
                return summary_class.UNTRIAGED

        # if all invalid, then set to invalid
        if all(alert.status == alert_model.INVALID for alert in alerts):
            return summary_class.INVALID

        # if all infra, then set to infra
        if all(alert.status == alert_model.INFRA for alert in alerts):
            return summary_class.INFRA

        # if it's a mix of ONLY invalid and infra, set to invalid
        if all(alert.status in (alert_model.INVALID, alert_model.INFRA) for alert in alerts):
            return summary_class.INVALID

        # otherwise filter out invalid alerts
        alerts = [a for a in alerts if a.status not in (alert_model.INVALID, alert_model.INFRA)]

        # if there are any "acknowledged" alerts, then set to investigating
        # if not one of the resolved statuses and there are regressions,
        # otherwise we'll say it's an improvement
        if any(alert.status == alert_model.ACKNOWLEDGED for alert in alerts):
            if all(
                not alert.is_regression
                for alert in alerts
                if alert.status == alert_model.ACKNOWLEDGED
                or (alert.status == alert_model.REASSIGNED and alert.related_summary.id == self.id)
            ):
                return summary_class.IMPROVEMENT
            elif self.status not in (
                summary_class.IMPROVEMENT,
                summary_class.INVESTIGATING,
                summary_class.WONTFIX,
                summary_class.FIXED,
                summary_class.BACKED_OUT,
            ):
                return summary_class.INVESTIGATING
            # keep status if one of the investigating ones
            return self.status

        # at this point, we've determined that this is a summary with no valid
        # alerts of its own: all alerts should be either reassigned,
        # downstream, or invalid (but not all invalid, that case is covered
        # above)
        if any(alert.status == alert_model.REASSIGNED for alert in alerts):
            return summary_class.REASSIGNED

        return summary_class.DOWNSTREAM

    def timestamp_first_triage(self):
        # called for summary specific updates (e.g. notes, bug linking)
        if self.first_triaged is None:
            self.first_triaged = django_now()
        return self

    class Meta:
        abstract = True

    def __str__(self):
        return f"{self.framework} {self.repository} {self.prev_push.revision}-{self.push.revision}"


class PerformanceAlertSummary(PerformanceAlertSummaryBase):
    BUG_NEW = 0
    BUG_FIXED = 1
    BUG_INVALID = 2
    BUG_INACTIVE = 3
    BUG_DUPLICATE = 4
    BUG_WONTFIX = 5
    BUG_WORKSFORME = 6
    BUG_INCOMPLETE = 7
    BUG_MOVED = 8

    BUG_RESOLUTIONS = (
        (BUG_NEW, "NEW"),
        (BUG_FIXED, "FIXED"),
        (BUG_INVALID, "INVALID"),
        (BUG_INACTIVE, "INACTIVE"),
        (BUG_DUPLICATE, "DUPLICATE"),
        (BUG_WONTFIX, "WONTFIX"),
        (BUG_WORKSFORME, "WORKSFORME"),
        (BUG_INCOMPLETE, "INCOMPLETE"),
        (BUG_MOVED, "MOVED"),
    )
    bug_resolution = models.IntegerField(choices=BUG_RESOLUTIONS, null=True, default=None)

    # Severity of the most severe alert this summary holds, which is what its
    # due dates are derived from. Null means no alert carries a severity yet.
    severity = models.CharField(
        max_length=20, choices=PerformanceSignature.ALERT_SEVERITIES, null=True, default=None
    )

    def update_status(self, using=None):
        self.update_severity()
        super().update_status(using=using)

    def update_severity(self):
        # alerts reach a summary over time, since generate_alerts runs per signature,
        # so the most severe one is only known once they have all landed.
        # A reassigned alert only counts for the summary it was moved to, while a downstream
        # one keeps counting for the summary it came from and not for the one it went to.
        # Invalid and infra alerts are not actionable, so they don't count at all
        rank = PerformanceSignature.SEVERITY_RANK
        severities = (
            PerformanceAlert.objects.filter(
                (Q(summary=self) & ~Q(status=PerformanceAlert.REASSIGNED))
                | Q(related_summary=self, status=PerformanceAlert.REASSIGNED)
            )
            .exclude(status__in=(PerformanceAlert.INVALID, PerformanceAlert.INFRA))
            .values_list("severity", flat=True)
        )

        self.severity = max(severities, key=lambda severity: rank.get(severity, 0), default=None)

    class Meta:
        db_table = "performance_alert_summary"
        unique_together = ("repository", "framework", "prev_push", "push", "sheriffed")


class PerformanceTelemetryAlertSummary(PerformanceAlertSummaryBase):
    assignee = models.ForeignKey(
        User, on_delete=models.SET_NULL, null=True, related_name="assigned_telemetry_alerts"
    )

    # This field tells us if all bugs related to this summary were successfully
    # modified for group-based modifications
    bugs_modified = models.BooleanField(default=True)

    def autodetermine_status(self, alert_model=None):
        return super().autodetermine_status(alert_model=PerformanceTelemetryAlert)

    class Meta:
        db_table = "performance_telemetry_alert_summary"
        unique_together = ("repository", "framework", "prev_push", "push")


class PerformanceAlertSummaryTesting(PerformanceAlertSummaryBase):
    assignee = models.ForeignKey(
        User, on_delete=models.SET_NULL, null=True, related_name="assigned_alerts_testing"
    )

    def autodetermine_status(self, alert_model=None):
        return super().autodetermine_status(alert_model=PerformanceAlertTesting)

    class Meta:
        db_table = "performance_alert_summary_testing"
        unique_together = ("repository", "framework", "prev_push", "push")


class CulpritAnalysis(models.Model):
    """
    Tracks a hackbot perf-confirm-culprit run for one alert summary.

    One analysis per alert summary. The result JSONField mirrors
    PerfConfirmCulpritResult from the bugbot agent.
    """

    PENDING = "pending"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"

    STATUS_CHOICES = [
        (PENDING, "Pending"),
        (RUNNING, "Running"),
        (COMPLETED, "Completed"),
        (FAILED, "Failed"),
    ]

    alert_summary = models.OneToOneField(
        PerformanceAlertSummary,
        on_delete=models.CASCADE,
        related_name="culprit_analysis",
    )
    hackbot_run_id = models.UUIDField(null=True, blank=True)
    status = models.CharField(max_length=20, choices=STATUS_CHOICES, default=PENDING)
    result = models.JSONField(null=True, blank=True)
    requested_at = models.DateTimeField(auto_now_add=True)
    completed_at = models.DateTimeField(null=True, blank=True)
    requested_by = models.ForeignKey(
        User,
        on_delete=models.SET_NULL,
        null=True,
        related_name="culprit_analyses",
    )
    error_message = models.TextField(null=True, blank=True)

    class Meta:
        db_table = "performance_culprit_analysis"


class PerformanceAlertBase(models.Model):
    """
    A single performance alert

    An individual "alert" that the numbers in a specific performance
    series have consistently changed level at a specific time.

    An alert is always a member of an alert summary, which groups all
    the alerts associated with a particular push together. In many cases at
    Mozilla, the original alert summary is not correct, so we allow reassigning
    it to a different (revised) summary.
    """

    id = models.AutoField(primary_key=True)
    summary = models.ForeignKey(
        PerformanceAlertSummary, on_delete=models.CASCADE, related_name="alerts"
    )
    related_summary = models.ForeignKey(
        PerformanceAlertSummary, on_delete=models.CASCADE, related_name="related_alerts", null=True
    )
    series_signature = models.ForeignKey(PerformanceSignature, on_delete=models.CASCADE)
    is_regression = models.BooleanField()
    starred = models.BooleanField(default=False)
    classifier = models.ForeignKey(
        User, on_delete=models.CASCADE, null=True
    )  # null if autoclassified
    sheriffed = models.BooleanField(default=True)

    created = models.DateTimeField(auto_now_add=True, null=True)
    # time when human user 1st interacted with alert
    # IMPORTANT: workers & automated scripts mustn't update this! Dont' assign this outside setter method!
    first_triaged = models.DateTimeField(null=True, default=None)
    last_updated = models.DateTimeField(auto_now=True, null=True)

    UNTRIAGED = 0
    DOWNSTREAM = 1
    REASSIGNED = 2
    INVALID = 3
    ACKNOWLEDGED = 4
    INFRA = 5

    # statuses where we relate this alert to another summary
    RELATIONAL_STATUS_IDS = (DOWNSTREAM, REASSIGNED)
    # statuses where this alert is related only to the summary it was
    # originally assigned to
    UNRELATIONAL_STATUS_IDS = (UNTRIAGED, INVALID, ACKNOWLEDGED, INFRA)

    STATUSES = (
        (UNTRIAGED, "Untriaged"),
        (DOWNSTREAM, "Downstream"),
        (REASSIGNED, "Reassigned"),
        (INVALID, "Invalid"),
        (ACKNOWLEDGED, "Acknowledged"),
        (INFRA, "Infra"),
    )

    status = models.IntegerField(choices=STATUSES, default=UNTRIAGED)

    amount_pct = models.FloatField(help_text="Amount in percentage that series has changed")
    amount_abs = models.FloatField(help_text="Absolute amount that series has changed")
    prev_value = models.FloatField(help_text="Previous value of series before change")
    new_value = models.FloatField(help_text="New value of series after change")
    t_value = models.FloatField(
        help_text="t value out of analysis indicating confidence that change is 'real'",
        null=True,
    )

    confidence = models.FloatField(
        help_text=(
            "A value that indicates the confidence of the alert (specific to "
            "the detection method used)"
        ),
        null=True,
    )
    detection_method = models.CharField(max_length=100, null=True)

    SKEWED = "SKEWED"
    OUTLIERS = "OUTLIERS"
    MODAL = "MODAL"
    OK = "OK"
    NA = "N/A"

    NOISE_PROFILES = (
        (SKEWED, "Samples are heavily found on one side of the mean."),
        (OUTLIERS, "There are more outliers than should be expected from a normal distribution."),
        (MODAL, "There are multiple areas where most values are found rather than only one."),
        (OK, "No issues were found."),
        (NA, "Could not compute a noise profile."),
    )

    noise_profile = models.CharField(
        max_length=30,
        choices=NOISE_PROFILES,
        default="N/A",
        help_text="The noise profile of the data which precedes this alert.",
    )

    manually_created = models.BooleanField(default=False)

    @property
    def initial_culprit_job(self) -> Job | None:
        if hasattr(self, "__initial_culprit_job"):
            return self.__initial_culprit_job

        try:
            # the original culprit data point, it may not be the real culprit's one
            # because we search by the summary's push which may not be exact
            culprit_data_point = PerformanceDatum.objects.filter(
                repository=self.series_signature.repository,
                signature=self.series_signature,
                push=self.summary.push,
            ).order_by("id")[0]
            self.__initial_culprit_job = culprit_data_point.job
        except IndexError:
            logger.debug(f"Could not find the initial culprit job for alert {self.id}.")
            self.__initial_culprit_job = None

        return self.__initial_culprit_job

    def timestamp_first_triage(self):
        # use only on code triggered by
        # human interaction
        if self.first_triaged is None:
            self.first_triaged = django_now()
            self.summary.timestamp_first_triage().save()
        return self

    class Meta:
        abstract = True

    def __str__(self):
        return f"{self.summary} {self.series_signature} {self.amount_pct}%"


class PerformanceAlert(PerformanceAlertBase):
    # Severity of the signature when this alert was raised. The signature's own
    # value is overwritten on every ingestion; null means the alert predates this field.
    severity = models.CharField(
        max_length=20, choices=PerformanceSignature.ALERT_SEVERITIES, null=True, default=None
    )

    VERY_LOW_CONFIDENCE = "very low"
    LOW_CONFIDENCE = "low"
    MEDIUM_CONFIDENCE = "medium"
    HIGH_CONFIDENCE = "high"

    CONFIDENCE_LEVELS = (
        (VERY_LOW_CONFIDENCE, "Very low"),
        (LOW_CONFIDENCE, "Low"),
        (MEDIUM_CONFIDENCE, "Medium"),
        (HIGH_CONFIDENCE, "High"),
    )

    confidence_level = models.CharField(
        max_length=10, choices=CONFIDENCE_LEVELS, null=True, default=None
    )

    def validate_related_summary_status(self):
        # validate that we set a status that makes sense for presence
        # or absence of a related summary
        if self.related_summary and self.status not in self.RELATIONAL_STATUS_IDS:
            raise ValidationError(
                "Related summary set but status not in '{}'!".format(
                    ", ".join(
                        [
                            STATUS[1]
                            for STATUS in self.STATUSES
                            if STATUS[0] in self.RELATIONAL_STATUS_IDS
                        ]
                    )
                )
            )
        if not self.related_summary and self.status not in self.UNRELATIONAL_STATUS_IDS:
            raise ValidationError(
                "Related summary not set but status not in '{}'!".format(
                    ", ".join(
                        [
                            STATUS[1]
                            for STATUS in self.STATUSES
                            if STATUS[0] in self.UNRELATIONAL_STATUS_IDS
                        ]
                    )
                )
            )

    def save(self, *args, **kwargs):
        # snapshot the severity once, when the alert is first created
        if self._state.adding and self.severity is None:
            self.severity = self.series_signature.alert_severity

        # the summary this alert was related to before this save, so it can be
        # refreshed if the alert is moved away from it
        previous_related_summary_id = None
        if not self._state.adding:
            previous_related_summary_id = (
                PerformanceAlert.objects.filter(pk=self.pk)
                .values_list("related_summary_id", flat=True)
                .first()
            )

        self.validate_related_summary_status()

        super().save(*args, **kwargs)

        # check to see if we need to update the summary statuses

        # just forward the explicit database
        # so the summary properly updates there
        using = kwargs.get("using", None)
        self.summary.update_status(using=using)
        if self.related_summary:
            self.related_summary.update_status(using=using)
        if previous_related_summary_id not in (None, self.related_summary_id):
            PerformanceAlertSummary.objects.get(pk=previous_related_summary_id).update_status(
                using=using
            )

    class Meta:
        db_table = "performance_alert"
        unique_together = ("summary", "series_signature", "sheriffed")


class PerformanceTelemetryAlert(PerformanceAlertBase):
    summary = models.ForeignKey(
        PerformanceTelemetryAlertSummary, on_delete=models.CASCADE, related_name="alerts"
    )
    related_summary = models.ForeignKey(
        PerformanceTelemetryAlertSummary,
        on_delete=models.CASCADE,
        related_name="related_alerts",
        null=True,
    )
    series_signature = models.ForeignKey(PerformanceTelemetrySignature, on_delete=models.CASCADE)

    # Null when the probe's direction can't be determined (e.g. lower_is_better is unset)
    is_regression = models.BooleanField(null=True)

    sustained = models.BooleanField(default=False)
    direction = models.CharField(max_length=100, null=True)

    prev_median = models.FloatField(
        help_text="Previous median value of series before change", default=0.0
    )
    new_median = models.FloatField(help_text="New median value of series after change", default=0.0)

    prev_p05 = models.FloatField(
        help_text="Previous P05 value of series before change", default=0.0
    )
    new_p05 = models.FloatField(help_text="New P05 value of series after change", default=0.0)

    prev_p95 = models.FloatField(
        help_text="Previous P95 value of series before change", default=0.0
    )
    new_p95 = models.FloatField(help_text="New P95 value of series after change", default=0.0)

    # Each alerting probe will get 1 bug, but we still want to group
    # them together so the bug number field is added to the telemetry alerts as well
    NEW = 0
    FIXED = 1
    INVALID = 2
    WONTFIX = 5
    INACTIVE = 3
    DUPLICATE = 4
    WORKSFORME = 6
    INCOMPLETE = 7
    MOVED = 8

    STATUSES = (
        (NEW, "NEW"),
        (FIXED, "FIXED"),
        (INVALID, "INVALID"),
        (WONTFIX, "WONTFIX"),
        (INACTIVE, "INACTIVE"),
        (DUPLICATE, "DUPLICATE"),
        (WORKSFORME, "WORKSFORME"),
        (INCOMPLETE, "INCOMPLETE"),
        (MOVED, "MOVED"),
    )

    status = models.IntegerField(choices=STATUSES, default=NEW)
    bug_number = models.PositiveIntegerField(null=True)

    # This field tells us if the appropriate owners were already notified
    notified = models.BooleanField(default=False)

    # This field tells us if the bug was modified successfully for individual-based
    # modifications
    bug_modified = models.BooleanField(default=True)

    additional_data = models.JSONField(
        help_text=(
            "This field can be used to store additional data in JSON format that doesn't fit in "
            "any of the other fields. Custom CDP techniques can use this field to store extra "
            "non-standard data."
        ),
        default=dict,
    )

    class Meta:
        db_table = "performance_telemetry_alert"
        unique_together = ("summary", "series_signature")


def default_detection_methods():
    methods = ("ks", "cvm", "mwu", "student", "levene", "welch")
    confidences = {
        method: {
            "push_id": None,
            "confidence": None,
            "change_detected": False,
            "detection_push_confidence": None,
        }
        for method in methods
    }
    return confidences


class PerformanceAlertTesting(PerformanceAlertBase):
    summary = models.ForeignKey(
        PerformanceAlertSummaryTesting, on_delete=models.CASCADE, related_name="alerts"
    )
    related_summary = models.ForeignKey(
        PerformanceAlertSummaryTesting,
        on_delete=models.CASCADE,
        related_name="related_alerts",
        null=True,
    )
    telemetry_series_signature = models.ForeignKey(
        PerformanceTelemetrySignature, on_delete=models.CASCADE
    )

    # Duplicate fields from other types of alerts in this table for testing
    sustained = models.BooleanField(default=False)
    direction = models.CharField(max_length=100, null=True)

    prev_median = models.FloatField(
        help_text="Previous median value of series before change", default=0.0
    )
    new_median = models.FloatField(help_text="New median value of series after change", default=0.0)

    prev_p05 = models.FloatField(
        help_text="Previous P05 value of series before change", default=0.0
    )
    new_p05 = models.FloatField(help_text="New P05 value of series after change", default=0.0)

    prev_p95 = models.FloatField(
        help_text="Previous P95 value of series before change", default=0.0
    )
    new_p95 = models.FloatField(help_text="New P95 value of series after change", default=0.0)

    confidences = models.JSONField(
        help_text="A JSON object that indicates the confidence of the alert for each detection method used. "
        "It has methods detecting changes on the culprit revision or in one of the revisions aorund it, the push_id "
        "field indicates the revision where the change was detected for the given method.",
        default=default_detection_methods,
    )

    class Meta:
        db_table = "performance_alert_testing"
        unique_together = (
            ("summary", "series_signature", "telemetry_series_signature", "detection_method"),
        )


@functools.total_ordering
class RevisionDatumTest:
    """
    This class represents a specific revision and the set of values for it
    """

    def __init__(self, push_timestamp, push_id, values, replicates=None):
        # Date code was pushed
        self.push_timestamp = push_timestamp

        # What revision this data is for (usually, but not guaranteed
        # to be increasing with push_timestamp)
        self.push_id = push_id

        # data values associated with this revision
        self.values = copy.copy(values)

        # replicates associated with this revision
        self.replicates = list(replicates or [])

        # alpha
        self.confidence = {
            "ks": float("inf"),
            "cvm": float("inf"),
            "mwu": float("inf"),
            "student": -float("inf"),
            "levene": float("inf"),
            "welch": float("inf"),
        }

        # Whether a perf regression or improvement was found
        self.change_detected = {
            "ks": False,
            "cvm": False,
            "mwu": False,
            "student": False,
            "levene": False,
            "welch": False,
        }

    def __eq__(self, o):
        return self.push_timestamp == o.push_timestamp

    def __lt__(self, o):
        return self.push_timestamp < o.push_timestamp

    def __repr__(self):
        values_csv = ", ".join([f"{value:.3f}" for value in self.values])
        values_str = f"[ {values_csv} ]"
        confidences_str = ", ".join(f"{confidence:.3f}" for confidence in self.confidence.values())
        return f"<{self.push_timestamp}: {self.push_id}, {values_str}, {confidences_str}>"


class PerformanceTag(models.Model):
    id = models.AutoField(primary_key=True)
    name = models.CharField(max_length=30, unique=True)
    alert_summaries = models.ManyToManyField(
        PerformanceAlertSummary, related_name="performance_tags"
    )

    class Meta:
        db_table = "performance_tag"


class PerformanceBugTemplate(models.Model):
    """
    Template for filing a bug or issue associated with a performance alert
    """

    framework = models.OneToOneField(PerformanceFramework, on_delete=models.CASCADE)

    keywords = models.CharField(max_length=255)
    status_whiteboard = models.CharField(max_length=255)
    default_component = models.CharField(max_length=255)
    default_product = models.CharField(max_length=255)
    cc_list = models.CharField(max_length=255)

    text = models.TextField(max_length=4096)
    critical_text = models.TextField(max_length=4096, default="")
    no_action_required_text = models.TextField(max_length=4096, default="")

    class Meta:
        db_table = "performance_bug_template"

    def __str__(self):
        return f"{self.framework.name} bug template"


# TODO: we actually need this name for the Sherlock' s hourly report
class BackfillReport(models.Model):
    """
    Groups & stores all context required to retrigger/backfill
    relevant alerts from a performance alert summary.
    """

    summary = models.OneToOneField(
        PerformanceAlertSummary,
        on_delete=models.CASCADE,
        primary_key=True,
        related_name="backfill_report",
    )

    created = models.DateTimeField(auto_now_add=True)
    last_updated = models.DateTimeField(auto_now=True)
    frozen = models.BooleanField(default=False)

    @property
    def is_outdated(self):
        # alert summary updated since last report was made
        return self.summary.last_updated > self.last_updated

    def expel_records(self):
        BackfillRecord.objects.filter(report=self).delete()
        self.save()  # refresh last_updated

    class Meta:
        db_table = "backfill_report"

    def __str__(self):
        return f"BackfillReport(summary #{self.summary.id}, last update {self.last_updated})"


class BackfillRecord(models.Model):
    alert = models.OneToOneField(
        PerformanceAlert, on_delete=models.CASCADE, primary_key=True, related_name="backfill_record"
    )

    report = models.ForeignKey(BackfillReport, on_delete=models.CASCADE, related_name="records")

    # all data required to retrigger/backfill
    # associated perf alert, as JSON dump
    # TODO: could we employ a JSONField?
    context = models.TextField()
    created = models.DateTimeField(auto_now_add=True)

    PRELIMINARY = 0
    READY_FOR_PROCESSING = 1
    BACKFILLED = 2
    SUCCESSFUL = 3
    FAILED = 4
    VERIFICATION_FAILED = 5

    STATUSES = (
        (PRELIMINARY, "Preliminary"),
        (READY_FOR_PROCESSING, "Ready for processing"),
        (BACKFILLED, "Backfilled"),
        (SUCCESSFUL, "Successful"),
        (FAILED, "Failed"),
        (VERIFICATION_FAILED, "Verification Failed"),
    )

    # Sherlock is actively working on a record only while it waits for a backfill
    # or for the backfilled jobs; every path that stops iterating leaves another status.
    ACTIVE_STATUSES = frozenset({READY_FOR_PROCESSING, BACKFILLED})

    status = models.IntegerField(choices=STATUSES, default=PRELIMINARY)

    # Backfill outcome
    log_details = models.TextField()  # JSON expected, not supported by Django
    job_type = models.ForeignKey(
        JobType, null=True, on_delete=models.SET_NULL, related_name="backfill_records"
    )
    job_group = models.ForeignKey(
        JobGroup, null=True, on_delete=models.SET_NULL, related_name="backfill_records"
    )
    job_tier = models.PositiveIntegerField(null=True)
    job_platform_option = models.CharField(max_length=100, null=True)

    total_actions_triggered = models.IntegerField(default=0)
    total_backfills_failed = models.IntegerField(default=0)
    total_backfills_successful = models.IntegerField(default=0)
    total_backfills_in_progress = models.IntegerField(default=0)

    # Number of backfill iterations
    iteration_count = models.IntegerField(default=0)
    # Most recently detected culprit push id
    last_detected_push_id = models.IntegerField(null=True, blank=True)
    # JSON history of backfill iterations
    backfill_logs = models.TextField(default="[]")
    # Set once Sherlock finishes; None while it's still working (or for older records)
    needs_bisection = models.BooleanField(null=True, default=None)

    @property
    def id(self):
        return self.alert

    @property
    def repository(self) -> Repository:
        return self.alert.summary.repository

    @property
    def platform(self) -> MachinePlatform:
        return self.alert.series_signature.platform

    @property
    def job_symbol(self) -> str | None:
        if not all([self.job_tier, self.job_group, self.job_type]):
            return None

        tier_label = ""
        if self.job_tier > 1:
            tier_label = f"[tier {self.job_tier}]"

        group_symbol = self.job_group.symbol
        type_symbol = self.job_type.symbol

        return f"{group_symbol}{tier_label}({type_symbol})"

    def try_remembering_job_properties(self, job_id: str):
        if all([self.job_type, self.job_group, self.job_tier, self.job_platform_option]):
            # classification was already set
            return

        try:
            job = Job.objects.get(id=job_id)
            self.__remember_job_properties(job)
        except Job.DoesNotExist as ex:
            logger.warning(
                f"Failed to set properties of job ID [{job_id}] to record ID [{self.alert.id}]: {ex}"
            )

    def __remember_job_properties(self, job: Job):
        if self.job_type is None:
            self.job_type = job.job_type
        if self.job_group is None:
            self.job_group = job.job_group
        if self.job_tier is None:
            self.job_tier = job.tier
        if self.job_platform_option is None:
            self.job_platform_option = job.get_platform_option()
        self.save()

    def get_context_border_info(self, context_property: str) -> tuple[str, str]:
        """
        Provides border(first and last) information from context based on the property
        """
        context = self.get_context()
        from_info = context[0][context_property]
        to_info = context[-1][context_property]

        return from_info, to_info

    def get_pushes_in_context_range(self) -> list[Push]:
        from_time, to_time = self.get_context_border_info("push_timestamp")

        return Push.objects.filter(
            repository=self.repository, time__gte=from_time, time__lte=to_time
        ).all()

    def get_pushes_from_anchor(self, max_depth: int = 100) -> list[Push]:
        """
        Taskcluster scans up to 100 pushes to detect gaps. We use a similar
        bound here to check job states.
        Return pushes from the anchor up to `max_depth`.
        """
        if self.last_detected_push_id is None:
            return []

        try:
            anchor_push = Push.objects.get(id=self.last_detected_push_id)
        except Push.DoesNotExist:
            return []

        pushes = Push.objects.filter(
            repository=self.repository,
            time__lte=anchor_push.time,
        ).order_by("-time")[:max_depth]

        return pushes

    def get_job_search_str(self) -> str:
        platform = deepgetattr(self, "platform.platform")
        platform_option = deepgetattr(self, "job_platform_option")
        job_group_name = deepgetattr(self, "job_group.name")
        job_type_name = deepgetattr(self, "job_type.name")
        job_type_symbol = deepgetattr(self, "job_type.symbol")

        search_terms = [platform, platform_option, job_group_name, job_type_name, job_type_symbol]
        search_terms = list(filter(None, search_terms))

        return ",".join(search_terms)

    def get_context(self) -> list[dict]:
        return json.loads(self.context)

    def set_context(self, value: list[dict]):
        self.context = json.dumps(value, default=str)

    def set_log_details(self, value: dict):
        self.log_details = json.dumps(value, default=str)

    def get_backfill_logs(self) -> list[dict]:
        try:
            return json.loads(self.backfill_logs)
        except (json.JSONDecodeError, TypeError):
            return []

    def is_backfill_in_progress(self) -> bool:
        return self.status in self.ACTIVE_STATUSES

    def append_to_backfill_logs(self, entry: dict):
        log = self.get_backfill_logs()
        log.append(entry)
        self.backfill_logs = json.dumps(log, default=str)

    def update_backfill_log(self, iteration: int, updates: dict):
        log = self.get_backfill_logs()
        for entry in log:
            if entry.get("iteration") == iteration:
                entry.update(updates)
                break
        else:
            log.append(updates)
        self.backfill_logs = json.dumps(log, default=str)

    def get_backfill_log(self, iteration: int) -> dict:
        log = self.get_backfill_logs()
        for entry in log:
            if entry.get("iteration") == iteration:
                return entry
        return None

    def get_latest_detected_push(self, logs: list[dict] | None = None) -> dict | None:
        """
        Parse backfill_logs and return the most recent iteration's detected culprit push
        as {"detected_push_id": int|None, "detected_push_revision": str|None}, or None
        if nothing was ever detected. Pass already-parsed logs to avoid re-parsing.
        """
        for entry in reversed(logs if logs is not None else self.get_backfill_logs()):
            if entry.get("detected_push_id") is not None:
                return {
                    "detected_push_id": entry["detected_push_id"],
                    "detected_push_revision": entry.get("detected_push_revision"),
                }
        # Fallback for legacy records or logs that only hold the scalar.
        if self.last_detected_push_id is not None:
            return {
                "detected_push_id": self.last_detected_push_id,
                "detected_push_revision": None,
            }
        return None

    def compute_needs_bisection(self) -> bool:
        """
        True when the push right before Sherlock's suggested culprit has no data
        points for the alert's signature (job missing or failed).
        """
        detected = self.get_latest_detected_push()
        if detected is None:
            return False
        previous_push = Push.objects.filter(
            repository_id=OuterRef("repository_id"), time__lt=OuterRef("time")
        ).order_by("-time")
        row = (
            Push.objects.filter(id=detected["detected_push_id"])
            .annotate(previous_push_id=Subquery(previous_push.values("id")[:1]))
            .values_list("repository_id", "previous_push_id")
            .first()
        )
        if row is None or row[1] is None:
            return False
        repository_id, previous_push_id = row
        return not PerformanceDatum.objects.filter(
            repository_id=repository_id,
            signature_id=self.alert.series_signature_id,
            push_id=previous_push_id,
        ).exists()

    def get_failed_backfill_jobs_count(self) -> int:
        return self.get_failed_backfill_jobs_counts([self])[self.alert_id]

    @staticmethod
    def get_failed_backfill_jobs_counts(records) -> dict[int, int]:
        """
        Map each record's alert id to the number of jobs created by its backfills
        (job_task_ids in backfill_logs) that ended up failing, that never got
        to run within 72 hours (e.g. their build failed), or whose backfill
        trigger failed before a job was created. One query for all records.
        """
        counts = {record.alert_id: 0 for record in records}
        alert_by_bk_task_id = {}
        for record in records:
            for entry in record.get_backfill_logs():
                for bk_task_id in (entry.get("job_task_ids") or {}).values():
                    alert_by_bk_task_id[bk_task_id] = record.alert_id
        if not alert_by_bk_task_id:
            return counts

        never_ran = Q(job__state="unscheduled", created__lt=django_now() - timedelta(hours=72))
        failed_bk_task_ids = (
            BackfilledPush.objects.filter(backfill_request__bk_task_id__in=alert_by_bk_task_id)
            .filter(
                Q(job__result__in=["testfailed", "busted", "exception"])
                | never_ran
                | Q(status=BackfilledPush.FAILED)
            )
            .values_list("backfill_request__bk_task_id", flat=True)
        )
        for bk_task_id in failed_bk_task_ids:
            counts[alert_by_bk_task_id[bk_task_id]] += 1
        return counts

    def save(self, *args, **kwargs):
        # refresh parent's latest update time
        super().save(*args, **kwargs)
        self.report.save(using=kwargs.get("using"))

    def delete(self, using=None, keep_parents=False):
        super().delete(using, keep_parents)
        self.report.save()  # refresh last_updated

    class Meta:
        db_table = "backfill_record"

    def __str__(self):
        return f"BackfillRecord(alert #{self.alert.id}, from {self.report})"


class BackfillNotificationRecord(models.Model):
    """
    Groups & stores all backfilled records so that
    they can be sent all in one email summary, once a day.
    """

    record = models.OneToOneField(
        BackfillRecord,
        on_delete=models.CASCADE,
        related_name="backfill_notification_record",
    )
    created = models.DateTimeField(auto_now_add=True)
    last_updated = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "backfill_notification_record"

    def __str__(self):
        return "Backfill Notification Record"


class PerformanceSettings(models.Model):
    id = models.AutoField(primary_key=True)
    name = models.CharField(max_length=255)
    settings = models.TextField()

    def set_settings(self, value: str):
        self.settings = json.dumps(value, default=default_serializer)

    class Meta:
        db_table = "performance_settings"


class PerfCompareMwuCache(models.Model):
    hash_key = models.CharField(max_length=64, unique=True, db_index=True)
    results = models.JSONField()
    created = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "perf_compare_mwu_cache"


class PerfCompareToken(models.Model):
    user = models.ForeignKey(
        User,
        on_delete=models.CASCADE,
        related_name="perfcompare_tokens",
    )
    token_hash = models.CharField(max_length=64, unique=True)
    sso_session_id = models.CharField(max_length=255, null=True, blank=True, db_index=True)
    created = models.DateTimeField(auto_now_add=True)
    expires = models.DateTimeField(db_index=True)
    revoked_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "perf_compare_token"


def deepgetattr(obj: object, attr_chain: str) -> object | None:
    """Recursively follow an attribute chain to get the final value.

    @param attr_chain: e.g. 'repository.name', 'job_type', 'record.platform.architecture' etc
    @return: None if any attribute within chain does not exist.
    """
    try:
        return functools.reduce(getattr, attr_chain.split("."), obj)
    except AttributeError:
        logger.debug(
            f"Failed to access deeply nested attribute `{attr_chain}` on object of type {type(obj)}."
        )
        return None


class BackfillRequest(models.Model):
    # The push where the backfill was triggered from
    push = models.ForeignKey(Push, on_delete=models.CASCADE, related_name="+")
    job = models.ForeignKey(
        Job, null=True, blank=True, on_delete=models.SET_NULL, related_name="backfill_requests"
    )
    repository = models.ForeignKey(Repository, on_delete=models.CASCADE)
    bk_task_id = models.CharField(max_length=255, db_index=True)

    STANDARD = 0
    SLICED = 1
    STRATEGY_CHOICES = (
        (STANDARD, "Standard"),
        (SLICED, "Sliced"),
    )
    strategy = models.IntegerField(choices=STRATEGY_CHOICES, null=True, blank=True)
    label = models.CharField(max_length=255, null=True, blank=True)
    slices = models.IntegerField(null=True, blank=True)
    target_hg_push_ids = models.JSONField(default=list)
    scanned_push_count = models.IntegerField(default=0)  # Standard: Depth size, Sliced: Gap Size

    PENDING = 0
    SYNCED = 1
    FAILED = 2
    STATUSES = (
        (PENDING, "Pending"),
        (SYNCED, "Synced"),
        (FAILED, "Failed"),
    )
    status = models.IntegerField(choices=STATUSES, default=PENDING)
    created = models.DateTimeField(auto_now_add=True)
    last_updated = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "backfill_request"


class BackfilledPush(models.Model):
    backfill_request = models.ForeignKey(
        BackfillRequest, on_delete=models.CASCADE, related_name="backfilled_pushes"
    )
    # The push where the backfill job was created on
    push = models.ForeignKey(Push, on_delete=models.CASCADE, related_name="+")
    # Symbol: D (Decision)
    decision_task_id = models.CharField(max_length=255)
    # Symbol: backfill-task (Decision)
    action_task_id = models.CharField(max_length=255, null=True, blank=True, default=None)
    # Job created by the backfill-task
    job = models.ForeignKey(
        Job, null=True, blank=True, on_delete=models.SET_NULL, related_name="backfilled_pushes"
    )

    PENDING = 0
    CREATED = 1
    SKIPPED = 2  # If the target push already has the same test job, the trigger is skipped
    FAILED = 3
    STATUSES = (
        (PENDING, "Pending"),
        (CREATED, "Created"),
        (SKIPPED, "Skipped"),
        (FAILED, "Failed"),
    )
    status = models.IntegerField(choices=STATUSES, default=PENDING)
    created = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "backfilled_push"
        unique_together = [("backfill_request", "push")]
