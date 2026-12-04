import decimal

from django.contrib.auth.models import User
from django.core.cache import cache
from django.core.exceptions import ObjectDoesNotExist
from django.db import transaction
from rest_framework import exceptions, serializers

from treeherder.model.models import Job, Repository, TaskclusterMetadata
from treeherder.perf.alerts import get_detection_methods, get_ttest_confidence_level
from treeherder.perf.models import (
    BackfillRecord,
    IssueTracker,
    PerformanceAlert,
    PerformanceAlertSummary,
    PerformanceBugTemplate,
    PerformanceDatum,
    PerformanceFramework,
    PerformanceSignature,
    PerformanceTag,
    Push,
)
from treeherder.webapp.api.utils import FIVE_DAYS, to_timestamp


def get_tc_metadata(alert, push):
    datum = PerformanceDatum.objects.filter(
        signature=alert.series_signature,
        repository=alert.series_signature.repository,
        push=push,
    ).first()
    if datum:
        metadata = TaskclusterMetadata.objects.get(job=datum.job)
        return {
            "task_id": metadata.task_id,
            "retry_id": metadata.retry_id,
        }
    else:
        return {}


def check_related_summary_compatibility(summary, related_summary, status):
    if not related_summary:
        return
    if (
        status != PerformanceAlert.DOWNSTREAM
        and summary.repository_id != related_summary.repository_id
    ):
        raise exceptions.ValidationError(
            f"New summary's repository ({related_summary.repository}) does not match existing "
            f"summary's repository ({summary.repository})"
        )
    if summary.framework_id != related_summary.framework_id:
        raise exceptions.ValidationError(
            f"New summary's framework ({related_summary.framework}) does not match existing "
            f"summary's framework ({summary.framework})"
        )


class OptionalBooleanField(serializers.BooleanField):
    def __init__(self, *args, **kwargs):
        kwargs["default"] = False
        super().__init__(*args, **kwargs)


class PerformanceDecimalField(serializers.DecimalField):
    def __init__(self, *args, **kwargs):
        kwargs["max_digits"] = 20
        kwargs["decimal_places"] = 2
        kwargs["coerce_to_string"] = False
        kwargs["allow_null"] = True
        super().__init__(*args, **kwargs)


class PerfCompareDecimalField(serializers.DecimalField):
    def __init__(self, *args, **kwargs):
        kwargs["max_digits"] = None
        kwargs["decimal_places"] = 2
        kwargs["coerce_to_string"] = False
        super().__init__(*args, **kwargs)


class TimestampField(serializers.Field):
    def to_representation(self, value):
        return to_timestamp(value.time)


class WordsField(serializers.CharField):
    def to_representation(self, obj):
        # if string's value is blank, just return nothing
        if isinstance(obj, str):
            return obj.split(" ")
        return []


class RepositoryScopedRevisionField(serializers.SlugRelatedField):
    def get_queryset(self):
        queryset = super().get_queryset()
        repository_id = getattr(self.root.instance, "repository_id", None)
        if repository_id is not None:
            queryset = queryset.filter(repository_id=repository_id)
        return queryset


class BackfillRecordSerializer(serializers.Serializer):
    context = serializers.JSONField()
    status = serializers.IntegerField()
    total_actions_triggered = serializers.IntegerField()
    total_backfills_failed = serializers.IntegerField()
    total_backfills_successful = serializers.IntegerField()
    total_backfills_in_progress = serializers.IntegerField()
    in_progress = serializers.SerializerMethodField()

    def get_in_progress(self, record):
        return record.is_backfill_in_progress()

    def to_representation(self, instance):
        # detected_push_id / detected_push_revision are injected here rather than
        # declared as serializer fields, so they won't show up in DRF's generated
        # schema or the browsable API's form — they only appear in the JSON output.
        data = super().to_representation(instance)

        detected = instance.get_latest_detected_push()
        data["detected_push_id"] = detected["detected_push_id"] if detected else None
        data["detected_push_revision"] = detected["detected_push_revision"] if detected else None
        failed_jobs_map = self.context.get("failed_backfill_jobs_map")
        if failed_jobs_map is not None:
            data["failed_jobs_count"] = failed_jobs_map.get(instance.alert_id, 0)
        else:
            data["failed_jobs_count"] = instance.get_failed_backfill_jobs_count()
        data["needs_bisection"] = bool(instance.needs_bisection)

        return data

    class Meta:
        model = BackfillRecord
        fields = (
            "alert",
            "context",
            "status",
            "total_actions_triggered",
            "total_backfills_failed",
            "total_backfills_successful",
            "total_backfills_in_progress",
        )


class PerformanceFrameworkSerializer(serializers.ModelSerializer):
    class Meta:
        model = PerformanceFramework
        fields = ["id", "name"]


class PerformanceSignatureSerializer(serializers.ModelSerializer):
    option_collection_hash = serializers.SlugRelatedField(
        read_only=True, slug_field="option_collection_hash", source="option_collection"
    )

    machine_platform = serializers.SlugRelatedField(
        read_only=True, slug_field="platform", source="platform"
    )

    tags = WordsField(read_only=True, allow_blank=True)
    extra_options = WordsField(read_only=True, allow_blank=True)
    measurement_unit = serializers.CharField(read_only=True)
    suite_public_name = serializers.CharField(read_only=True, required=False)
    test_public_name = serializers.CharField(read_only=True, required=False)

    class Meta:
        model = PerformanceSignature
        fields = [
            "id",
            "framework_id",
            "signature_hash",
            "machine_platform",
            "suite",
            "test",
            "lower_is_better",
            "has_subtests",
            "option_collection_hash",
            "tags",
            "extra_options",
            "measurement_unit",
            "suite_public_name",
            "test_public_name",
        ]


class PerformanceAlertBulkUpdateSerializer(serializers.Serializer):
    alert_ids = serializers.ListField(child=serializers.IntegerField(), allow_empty=False)
    status = serializers.ChoiceField(choices=PerformanceAlert.STATUSES, required=False)
    related_summary_id = serializers.PrimaryKeyRelatedField(
        source="related_summary",
        queryset=PerformanceAlertSummary.objects.all(),
        allow_null=True,
        required=False,
    )

    def validate(self, attrs):
        if not attrs.keys() & {"status", "related_summary"}:
            raise serializers.ValidationError(
                "Nothing to update, send status or related_summary_id"
            )
        return attrs


class PerformanceAlertSerializer(serializers.ModelSerializer):
    series_signature = PerformanceSignatureSerializer(read_only=True)
    taskcluster_metadata = serializers.SerializerMethodField()
    prev_taskcluster_metadata = serializers.SerializerMethodField()
    profile_url = serializers.SerializerMethodField()
    prev_profile_url = serializers.SerializerMethodField()
    summary_id = serializers.SlugRelatedField(
        slug_field="id",
        source="summary",
        required=False,
        queryset=PerformanceAlertSummary.objects.all(),
    )
    related_summary_id = serializers.SlugRelatedField(
        slug_field="id",
        source="related_summary",
        allow_null=True,
        required=False,
        queryset=PerformanceAlertSummary.objects.all(),
    )
    classifier = serializers.SlugRelatedField(
        slug_field="username", allow_null=True, required=False, queryset=User.objects.all()
    )
    classifier_email = serializers.SerializerMethodField()
    backfill_record = BackfillRecordSerializer(read_only=True, allow_null=True)
    side_by_side_available = serializers.SerializerMethodField()

    # Force `is_regression` to be an optional field, even when using PUT, since in
    # Django 2.1 BooleanField no longer has an implicit `blank=True` on the model.
    # TODO: Switch to using PATCH instead in the UI and the API tests.
    is_regression = serializers.BooleanField(required=False)

    # express quantities in terms of decimals to save space
    amount_abs = PerformanceDecimalField(read_only=True)
    amount_pct = PerformanceDecimalField(read_only=True)
    t_value = PerformanceDecimalField(read_only=True)
    # Not rounded since its scale depends on the detection method (e.g. p-values)
    confidence = serializers.FloatField(read_only=True)
    confidence_level = serializers.SerializerMethodField()
    detection_methods = serializers.SerializerMethodField()
    prev_value = PerformanceDecimalField(read_only=True)
    new_value = PerformanceDecimalField(read_only=True)
    noise_profile = serializers.CharField(read_only=True)
    severity = serializers.ReadOnlyField()

    @transaction.atomic
    def update(self, instance, validated_data):
        # ensure the related summary, if set, has the same repository and
        # framework as the original summary
        related_summary = validated_data.get("related_summary")
        if related_summary:
            check_related_summary_compatibility(
                instance.summary, related_summary, validated_data.get("status", instance.status)
            )

            status = validated_data.get("status")
            if status and status in PerformanceAlert.RELATIONAL_STATUS_IDS:
                # we've caught a downstream/reassignment: timestamp it
                related_summary.timestamp_first_triage().save()

        instance.timestamp_first_triage()

        return super().update(instance, validated_data)

    def get_taskcluster_metadata(self, alert):
        try:
            tc_metadata_map = self.context.get("tc_metadata_map")
            if tc_metadata_map is not None:
                key = (alert.series_signature_id, alert.summary.push_id)
                metadata = tc_metadata_map.get(key, {})
                if metadata:
                    cache.set("tc_root_url", alert.summary.repository.tc_root_url, FIVE_DAYS)
                return metadata
            taskcluster_metadata = get_tc_metadata(alert, alert.summary.push)
            cache.set("tc_root_url", alert.summary.repository.tc_root_url, FIVE_DAYS)
            return taskcluster_metadata
        except ObjectDoesNotExist:
            return {}

    def get_prev_taskcluster_metadata(self, alert):
        try:
            tc_metadata_map = self.context.get("tc_metadata_map")
            if tc_metadata_map is not None:
                key = (alert.series_signature_id, alert.summary.prev_push_id)
                metadata = tc_metadata_map.get(key, {})
                if metadata:
                    cache.set("prev_task_metadata", metadata, FIVE_DAYS)
                return metadata
            taskcluster_metadata = get_tc_metadata(alert, alert.summary.prev_push)
            cache.set("prev_task_metadata", taskcluster_metadata, FIVE_DAYS)
            return taskcluster_metadata
        except ObjectDoesNotExist:
            return {}

    def get_profile_url(self, alert):
        return None

    def get_prev_profile_url(self, alert):
        return None

    def get_confidence_level(self, alert):
        # Alerts from before the level was stored only have the T-Test's t-value
        if alert.confidence_level or alert.manually_created or alert.t_value is None:
            return alert.confidence_level
        return get_ttest_confidence_level(alert.t_value)

    def get_detection_methods(self, alert):
        # The first method is the one that created the alert, and the values
        # in the alert
        return get_detection_methods(alert)

    def get_classifier_email(self, performance_alert):
        return getattr(performance_alert.classifier, "email", None)

    def get_side_by_side_available(self, alert):
        # Whether a successful side-by-side job for this alert's platform + suite
        # exists on its summary's culprit (regression) push. side-by-side jobs are
        # identified by their job type symbol ("side-by-side-*"), and their job
        # type name encodes the compared platform and suite, which is how we match
        # a job to a specific alert. The frontend uses this to show the link.
        sxs_map = self.context.get("sxs_availability_map")
        if sxs_map is not None:
            return sxs_map.get(alert.id, False)
        summary = alert.summary
        platform = alert.series_signature.platform.platform.lower()
        suite = alert.series_signature.suite.lower()
        names = Job.objects.filter(
            repository_id=summary.repository_id,
            push_id=summary.push_id,
            job_type__symbol__icontains="side-by-side",
            result="success",
        ).values_list("job_type__name", flat=True)
        return any(platform in name.lower() and suite in name.lower() for name in names)

    class Meta:
        model = PerformanceAlert
        fields = [
            "id",
            "status",
            "series_signature",
            "taskcluster_metadata",
            "prev_taskcluster_metadata",
            "profile_url",
            "prev_profile_url",
            "is_regression",
            "prev_value",
            "new_value",
            "t_value",
            "confidence",
            "confidence_level",
            "detection_methods",
            "amount_abs",
            "amount_pct",
            "summary_id",
            "related_summary_id",
            "manually_created",
            "classifier",
            "starred",
            "classifier_email",
            "backfill_record",
            "side_by_side_available",
            "noise_profile",
            "severity",
        ]


class PerformanceTagSerializer(serializers.ModelSerializer):
    name = serializers.CharField(read_only=True)

    class Meta:
        model = PerformanceTag
        fields = ["id", "name"]


class PerformanceAlertSummarySerializer(serializers.ModelSerializer):
    alerts = PerformanceAlertSerializer(many=True, read_only=True)
    related_alerts = PerformanceAlertSerializer(many=True, read_only=True)
    performance_tags = serializers.SlugRelatedField(
        many=True, required=False, slug_field="name", queryset=PerformanceTag.objects.all()
    )
    repository = serializers.SlugRelatedField(read_only=True, slug_field="name")
    framework = serializers.SlugRelatedField(read_only=True, slug_field="id")
    revision = RepositoryScopedRevisionField(
        read_only=False,
        slug_field="revision",
        source="push",
        required=False,
        queryset=Push.objects.all(),
    )
    original_revision = serializers.SlugRelatedField(
        read_only=True, slug_field="revision", source="original_push"
    )
    push_timestamp = TimestampField(source="push", read_only=True)
    prev_push_revision = RepositoryScopedRevisionField(
        read_only=False,
        slug_field="revision",
        source="prev_push",
        required=False,
        queryset=Push.objects.all(),
    )
    original_prev_push_revision = serializers.SlugRelatedField(
        read_only=True, slug_field="revision", source="original_prev_push"
    )
    assignee_username = serializers.SlugRelatedField(
        slug_field="username",
        source="assignee",
        allow_null=True,
        required=False,
        queryset=User.objects.all(),
    )
    assignee_email = serializers.SerializerMethodField()
    duplicated_summaries = serializers.SerializerMethodField()
    change_type = serializers.SerializerMethodField()
    # marking these fields as readonly, the user should not be modifying them
    # (after the item is first created, where we don't use this serializer
    # class)
    prev_push_id = serializers.ReadOnlyField()
    push_id = serializers.ReadOnlyField()
    created = serializers.ReadOnlyField()
    first_triaged = serializers.ReadOnlyField()
    triage_due_date = serializers.ReadOnlyField()
    bug_due_date = serializers.ReadOnlyField()
    severity = serializers.ReadOnlyField()
    monitored_alerts = serializers.BooleanField(required=False)

    def validate_status(self, status):
        if status == PerformanceAlertSummary.RESOLVED:
            raise serializers.ValidationError("Set a resolution to resolve an alert summary.")
        return status

    def validate(self, data):
        if data.get("resolution") and "status" in data:
            raise serializers.ValidationError(
                "A resolved alert summary can't be set as new or assigned."
            )

        # the status is recomputed from the alerts, which would undo this resolution
        if (
            data.get("resolution")
            and self.instance.alerts.filter(status=PerformanceAlert.UNTRIAGED).exists()
        ):
            raise serializers.ValidationError(
                "Triage all alerts before resolving the alert summary."
            )

        if "push" in data and "prev_push" not in data:
            push = data["push"]
            data["prev_push"] = (
                Push.objects.filter(repository_id=push.repository_id, time__lt=push.time)
                .order_by("-time")
                .first()
            )

        push = data.get("push", self.instance.push)
        prev_push = data.get("prev_push", self.instance.prev_push)
        if push.revision == prev_push.revision:
            raise serializers.ValidationError("From and To revisions should be distinct.")

        if "push" in data or "prev_push" in data:
            existing = PerformanceAlertSummary.objects.filter(
                repository_id=self.instance.repository_id,
                framework_id=self.instance.framework_id,
                sheriffed=self.instance.sheriffed,
                push=push,
                prev_push=prev_push,
            ).exclude(id=self.instance.id)
            existing = existing.first()
            if existing:
                raise serializers.ValidationError(
                    f"Alert summary #{existing.id} already uses these revisions, "
                    "reassign the alerts to it instead."
                )
        return data

    def update(self, instance, validated_data):
        instance.timestamp_first_triage()
        self._update_status(instance, validated_data)
        return super().update(instance, validated_data)

    @staticmethod
    def _update_status(instance, validated_data):
        if "status" in validated_data:
            # an explicit new/assigned reopens the summary
            validated_data.setdefault("resolution", None)
            return

        resolution_changed = "resolution" in validated_data
        assignee_changed = (
            "assignee" in validated_data and validated_data["assignee"] != instance.assignee
        )
        if not (resolution_changed or assignee_changed):
            return

        resolution = validated_data.get("resolution", instance.resolution)
        assignee = validated_data.get("assignee", instance.assignee)
        if resolution:
            validated_data["status"] = PerformanceAlertSummary.RESOLVED
        elif assignee:
            validated_data["status"] = PerformanceAlertSummary.ASSIGNED
        else:
            validated_data["status"] = PerformanceAlertSummary.NEW

    def get_assignee_email(self, performance_alert_summary):
        return getattr(performance_alert_summary.assignee, "email", None)

    def get_change_type(self, performance_alert_summary):
        return getattr(performance_alert_summary, "change_type", None)

    def get_duplicated_summaries(self, performance_alert_summary):
        duplicated_summaries_map = self.context.get("duplicated_summaries_map")
        if duplicated_summaries_map is not None:
            key = (performance_alert_summary.push_id, performance_alert_summary.framework_id)
            return [
                summary
                for summary in duplicated_summaries_map.get(key, [])
                if summary["id"] != performance_alert_summary.id
            ]
        return list(
            PerformanceAlertSummary.objects.filter(
                push=performance_alert_summary.push, framework=performance_alert_summary.framework
            )
            .exclude(id=performance_alert_summary.id)
            .values("id", "status")
        )

    class Meta:
        model = PerformanceAlertSummary
        fields = [
            "id",
            "push_id",
            "prev_push_id",
            "original_revision",
            "created",
            "first_triaged",
            "triage_due_date",
            "repository",
            "framework",
            "alerts",
            "related_alerts",
            "status",
            "bug_number",
            "bug_resolution",
            "resolution",
            "bug_due_date",
            "bug_updated",
            "severity",
            "change_type",
            "issue_tracker",
            "notes",
            "revision",
            "push_timestamp",
            "prev_push_revision",
            "original_prev_push_revision",
            "assignee_username",
            "assignee_email",
            "performance_tags",
            "duplicated_summaries",
            "monitored_alerts",
        ]


class PerformanceBugTemplateSerializer(serializers.ModelSerializer):
    framework = serializers.SlugRelatedField(read_only=True, slug_field="id")

    class Meta:
        model = PerformanceBugTemplate
        fields = [
            "framework",
            "keywords",
            "status_whiteboard",
            "default_component",
            "default_product",
            "cc_list",
            "text",
            "critical_text",
            "no_action_required_text",
        ]


class IssueTrackerSerializer(serializers.ModelSerializer):
    text = serializers.CharField(read_only=True, source="name")
    issue_tracker_url = serializers.URLField(read_only=True, source="task_base_url")

    class Meta:
        model = IssueTracker
        fields = ["id", "text", "issue_tracker_url"]


class PerformanceQueryParamsSerializer(serializers.Serializer):
    startday = serializers.DateTimeField(required=False, allow_null=True, default=None)
    endday = serializers.DateTimeField(required=False, allow_null=True, default=None)
    revision = serializers.CharField(required=False, allow_null=True, default=None)
    repository = serializers.CharField()
    framework = serializers.ListField(required=False, child=serializers.IntegerField(), default=[])
    interval = serializers.IntegerField(required=False, allow_null=True, default=None)
    parent_signature = serializers.CharField(required=False, allow_null=True, default=None)
    signature = serializers.CharField(required=False, allow_null=True, default=None)
    no_subtests = serializers.BooleanField(required=False)
    all_data = OptionalBooleanField()
    replicates = OptionalBooleanField()
    no_retriggers = OptionalBooleanField()
    include_missing_data = OptionalBooleanField()

    def validate(self, data):
        if (
            data["revision"] is None
            and data["interval"] is None
            and (data["startday"] is None or data["endday"] is None)
        ):
            raise serializers.ValidationError(
                "Required: revision, startday and endday or interval."
            )

        if data["include_missing_data"] and not data["all_data"]:
            raise serializers.ValidationError("include_missing_data requires all_data=true.")

        return data

    def validate_repository(self, repository):
        try:
            Repository.objects.get(name=repository)

        except ObjectDoesNotExist:
            raise serializers.ValidationError(f"{repository} does not exist.")

        return repository


class PerformanceDatumSerializer(serializers.ModelSerializer):
    revision = serializers.CharField(source="push__revision")
    submit_time = serializers.DateTimeField(
        required=False, allow_null=True, default=None, source="job__submit_time"
    )
    machine_name = serializers.CharField(
        required=False, allow_null=True, default=None, source="job__machine__name"
    )

    class Meta:
        model = PerformanceDatum
        fields = [
            "job_id",
            "id",
            "value",
            "push_timestamp",
            "push_id",
            "revision",
            "submit_time",
            "machine_name",
        ]


class PerformanceSummarySerializer(serializers.ModelSerializer):
    platform = serializers.CharField(source="platform__platform")
    values = serializers.ListField(
        child=serializers.DecimalField(
            rounding=decimal.ROUND_HALF_EVEN,
            decimal_places=2,
            max_digits=None,
            coerce_to_string=False,
        ),
        default=[],
    )
    submit_times = serializers.ListField(child=serializers.DateTimeField(), default=[])
    name = serializers.SerializerMethodField()
    suite = serializers.CharField()
    parent_signature = serializers.IntegerField(source="parent_signature_id")
    signature_id = serializers.IntegerField(source="id")
    job_ids = serializers.ListField(child=serializers.IntegerField(), default=[])
    data = PerformanceDatumSerializer(read_only=True, many=True, default=[])
    repository_name = serializers.CharField()
    missing_data = serializers.ListField(child=serializers.DictField(), required=False)

    class Meta:
        model = PerformanceSignature
        fields = [
            "signature_id",
            "framework_id",
            "signature_hash",
            "platform",
            "test",
            "suite",
            "lower_is_better",
            "has_subtests",
            "tags",
            "values",
            "name",
            "parent_signature",
            "job_ids",
            "repository_name",
            "repository_id",
            "data",
            "measurement_unit",
            "application",
            "should_alert",
            "alert_change_type",
            "alert_threshold",
            "submit_times",
            "missing_data",
        ]

    def get_name(self, value):
        test = value["test"]
        suite = value["suite"]
        test_suite = suite if test == "" or test == suite else f"{suite} {test}"
        return "{} {} {}".format(test_suite, value["option_name"], value["extra_options"])


class PerfAlertSummaryTasksQueryParamSerializer(serializers.Serializer):
    id = serializers.IntegerField()

    def validate(self, data):
        try:
            PerformanceAlertSummary.objects.get(id=data["id"])
        except PerformanceAlertSummary.DoesNotExist:
            raise serializers.ValidationError(
                {"message": "PerformanceAlertSummary does not exist."}
            )

        return data


class PerformanceAlertSummaryTasksSerializer(serializers.Serializer):
    id = serializers.IntegerField()
    tasks = serializers.ListField(child=serializers.CharField(), default=[])


class PerfCompareResultsQueryParamsSerializer(serializers.Serializer):
    base_revision = serializers.CharField(required=False, allow_null=True, default=None)
    new_revision = serializers.CharField()
    base_repository = serializers.CharField()
    new_repository = serializers.CharField()
    framework = serializers.IntegerField(required=False, allow_null=True, default=None)
    interval = serializers.IntegerField(required=False, allow_null=True, default=None)
    no_subtests = serializers.BooleanField(required=False)
    base_parent_signature = serializers.CharField(required=False, allow_null=True, default=None)
    new_parent_signature = serializers.CharField(required=False, allow_null=True, default=None)
    replicates = serializers.BooleanField(required=False)
    test_version = serializers.CharField(required=False, default="student-t")
    number_of_data_points = serializers.IntegerField(
        required=False, allow_null=True, default=None, min_value=1
    )

    def validate_base_parent_signature(self, value):
        if value == "null":
            return None
        return value

    def validate_new_parent_signature(self, value):
        if value == "null":
            return None
        return value

    def validate(self, data):
        if data["base_revision"] is None and data["interval"] is None:
            raise serializers.ValidationError("Field required: interval.")

        try:
            Repository.objects.get(name=data["base_repository"])
            Repository.objects.get(name=data["new_repository"])
        except ObjectDoesNotExist:
            raise serializers.ValidationError(
                "{} or {} does not exist.".format(data["base_repository"], data["new_repository"])
            )

        return data


class PerfCompareAlertSerializer(serializers.Serializer):
    id = serializers.IntegerField()
    summary_id = serializers.IntegerField()


class PerfCompareResultsSerializer(serializers.ModelSerializer):
    base_rev = serializers.CharField()
    new_rev = serializers.CharField()
    base_app = serializers.CharField(
        max_length=10,
        default="",
    )
    new_app = serializers.CharField(
        max_length=10,
        default="",
    )
    is_complete = serializers.BooleanField()
    platform = serializers.CharField()
    header_name = serializers.CharField()
    base_repository_name = serializers.CharField()
    new_repository_name = serializers.CharField()
    base_measurement_unit = serializers.CharField(default="")
    new_measurement_unit = serializers.CharField(default="")
    base_retriggerable_job_ids = serializers.ListField(child=serializers.IntegerField(), default=[])
    new_retriggerable_job_ids = serializers.ListField(child=serializers.IntegerField(), default=[])
    option_name = serializers.CharField()
    base_runs = serializers.ListField(
        child=PerfCompareDecimalField(),
        default=[],
    )
    new_runs = serializers.ListField(
        child=PerfCompareDecimalField(),
        default=[],
    )
    base_runs_replicates = serializers.ListField(
        child=PerfCompareDecimalField(),
        default=[],
    )
    new_runs_replicates = serializers.ListField(
        child=PerfCompareDecimalField(),
        default=[],
    )
    base_avg_value = PerfCompareDecimalField()
    new_avg_value = PerfCompareDecimalField()
    base_median_value = PerfCompareDecimalField()
    new_median_value = PerfCompareDecimalField()
    base_stddev = PerfCompareDecimalField()
    new_stddev = PerfCompareDecimalField()
    base_stddev_pct = PerfCompareDecimalField()
    new_stddev_pct = PerfCompareDecimalField()
    confidence = PerfCompareDecimalField()
    confidence_text = serializers.CharField()
    delta_value = PerfCompareDecimalField()
    delta_percentage = PerfCompareDecimalField()
    magnitude = PerfCompareDecimalField()
    new_is_better = OptionalBooleanField()
    lower_is_better = OptionalBooleanField()
    is_confident = OptionalBooleanField()
    more_runs_are_needed = OptionalBooleanField()
    noise_metric = OptionalBooleanField(default=False)
    graphs_link = serializers.CharField()
    is_improvement = serializers.BooleanField(required=False)
    is_regression = serializers.BooleanField(required=False)
    is_meaningful = serializers.BooleanField(required=False)
    base_parent_signature = serializers.IntegerField()
    new_parent_signature = serializers.IntegerField()
    base_signature_id = serializers.IntegerField()
    new_signature_id = serializers.IntegerField()
    alerts = PerfCompareAlertSerializer(many=True, default=list)
    has_subtests = serializers.BooleanField()

    class Meta:
        model = PerformanceSignature
        fields = [
            "base_rev",
            "new_rev",
            "base_app",
            "new_app",
            "framework_id",
            "platform",
            "suite",
            "header_name",
            "base_repository_name",
            "new_repository_name",
            "is_complete",
            "base_measurement_unit",
            "new_measurement_unit",
            "base_retriggerable_job_ids",
            "new_retriggerable_job_ids",
            "base_runs",
            "new_runs",
            "base_runs_replicates",
            "new_runs_replicates",
            "base_avg_value",
            "new_avg_value",
            "base_median_value",
            "new_median_value",
            "test",
            "option_name",
            "extra_options",
            "base_stddev",
            "new_stddev",
            "base_stddev_pct",
            "new_stddev_pct",
            "confidence",
            "confidence_text",
            "graphs_link",
            "delta_value",
            "delta_percentage",
            "magnitude",
            "new_is_better",
            "lower_is_better",
            "is_confident",
            "more_runs_are_needed",
            "noise_metric",
            "is_improvement",
            "is_regression",
            "is_meaningful",
            "base_parent_signature",
            "new_parent_signature",
            "base_signature_id",
            "new_signature_id",
            "alerts",
            "has_subtests",
        ]


class StandardStatsSerializer(serializers.Serializer):
    min = PerfCompareDecimalField()
    max = PerfCompareDecimalField()
    mean = PerfCompareDecimalField()
    median = PerfCompareDecimalField()
    stddev = PerfCompareDecimalField()
    variance = PerfCompareDecimalField()


class StatisticsTestSerializer(serializers.Serializer):
    pvalue = PerfCompareDecimalField(required=False)
    interpretation = serializers.CharField(required=False)


class CLESSerializer(serializers.Serializer):
    cles = PerfCompareDecimalField(required=False)
    cles_direction = serializers.CharField(default="")
    mann_whitney_u_cles = serializers.CharField(default="")


class PerfCompareResultsSerializerV2(serializers.ModelSerializer):
    base_rev = serializers.CharField()
    new_rev = serializers.CharField()
    base_app = serializers.CharField(
        max_length=10,
        default="",
    )
    new_app = serializers.CharField(
        max_length=10,
        default="",
    )
    platform = serializers.CharField()
    header_name = serializers.CharField()
    base_repository_name = serializers.CharField()
    new_repository_name = serializers.CharField()
    base_measurement_unit = serializers.CharField(default="")
    new_measurement_unit = serializers.CharField(default="")
    base_retriggerable_job_ids = serializers.ListField(child=serializers.IntegerField(), default=[])
    new_retriggerable_job_ids = serializers.ListField(child=serializers.IntegerField(), default=[])
    option_name = serializers.CharField()
    base_runs = serializers.ListField(
        child=PerfCompareDecimalField(),
        default=[],
    )
    new_runs = serializers.ListField(
        child=PerfCompareDecimalField(),
        default=[],
    )
    base_runs_replicates = serializers.ListField(
        child=PerfCompareDecimalField(),
        default=[],
    )
    new_runs_replicates = serializers.ListField(
        child=PerfCompareDecimalField(),
        default=[],
    )
    base_standard_stats = StandardStatsSerializer(many=False)
    new_standard_stats = StandardStatsSerializer(many=False)
    lower_is_better = OptionalBooleanField()
    graphs_link = serializers.CharField()
    base_parent_signature = serializers.IntegerField()
    new_parent_signature = serializers.IntegerField()
    base_signature_id = serializers.IntegerField()
    new_signature_id = serializers.IntegerField()
    alerts = PerfCompareAlertSerializer(many=True, default=list)
    has_subtests = serializers.BooleanField()
    shapiro_wilk_test_base = StatisticsTestSerializer(many=False, default=None)
    shapiro_wilk_test_new = StatisticsTestSerializer(many=False, default=None)
    shapiro_wilk_warnings = serializers.ListField(
        child=serializers.CharField(default=""),
        default=[],
    )
    ks_test = StatisticsTestSerializer(many=False)
    ks_warning = serializers.CharField(required=False)
    mann_whitney_test = StatisticsTestSerializer(many=False)
    cliffs_delta = PerfCompareDecimalField(required=False)
    cliffs_interpretation = serializers.CharField(default="")
    direction_of_change = serializers.CharField(default="")
    cles = CLESSerializer(many=False, default=None)

    class Meta:
        model = PerformanceSignature
        fields = [
            "base_rev",
            "new_rev",
            "base_app",
            "new_app",
            "framework_id",
            "platform",
            "suite",
            "header_name",
            "base_repository_name",
            "new_repository_name",
            "base_measurement_unit",
            "new_measurement_unit",
            "base_retriggerable_job_ids",
            "new_retriggerable_job_ids",
            "base_runs",
            "new_runs",
            "base_runs_replicates",
            "new_runs_replicates",
            "test",
            "option_name",
            "extra_options",
            "graphs_link",
            "lower_is_better",
            "direction_of_change",
            "base_parent_signature",
            "new_parent_signature",
            "base_signature_id",
            "new_signature_id",
            "alerts",
            "has_subtests",
            "base_standard_stats",
            "new_standard_stats",
            "ks_test",
            "ks_warning",
            "shapiro_wilk_test_base",
            "shapiro_wilk_test_new",
            "shapiro_wilk_warnings",
            "mann_whitney_test",
            "cliffs_delta",
            "cliffs_interpretation",
            "cles",
        ]


class TestSuiteHealthParamsSerializer(serializers.Serializer):
    framework = serializers.CharField(default=None)


class CommaSeparatedField(serializers.Field):
    def to_representation(self, value):
        return value.split(",")


class TestSuiteHealthSerializer(serializers.Serializer):
    test = serializers.CharField()
    suite = serializers.CharField()
    platforms = CommaSeparatedField()
    repositories = CommaSeparatedField()
    total_alerts = serializers.IntegerField()
    total_regressions = serializers.IntegerField()
    total_untriaged = serializers.IntegerField()
