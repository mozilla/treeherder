import datetime
import hashlib
import json
import logging
import multiprocessing
import time
import warnings
from collections import defaultdict
from collections.abc import Iterable, Iterator, MutableSequence, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, NoReturn
from urllib.parse import urlencode

import django_filters
import numpy as np
import orjson
import requests
from cliffs_delta import cliffs_delta
from django.conf import settings
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import transaction
from django.db.models import (
    Case,
    CharField,
    Count,
    Exists,
    F,
    OuterRef,
    Q,
    QuerySet,
    Subquery,
    Value,
    When,
    Window,
)
from django.db.models.functions import Concat, RowNumber
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from rest_framework import (
    exceptions,
    filters,
    generics,
    pagination,
    serializers,
    viewsets,
)
from rest_framework.decorators import action
from rest_framework.renderers import JSONRenderer
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.status import HTTP_400_BAD_REQUEST
from rest_framework.utils.encoders import JSONEncoder

from treeherder.etl.common import to_timestamp
from treeherder.model import models
from treeherder.perf import stats
from treeherder.perf.alerts import AlertProperties, get_alert_properties
from treeherder.perf.models import (
    BackfillRecord,
    CulpritAnalysis,
    IssueTracker,
    OptionCollection,
    PerfCompareMwuCache,
    PerformanceAlert,
    PerformanceAlertSummary,
    PerformanceBugTemplate,
    PerformanceDatum,
    PerformanceFramework,
    PerformanceSignature,
    PerformanceTag,
)
from treeherder.webapp.api import perfcompare_utils
from treeherder.webapp.api.performance_serializers import OptionalBooleanField
from treeherder.webapp.api.permissions import IsStaffOrReadOnly

from .exceptions import InsufficientAlertCreationData
from .performance_serializers import (
    CulpritAnalysisSerializer,
    IssueTrackerSerializer,
    PerfAlertSummaryTasksQueryParamSerializer,
    PerfCompareResultsQueryParamsSerializer,
    PerfCompareResultsSerializer,
    PerfCompareResultsSerializerV2,
    PerformanceAlertBulkUpdateSerializer,
    PerformanceAlertSerializer,
    PerformanceAlertSummarySerializer,
    PerformanceAlertSummaryTasksSerializer,
    PerformanceBugTemplateSerializer,
    PerformanceFrameworkSerializer,
    PerformanceQueryParamsSerializer,
    PerformanceSummarySerializer,
    PerformanceTagSerializer,
    TestSuiteHealthParamsSerializer,
    TestSuiteHealthSerializer,
    check_related_summary_compatibility,
)
from .utils import SHERIFFED_FRAMEWORKS, GroupConcat, get_profile_artifact_url

logger = logging.getLogger(__name__)

_drf_json_encoder = JSONEncoder()


class ORJSONRenderer(JSONRenderer):
    """Serialize responses with orjson while preserving DRF's JSON encoding semantics."""

    @staticmethod
    def default(obj: Any) -> Any:
        return _drf_json_encoder.default(obj)

    def render(self, data, accepted_media_type=None, renderer_context=None) -> bytes:
        if data is None:
            return b""
        return orjson.dumps(
            data,
            default=self.default,
            # OPT_NON_STR_KEYS: several perf endpoints return dicts keyed by int
            # (e.g. performance/signatures). orjson raises on non-str keys unless
            # this is set, unlike stdlib json which coerces keys to strings.
            option=orjson.OPT_NON_STR_KEYS,
        )


class PerformanceSignatureViewSet(viewsets.ViewSet):
    renderer_classes = [ORJSONRenderer]

    def list(self, request: Request, project: str) -> Response:
        repository = models.Repository.objects.get(name=project)

        signature_data = PerformanceSignature.objects.filter(repository=repository).select_related(
            "parent_signature__signature_hash", "option_collection", "platform"
        )

        parent_signature_hashes = request.query_params.getlist("parent_signature")
        if parent_signature_hashes:
            parent_signatures = PerformanceSignature.objects.filter(
                repository=repository, signature_hash__in=parent_signature_hashes
            )
            signature_data = signature_data.filter(parent_signature__in=parent_signatures)

        if not int(request.query_params.get("subtests", True)):
            signature_data = signature_data.filter(parent_signature__isnull=True)

        signature_ids = request.query_params.getlist("id")
        if signature_ids:
            try:
                signature_data = signature_data.filter(id__in=map(int, signature_ids))
            except ValueError:
                return Response(
                    {"message": "One or more id values invalid (must be integer)"},
                    status=HTTP_400_BAD_REQUEST,
                )

        signature_hashes = request.query_params.getlist("signature")
        if signature_hashes:
            signature_data = signature_data.filter(signature_hash__in=signature_hashes)

        frameworks = request.query_params.getlist("framework")
        if frameworks:
            signature_data = signature_data.filter(framework__in=frameworks)

        interval = request.query_params.get("interval")
        start_date = request.query_params.get("start_date")  # YYYY-MM-DDTHH:MM:SS
        end_date = request.query_params.get("end_date")  # YYYY-MM-DDTHH:MM:SS
        if interval and (start_date or end_date):
            return Response(
                {"message": "Provide either interval only -or- start (and end) date"},
                status=HTTP_400_BAD_REQUEST,
            )

        if interval:
            signature_data = signature_data.filter(
                last_updated__gte=datetime.datetime.utcfromtimestamp(
                    int(time.time() - int(interval))
                )
            )

        if start_date:
            signature_data = signature_data.filter(last_updated__gte=start_date)
        if end_date:
            signature_data = signature_data.filter(last_updated__lte=end_date)

        platform = request.query_params.get("platform")
        if platform:
            platforms = models.MachinePlatform.objects.filter(platform=platform)
            signature_data = signature_data.filter(platform__in=platforms)

        signature_map: dict[int, dict[str, Any]] = {}
        for (
            id,
            signature_hash,
            option_collection_hash,
            platform,
            framework,
            suite,
            test,
            application,
            lower_is_better,
            extra_options,
            measurement_unit,
            has_subtests,
            tags,
            parent_signature_hash,
            should_alert,
        ) in signature_data.values_list(
            "id",
            "signature_hash",
            "option_collection__option_collection_hash",
            "platform__platform",
            "framework",
            "suite",
            "test",
            "application",
            "lower_is_better",
            "extra_options",
            "measurement_unit",
            "has_subtests",
            "tags",
            "parent_signature__signature_hash",
            "should_alert",
        ).distinct():
            signature_props: dict[str, Any] = {
                "id": id,
                "signature_hash": signature_hash,
                "framework_id": framework,
                "option_collection_hash": option_collection_hash,
                "machine_platform": platform,
                "suite": suite,
                "should_alert": should_alert,
            }
            signature_map[id] = signature_props
            if not lower_is_better:
                # almost always true, save some bandwidth by assuming that by
                # default
                signature_props["lower_is_better"] = False
            if test:
                # test may be empty in case of a summary test, leave it empty
                # then
                signature_props["test"] = test
            if application:
                signature_props["application"] = application
            if has_subtests:
                signature_props["has_subtests"] = True
            if tags:
                # tags stored as charField but api returns as list
                signature_props["tags"] = tags.split(" ")
            if parent_signature_hash:
                # this value is often null, save some bandwidth by excluding
                # it if not present
                signature_props["parent_signature"] = parent_signature_hash

            if extra_options:
                # extra_options stored as charField but api returns as list
                signature_props["extra_options"] = extra_options.split(" ")
            if measurement_unit:
                signature_props["measurement_unit"] = measurement_unit

        return Response(signature_map)


class PerformancePlatformViewSet(viewsets.ViewSet):
    """
    All platforms for a particular branch that have performance data
    """

    renderer_classes = [ORJSONRenderer]

    def list(self, request: Request, project: str) -> Response:
        signature_data = PerformanceSignature.objects.filter(repository__name=project)
        interval = request.query_params.get("interval")
        if interval:
            signature_data = signature_data.filter(
                last_updated__gte=datetime.datetime.utcfromtimestamp(
                    int(time.time() - int(interval))
                )
            )

        frameworks = request.query_params.getlist("framework")
        if frameworks:
            signature_data = signature_data.filter(framework__in=frameworks)

        return Response(signature_data.values_list("platform__platform", flat=True).distinct())


class PerformanceFrameworkViewSet(viewsets.ReadOnlyModelViewSet):
    queryset = PerformanceFramework.objects.filter(enabled=True)
    serializer_class = PerformanceFrameworkSerializer
    renderer_classes = [ORJSONRenderer]
    filter_backends = [filters.OrderingFilter]
    ordering = "id"


class PerformanceJobViewSet(viewsets.ReadOnlyModelViewSet):
    renderer_classes = [ORJSONRenderer]

    def list(self, request: Request, project: str) -> Response:
        repository = models.Repository.objects.get(name=project)
        # Expect exactly one job_id in query params
        try:
            job_id = int(request.query_params.get("job_id"))
        except Exception:
            return Response(
                {"message": "Job id must be specified as integers"}, status=HTTP_400_BAD_REQUEST
            )

        datums = PerformanceDatum.objects.filter(
            repository=repository, job_id=job_id
        ).select_related(
            "signature",
            "signature__option_collection",
            "signature__platform",
            "signature__parent_signature",
            "push",
        )

        if not datums:
            return Response(
                {"message": f"No data found for job_id={job_id}"},
                status=HTTP_400_BAD_REQUEST,
            )
        results = {
            "job_id": datums[0].job_id,
            "push_id": datums[0].push_id,
            "push_timestamp": datums[0].push_timestamp,
            "revision": datums[0].push.revision,
            "data": [],
        }

        for datum in datums:
            sig = datum.signature
            signature_data = {
                "id": sig.id,
                "signature_hash": sig.signature_hash,
                "framework_id": sig.framework_id,
                "option_collection_hash": sig.option_collection.option_collection_hash,
                "machine_platform": sig.platform.platform,
                "suite": sig.suite,
                "should_alert": sig.should_alert,
                "lower_is_better": False if not sig.lower_is_better else True,
                "test": sig.test if sig.test else None,
                "extra_options": sig.extra_options.split(" ") if sig.extra_options else None,
                "measurement_unit": sig.measurement_unit if sig.measurement_unit else "",
            }
            results["data"].append(
                {
                    "id": datum.id,
                    "signature_data": signature_data,
                    "value": round(datum.value, 2),
                }
            )

        return Response(results)


class PerformanceDatumViewSet(viewsets.ViewSet):
    """
    This view serves performance test result data
    """

    renderer_classes = [ORJSONRenderer]

    def list(self, request: Request, project: str) -> Response:
        repository = models.Repository.objects.get(name=project)

        signature_hashes = request.query_params.getlist("signatures")  # deprecated
        signature_ids = request.query_params.getlist("signature_id")
        push_ids = request.query_params.getlist("push_id")
        no_retriggers = request.query_params.get("no_retriggers", False)
        no_retriggers = OptionalBooleanField().to_internal_value(no_retriggers)

        try:
            job_ids = [int(job_id) for job_id in request.query_params.getlist("job_id")]
        except ValueError:
            return Response(
                {"message": "Job id(s) must be specified as integers"}, status=HTTP_400_BAD_REQUEST
            )

        if not (signature_ids or signature_hashes or push_ids or job_ids):
            raise exceptions.ValidationError(
                "Need to specify either signature_id, signatures, push_id, or job_id"
            )
        if signature_ids and signature_hashes:
            raise exceptions.ValidationError(
                "Can't specify both signature_id and signatures in same query"
            )

        datums = PerformanceDatum.objects.filter(repository=repository).select_related(
            "signature", "push"
        )

        if signature_hashes:
            signature_ids = PerformanceSignature.objects.filter(
                repository=repository, signature_hash__in=signature_hashes
            ).values_list("id", flat=True)

            datums = datums.filter(signature__id__in=list(signature_ids))
        elif signature_ids:
            datums = datums.filter(signature__id__in=list(signature_ids))
        if push_ids:
            datums = datums.filter(push_id__in=push_ids)
        if job_ids:
            datums = datums.filter(job_id__in=job_ids)

        frameworks = request.query_params.getlist("framework")
        if frameworks:
            datums = datums.filter(signature__framework__in=frameworks)

        interval = request.query_params.get("interval")
        start_date = request.query_params.get("start_date")  # 'YYYY-MM-DDTHH:MM:SS
        end_date = request.query_params.get("end_date")  # 'YYYY-MM-DDTHH:MM:SS'
        if interval and (start_date or end_date):
            return Response(
                {"message": "Provide either interval only -or- start (and end) date"},
                status=HTTP_400_BAD_REQUEST,
            )

        if interval:
            datums = datums.filter(
                push_timestamp__gt=datetime.datetime.utcfromtimestamp(
                    int(time.time() - int(interval))
                )
            )

        if start_date:
            datums = datums.filter(push_timestamp__gt=start_date)
        if end_date:
            datums = datums.filter(push_timestamp__lt=end_date)

        ret: defaultdict[str, list] = defaultdict(list)
        seen_push_ids: defaultdict[str, set] = defaultdict(set[int])
        values_list = datums.values_list(
            "id",
            "signature_id",
            "signature__signature_hash",
            "job_id",
            "push_id",
            "push_timestamp",
            "value",
            "push__revision",
        )
        for (
            id,
            signature_id,
            signature_hash,
            job_id,
            push_id,
            push_timestamp,
            value,
            push__revision,
        ) in values_list:
            should_include_datum = True
            if no_retriggers:
                if push_id in seen_push_ids[signature_hash]:
                    should_include_datum = False
                else:
                    seen_push_ids[signature_hash].add(push_id)

            if should_include_datum:
                ret[signature_hash].append(
                    {
                        "id": id,
                        "signature_id": signature_id,
                        "job_id": job_id,
                        "push_id": push_id,
                        "revision": push__revision,
                        "push_timestamp": int(time.mktime(push_timestamp.timetuple())),
                        "value": round(value, 2),  # round to 2 decimal places
                    }
                )

        return Response(ret)


class AlertSummaryPagination(pagination.PageNumberPagination):
    ordering = ("-created", "-id")
    page_size_query_param = "limit"
    max_page_size = 100
    page_size = 10


def _has_regression_alert() -> Exists:
    return Exists(
        PerformanceAlert.objects.filter(
            Q(summary_id=OuterRef("pk")) | Q(related_summary_id=OuterRef("pk")),
            is_regression=True,
        )
    )


class PerformanceAlertSummaryFilter(django_filters.FilterSet):
    id = django_filters.NumberFilter(field_name="id")
    status = django_filters.NumberFilter(field_name="status")
    bug_resolution = django_filters.NumberFilter(field_name="bug_resolution")
    change_type = django_filters.ChoiceFilter(
        choices=[("regression", "Regression"), ("improvement", "Improvement")],
        method="_change_type",
    )
    framework = django_filters.NumberFilter(field_name="framework")
    repository = django_filters.NumberFilter(field_name="repository")
    alerts__series_signature = django_filters.NumberFilter(field_name="alerts__series_signature")
    filter_text = django_filters.CharFilter(method="_filter_text")
    hide_improvements = django_filters.BooleanFilter(method="_hide_improvements")
    hide_related_and_invalid = django_filters.BooleanFilter(method="_hide_related_and_invalid")
    untriaged_regressions = django_filters.BooleanFilter(method="_untriaged_regressions")
    untriaged_improvements = django_filters.BooleanFilter(method="_untriaged_improvements")
    with_assignee = django_filters.CharFilter(method="_with_assignee")
    timerange = django_filters.NumberFilter(method="_timerange")
    show_sheriffed_frameworks = django_filters.BooleanFilter(method="_show_sheriffed_frameworks")
    severity = django_filters.CharFilter(method="_severity")

    def _filter_text(
        self, queryset: QuerySet[PerformanceAlertSummary], name: str, value: str
    ) -> QuerySet[PerformanceAlertSummary]:
        sep = Value(" ")
        words = value.split(" ")

        contains_all_words = [
            Q(full_name__contains=word) | Q(related_full_name__contains=word) for word in words
        ]

        # Django's distinct(*fields) isn't supported for MySQL
        # https://code.djangoproject.com/ticket/17974
        filtered_summaries = (
            queryset.annotate(
                full_name=Concat(
                    "alerts__series_signature__suite",
                    sep,
                    "alerts__series_signature__test",
                    sep,
                    "alerts__series_signature__platform__platform",
                    sep,
                    "alerts__series_signature__extra_options",
                    sep,
                    "bug_number",
                    sep,
                    "push__revision",
                    output_field=CharField(),
                ),
                related_full_name=Concat(
                    "related_alerts__series_signature__suite",
                    sep,
                    "related_alerts__series_signature__test",
                    sep,
                    "related_alerts__series_signature__platform__platform",
                    sep,
                    "related_alerts__series_signature__extra_options",
                    sep,
                    "bug_number",
                    sep,
                    "push__revision",
                    output_field=CharField(),
                ),
            )
            .filter(*contains_all_words)
            .values("id")
            .distinct()
        )

        return queryset.filter(id__in=Subquery(filtered_summaries))

    def _hide_improvements(
        self, queryset: QuerySet[PerformanceAlertSummary], name: str, value: bool
    ) -> QuerySet[PerformanceAlertSummary]:
        return queryset.annotate(total_regressions=Count("alerts__is_regression")).filter(
            alerts__is_regression=True, total_regressions__gte=1
        )

    def _change_type(
        self, queryset: QuerySet[PerformanceAlertSummary], name: str, value: str
    ) -> QuerySet[PerformanceAlertSummary]:
        return queryset.filter(change_type=value)

    def _hide_related_and_invalid(
        self, queryset: QuerySet[PerformanceAlertSummary], name: str, value: bool
    ) -> QuerySet[PerformanceAlertSummary]:
        return queryset.exclude(
            status__in=[
                PerformanceAlertSummary.DOWNSTREAM,
                PerformanceAlertSummary.REASSIGNED,
                PerformanceAlertSummary.INVALID,
            ]
        )

    def _untriaged_regressions(
        self, queryset: QuerySet[PerformanceAlertSummary], name: str, value: bool
    ) -> QuerySet[PerformanceAlertSummary]:
        return queryset.filter(
            Q(alerts__is_regression=True, alerts__status=PerformanceAlert.UNTRIAGED)
            | Q(
                related_alerts__is_regression=True,
                alerts__status=PerformanceAlert.UNTRIAGED,
            )
        ).distinct()

    def _untriaged_improvements(
        self, queryset: QuerySet[PerformanceAlertSummary], name: str, value: bool
    ) -> QuerySet[PerformanceAlertSummary]:
        untriaged_regression_alerts = PerformanceAlert.objects.filter(
            summary_id=OuterRef("pk"),
            is_regression=True,
            status=PerformanceAlert.UNTRIAGED,
        )
        related_regression_alerts = PerformanceAlert.objects.filter(
            related_summary_id=OuterRef("pk"),
            is_regression=True,
        )
        return (
            queryset.filter(
                alerts__is_regression=False,
                alerts__status=PerformanceAlert.UNTRIAGED,
            )
            .annotate(
                has_untriaged_regression=Exists(untriaged_regression_alerts),
                has_related_regression=Exists(related_regression_alerts),
            )
            .filter(has_untriaged_regression=False, has_related_regression=False)
            .distinct()
        )

    def _with_assignee(
        self, queryset: QuerySet[PerformanceAlertSummary], name: str, value: str
    ) -> QuerySet[PerformanceAlertSummary]:
        return queryset.filter(assignee__username=value)

    def _timerange(
        self, queryset: QuerySet[PerformanceAlertSummary], name: str, value: Decimal
    ) -> QuerySet[PerformanceAlertSummary]:
        return queryset.filter(
            push__time__gt=datetime.datetime.utcfromtimestamp(int(time.time() - int(value)))
        )

    def _show_sheriffed_frameworks(
        self, queryset: QuerySet[PerformanceAlertSummary], name: str, value: bool
    ) -> QuerySet[PerformanceAlertSummary]:
        return queryset.filter(framework__name__in=SHERIFFED_FRAMEWORKS)

    def _severity(
        self, queryset: QuerySet[PerformanceAlertSummary], name: str, value: str
    ) -> QuerySet[PerformanceAlertSummary]:
        valid = {choice[0] for choice in PerformanceSignature.ALERT_SEVERITIES}
        severities = [s.strip() for s in value.split(",") if s.strip() in valid]
        if severities:
            q = Q(severity__in=severities)
            if "normal" in severities:
                # Null severity predates the field and is treated as normal
                q |= Q(severity__isnull=True)
            return queryset.filter(q)
        return queryset

    class Meta:
        model = PerformanceAlertSummary
        fields = [
            "id",
            "status",
            "bug_resolution",
            "change_type",
            "framework",
            "repository",
            "alerts__series_signature",
            "filter_text",
            "hide_improvements",
            "hide_related_and_invalid",
            "untriaged_regressions",
            "untriaged_improvements",
            "with_assignee",
            "timerange",
            "severity",
        ]


class PerformanceTagViewSet(viewsets.ReadOnlyModelViewSet):
    queryset = PerformanceTag.objects.all()
    serializer_class = PerformanceTagSerializer
    renderer_classes = [ORJSONRenderer]
    filter_backends = [filters.OrderingFilter]
    ordering = "id"


def _build_performance_summary_markdown(summary: PerformanceAlertSummary) -> str:
    lines = [
        f"# Performance Alert Summary #{summary.id}",
        "",
        f"**Repository**: {summary.repository.name}",
        f"**Framework**: {summary.framework.name}",
        f"**Push revision**: {summary.push.revision}",
        f"**Previous push**: {summary.prev_push.revision}",
        "",
        "## Regressions",
        "",
        "| Test | Platform | % Change | Prev | New |",
        "|------|----------|----------|------|-----|",
    ]
    regressions = summary.alerts.filter(is_regression=True).select_related(
        "series_signature", "series_signature__platform"
    )
    for alert in regressions:
        sig = alert.series_signature
        lines.append(
            f"| {sig.suite} / {sig.test} | {sig.platform.platform} "
            f"| {alert.amount_pct:+.1f}% | {alert.prev_value:.2f} | {alert.new_value:.2f} |"
        )
    markdown = "\n".join(lines)
    # Cloud Run env var limit is 128 KB; stay well under it
    max_bytes = 50_000
    encoded = markdown.encode()
    if len(encoded) > max_bytes:
        markdown = encoded[:max_bytes].decode(errors="replace")
    return markdown


def _sync_culprit_analysis_from_hackbot(analysis: CulpritAnalysis) -> CulpritAnalysis:
    hackbot_url = settings.HACKBOT_API_URL
    hackbot_key = settings.HACKBOT_API_KEY
    if not hackbot_url or not hackbot_key or not analysis.hackbot_run_id:
        return analysis
    try:
        resp = requests.get(
            f"{hackbot_url}/runs/{analysis.hackbot_run_id}",
            headers={"Authorization": f"Bearer {hackbot_key}"},
            timeout=10,
        )
        resp.raise_for_status()
        run = resp.json()
    except Exception:
        logger.exception("Failed to fetch hackbot run %s", analysis.hackbot_run_id)
        return analysis

    hackbot_status = run.get("status")
    completed_at = parse_datetime(run["updated_at"]) if run.get("updated_at") else None
    if hackbot_status == "succeeded":
        findings = run.get("summary", {}).get("findings", {})
        analysis.status = CulpritAnalysis.COMPLETED
        analysis.result = findings
        analysis.completed_at = completed_at
        analysis.save(update_fields=["status", "result", "completed_at"])
    elif hackbot_status in ("failed", "timed_out"):
        analysis.status = CulpritAnalysis.FAILED
        analysis.error_message = run.get("error") or hackbot_status
        analysis.completed_at = completed_at
        analysis.save(update_fields=["status", "error_message", "completed_at"])
    elif hackbot_status == "running":
        if analysis.status != CulpritAnalysis.RUNNING:
            analysis.status = CulpritAnalysis.RUNNING
            analysis.save(update_fields=["status"])

    return analysis


class PerformanceAlertSummaryViewSet(viewsets.ModelViewSet):
    """ViewSet for the performance alert summary model"""

    queryset = (
        PerformanceAlertSummary.objects.filter(repository__active_status="active")
        .select_related(
            "repository",
            "push",
            "prev_push",
            "original_push",
            "original_prev_push",
            "framework",
            "assignee",
        )
        .prefetch_related(
            "alerts",
            "alerts__classifier",
            "alerts__series_signature",
            "alerts__series_signature__platform",
            "alerts__series_signature__option_collection",
            "alerts__series_signature__option_collection__option",
            "alerts__series_signature__repository",
            "alerts__backfill_record",
            "related_alerts",
            "related_alerts__classifier",
            "related_alerts__series_signature",
            "related_alerts__series_signature__platform",
            "related_alerts__series_signature__option_collection",
            "related_alerts__series_signature__option_collection__option",
            "related_alerts__series_signature__repository",
            "related_alerts__backfill_record",
            "related_alerts__summary",
            "performance_tags",
        )
    )
    permission_classes = (IsStaffOrReadOnly,)

    serializer_class = PerformanceAlertSummarySerializer
    renderer_classes = [ORJSONRenderer]
    filter_backends = (django_filters.rest_framework.DjangoFilterBackend, filters.OrderingFilter)
    filterset_class = PerformanceAlertSummaryFilter

    ordering = ("-created", "-id")
    pagination_class = AlertSummaryPagination

    def get_queryset(self) -> QuerySet[PerformanceAlertSummary]:
        queryset = super().get_queryset()
        return queryset.annotate(
            change_type=Case(
                When(_has_regression_alert(), then=Value("regression")),
                default=Value("improvement"),
                output_field=CharField(),
            )
        )

    def _build_duplicated_summaries_map(
        self, page: list[PerformanceAlertSummary]
    ) -> dict[tuple[int, int], list[dict[str, Any]]]:
        """
        Returns a dict mapping (push_id, framework_id) -> list of {"id": ..., "status": ...}
        for summaries sharing the same (push, framework), replacing per-object queries in the serializer.
        """
        keys = {(summary.push_id, summary.framework_id) for summary in page}
        if not keys:
            return {}
        push_ids = {push_id for push_id, _ in keys}
        framework_ids = {framework_id for _, framework_id in keys}
        rows = PerformanceAlertSummary.objects.filter(
            push_id__in=push_ids,
            framework_id__in=framework_ids,
        ).values("id", "status", "push_id", "framework_id")
        result = defaultdict(list)
        for row in rows:
            key = (row["push_id"], row["framework_id"])
            if key not in keys:
                # Cartesian over-fetch from independent IN clauses; ignore.
                continue
            result[key].append({"id": row["id"], "status": row["status"]})
        return dict(result)

    def _build_tc_metadata_map(
        self, page: list[PerformanceAlertSummary]
    ) -> dict[tuple[int, int], dict[str, Any]]:
        """
        Returns a dict mapping (signature_id, push_id) -> {"task_id": ..., "retry_id": ...}
        for all alerts on this page, replacing per-alert TC metadata queries.
        """
        target_keys = set()
        all_repo_ids = set()
        all_sig_ids = set()
        all_push_ids = set()
        for summary in page:
            push_id = summary.push_id
            prev_push_id = summary.prev_push_id
            all_push_ids.add(push_id)
            all_push_ids.add(prev_push_id)
            for alert in summary.alerts.all():
                sig = alert.series_signature
                target_keys.add((sig.id, push_id))
                target_keys.add((sig.id, prev_push_id))
                all_repo_ids.add(sig.repository_id)
                all_sig_ids.add(sig.id)
            for alert in summary.related_alerts.all():
                sig = alert.series_signature
                rs_push_id = alert.summary.push_id
                rs_prev_push_id = alert.summary.prev_push_id
                target_keys.add((sig.id, rs_push_id))
                target_keys.add((sig.id, rs_prev_push_id))
                all_repo_ids.add(sig.repository_id)
                all_sig_ids.add(sig.id)
                all_push_ids.add(rs_push_id)
                all_push_ids.add(rs_prev_push_id)
        all_push_ids.discard(None)
        if not target_keys or not all_push_ids:
            return {}
        rows = PerformanceDatum.objects.filter(
            repository_id__in=all_repo_ids,
            signature_id__in=all_sig_ids,
            push_id__in=all_push_ids,
        ).values(
            "signature_id",
            "push_id",
            "job__taskcluster_metadata__task_id",
            "job__taskcluster_metadata__retry_id",
        )
        result = {}
        for row in rows:
            key = (row["signature_id"], row["push_id"])
            if key not in target_keys or key in result:
                # Cartesian over-fetch (key wasn't requested) or duplicate datum
                # for the same (signature, push) — keep the first one with a task_id.
                continue
            task_id = row["job__taskcluster_metadata__task_id"]
            retry_id = row["job__taskcluster_metadata__retry_id"]
            if task_id is not None:
                result[key] = {"task_id": task_id, "retry_id": retry_id}
        return result

    def _build_sxs_availability_map(self, page: list[PerformanceAlertSummary]) -> dict[int, bool]:
        """
        Returns a dict mapping alert_id -> bool, indicating whether a successful
        side-by-side job for that alert's platform + suite exists on its summary's
        culprit (regression) push. side-by-side jobs are identified by their job
        type symbol ("side-by-side-*"); the compared platform and suite are encoded
        in the job type name, which is how a job is matched to a specific alert.
        Batched per page so the serializer doesn't query per alert.
        """
        # (alert, its own summary) pairs, covering both alerts and related_alerts
        alert_summary_pairs = []
        for summary in page:
            for alert in summary.alerts.all():
                alert_summary_pairs.append((alert, summary))
            for alert in summary.related_alerts.all():
                alert_summary_pairs.append((alert, alert.summary))

        push_keys = {(sm.repository_id, sm.push_id) for _, sm in alert_summary_pairs}
        if not push_keys:
            return {}
        sxs_jobs = [
            (repo_id, push_id, name.lower())
            for repo_id, push_id, name in models.Job.objects.filter(
                repository_id__in={repo_id for repo_id, _ in push_keys},
                push_id__in={push_id for _, push_id in push_keys},
                job_type__symbol__icontains="side-by-side",
                result="success",
            ).values_list("repository_id", "push_id", "job_type__name")
        ]

        result = {}
        for alert, sm in alert_summary_pairs:
            platform = alert.series_signature.platform.platform.lower()
            suite = alert.series_signature.suite.lower()
            result[alert.id] = any(
                repo_id == sm.repository_id
                and push_id == sm.push_id
                and platform in name
                and suite in name
                for repo_id, push_id, name in sxs_jobs
            )
        return result

    def _build_failed_backfill_jobs_map(
        self, page: list[PerformanceAlertSummary]
    ) -> dict[int, int]:
        """
        Returns a dict mapping alert_id -> failed backfill jobs count for all alerts
        on this page, replacing per-alert queries in the serializer.
        """
        records = []
        for summary in page:
            for alert in [*summary.alerts.all(), *summary.related_alerts.all()]:
                record = getattr(alert, "backfill_record", None)
                if record is not None:
                    records.append(record)
        return BackfillRecord.get_failed_backfill_jobs_counts(records)

    def get_serializer_context(self) -> dict[str, Any]:
        ctx = super().get_serializer_context()
        ctx["duplicated_summaries_map"] = None
        ctx["tc_metadata_map"] = None
        ctx["sxs_availability_map"] = None
        ctx["failed_backfill_jobs_map"] = None
        return ctx

    @staticmethod
    def _fetch_profile_urls(alert: dict[str, Any]) -> tuple[str | None, str | None]:
        return (
            get_profile_artifact_url(alert, metadata_key="taskcluster_metadata"),
            get_profile_artifact_url(alert, metadata_key="prev_taskcluster_metadata"),
        )

    def list(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        queryset = self.filter_queryset(self.get_queryset())
        pk = request.query_params.get("id")
        if not pk:
            if request.query_params.get("monitored_alerts"):
                queryset = queryset.filter(sheriffed=False)
            else:
                queryset = queryset.filter(sheriffed=True)

        page = self.paginate_queryset(queryset)
        if page is not None:
            context = self.get_serializer_context()
            context["duplicated_summaries_map"] = self._build_duplicated_summaries_map(page)
            context["tc_metadata_map"] = self._build_tc_metadata_map(page)
            context["sxs_availability_map"] = self._build_sxs_availability_map(page)
            context["failed_backfill_jobs_map"] = self._build_failed_backfill_jobs_map(page)
            serializer = self.get_serializer(page, many=True, context=context)
            # profile links are only shown for browsertime alerts
            if pk and any(s.framework.name == "browsertime" for s in page):
                for summary in serializer.data:
                    if summary["id"] == int(pk):
                        regression_alerts = [
                            alert for alert in summary["alerts"] if alert["is_regression"]
                        ]
                        if regression_alerts:
                            with ThreadPoolExecutor(max_workers=10) as executor:
                                url_pairs = list(
                                    executor.map(self._fetch_profile_urls, regression_alerts)
                                )
                            for alert, (profile_url, prev_profile_url) in zip(
                                regression_alerts, url_pairs
                            ):
                                alert["profile_url"] = profile_url
                                alert["prev_profile_url"] = prev_profile_url
            return self.get_paginated_response(serializer.data)

        serializer = self.get_serializer(many=True, data=queryset)
        return Response(serializer.data)

    def create(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        data = request.data

        if data["push_id"] == data["prev_push_id"]:
            return Response(
                "IDs of push & previous push cannot be identical", status=HTTP_400_BAD_REQUEST
            )

        alert_summary, _ = PerformanceAlertSummary.objects.get_or_create(
            repository_id=data["repository_id"],
            framework=PerformanceFramework.objects.get(id=data["framework_id"]),
            push_id=data["push_id"],
            prev_push_id=data["prev_push_id"],
            defaults={"manually_created": True, "created": datetime.datetime.now()},
        )

        return Response({"alert_summary_id": alert_summary.id})

    def update(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        """
        PUT method custom implementation, which allows the status to update itself.
        """
        instance = self.get_object()
        instance.update_status()  # updating the PerformanceAlertSummary's status
        return super().update(request, *args, **kwargs)

    @action(detail=True, methods=["get", "post"], url_path="confirm_culprit")
    def confirm_culprit(self, request: Request, pk=None) -> Response:
        """
        GET  /api/performance/alertsummary/{id}/confirm_culprit/
            Returns the current CulpritAnalysis. While pending or running,
            lazily syncs status from hackbot-api.

        POST /api/performance/alertsummary/{id}/confirm_culprit/
            Triggers a perf-confirm-culprit hackbot run for this alert summary.
            Re-triggering while pending or running returns the existing analysis.
            Re-triggering a completed or failed analysis starts a fresh run.
        """
        summary = self.get_object()

        if request.method == "GET":
            try:
                analysis = summary.culprit_analysis
            except CulpritAnalysis.DoesNotExist:
                return Response({"status": "not_started"})

            if analysis.status in (CulpritAnalysis.PENDING, CulpritAnalysis.RUNNING):
                analysis = _sync_culprit_analysis_from_hackbot(analysis)

            return Response(CulpritAnalysisSerializer(analysis).data)

        # POST — trigger a new run
        hackbot_url = settings.HACKBOT_API_URL
        hackbot_key = settings.HACKBOT_API_KEY
        if not hackbot_url or not hackbot_key:
            return Response(
                {"error": "hackbot is not configured on this server"},
                status=503,
            )

        # Prevent duplicate concurrent runs
        try:
            existing = summary.culprit_analysis
            if existing.status in (CulpritAnalysis.PENDING, CulpritAnalysis.RUNNING):
                return Response(CulpritAnalysisSerializer(existing).data, status=200)
        except CulpritAnalysis.DoesNotExist:
            pass

        markdown = _build_performance_summary_markdown(summary)
        payload = {
            "revision": summary.push.revision,
            "performance_summary_markdown": markdown,
            "repo": summary.repository.name,
        }
        try:
            resp = requests.post(
                f"{hackbot_url}/agents/perf-confirm-culprit/runs",
                json=payload,
                headers={
                    "Authorization": f"Bearer {hackbot_key}",
                    "X-On-Behalf-Of": request.user.email,
                },
                timeout=15,
            )
            resp.raise_for_status()
            run_data = resp.json()
        except Exception:
            logger.exception(
                "Failed to trigger hackbot culprit analysis for summary %s", summary.id
            )
            return Response({"error": "Failed to contact hackbot-api"}, status=502)

        analysis, _ = CulpritAnalysis.objects.update_or_create(
            alert_summary=summary,
            defaults={
                "hackbot_run_id": run_data["run_id"],
                "status": CulpritAnalysis.PENDING,
                "result": None,
                "completed_at": None,
                "requested_by": request.user,
                "error_message": None,
            },
        )
        return Response(CulpritAnalysisSerializer(analysis).data, status=202)


class PerformanceAlertViewSet(viewsets.ModelViewSet):
    queryset = PerformanceAlert.objects.all()
    permission_classes = (IsStaffOrReadOnly,)

    serializer_class = PerformanceAlertSerializer
    renderer_classes = [ORJSONRenderer]
    filter_backends = (django_filters.rest_framework.DjangoFilterBackend, filters.OrderingFilter)
    filterset_fields = ["id"]
    ordering = "-id"

    class AlertPagination(pagination.CursorPagination):
        ordering = "-id"
        page_size = 10

    pagination_class = AlertPagination

    def update(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        new_push_id = request.data.get("push_id")
        new_prev_push_id = request.data.get("prev_push_id")

        if new_push_id is None and new_prev_push_id is None:
            request.data["classifier"] = request.user.username
            return super().update(request, *args, **kwargs)
        else:
            alert = PerformanceAlert.objects.get(pk=kwargs["pk"])
            if all([new_push_id, new_prev_push_id]) and alert.summary.push.id != new_push_id:
                return self.nudge(alert, new_push_id, new_prev_push_id)

            return Response({"message": "Incorrect push was provided"}, status=HTTP_400_BAD_REQUEST)

    # bulk status updates for many alerts at once, used by the alerts action panel
    # replaces per-alert saving with a set-based alternative to reduce the number queries
    @action(detail=False, methods=["put"], url_path="bulk-update")
    def bulk_update(self, request: Request) -> Response:
        serializer = PerformanceAlertBulkUpdateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        alert_ids = set(serializer.validated_data["alert_ids"])
        status = serializer.validated_data.get("status")
        related_summary = serializer.validated_data.get("related_summary")
        update_related = "related_summary" in serializer.validated_data

        # lock the selected alerts, then their summaries, always in id order, so
        # overlapping requests queue up instead of recalculating stale statuses
        with transaction.atomic():
            alerts = list(
                PerformanceAlert.objects.select_for_update().filter(id__in=alert_ids).order_by("id")
            )
            if len(alerts) != len(alert_ids):
                missing_ids = sorted(alert_ids - {alert.id for alert in alerts})
                return Response(
                    {"message": f"Alerts not found: {missing_ids}"}, status=HTTP_400_BAD_REQUEST
                )

            summary_ids = {alert.summary_id for alert in alerts} | {
                alert.related_summary_id for alert in alerts
            }
            if related_summary:
                summary_ids.add(related_summary.id)
            summary_ids.discard(None)
            summaries = {
                summary.id: summary
                for summary in PerformanceAlertSummary.objects.select_for_update()
                .filter(id__in=summary_ids)
                .order_by("id")
            }
            new_related_summary = summaries[related_summary.id] if related_summary else None

            for alert in alerts:
                alert.summary = summaries[alert.summary_id]
                alert.related_summary = (
                    new_related_summary
                    if update_related
                    else summaries.get(alert.related_summary_id)
                )
                if status is not None:
                    alert.status = status
                if update_related:
                    check_related_summary_compatibility(
                        alert.summary, alert.related_summary, alert.status
                    )
                try:
                    alert.validate_related_summary_status()
                except DjangoValidationError as error:
                    message = f"Alert {alert.id}: {error.messages[0]}"
                    raise exceptions.ValidationError(message) from error

            now = timezone.now()
            fields = {"classifier": request.user, "last_updated": now}
            if status is not None:
                fields["status"] = status
            if update_related:
                fields["related_summary"] = new_related_summary

            untriaged = [alert for alert in alerts if alert.first_triaged is None]
            for alert in untriaged:
                alert.summary.timestamp_first_triage()
            if new_related_summary and any(
                alert.status in PerformanceAlert.RELATIONAL_STATUS_IDS for alert in alerts
            ):
                new_related_summary.timestamp_first_triage()

            PerformanceAlert.objects.filter(id__in=alert_ids).update(**fields)
            PerformanceAlert.objects.filter(
                id__in=[alert.id for alert in untriaged], first_triaged__isnull=True
            ).update(first_triaged=now)
            for summary in summaries.values():
                summary.update_status()

        return Response({"alert_ids": sorted(alert_ids)})

    def create(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        data = request.data
        if "summary_id" not in data or "signature_id" not in data:
            return Response(
                {"message": "Summary and signature ids necessary to create alert"},
                status=HTTP_400_BAD_REQUEST,
            )

        summary = PerformanceAlertSummary.objects.get(id=data["summary_id"])
        signature = PerformanceSignature.objects.get(id=data["signature_id"])

        alert_properties = self.calculate_alert_properties(summary, signature)

        alert, _ = PerformanceAlert.objects.get_or_create(
            summary=summary,
            series_signature=signature,
            defaults={
                "is_regression": alert_properties.is_regression,
                "manually_created": True,
                "amount_pct": alert_properties.pct_change,
                "amount_abs": alert_properties.delta,
                "prev_value": alert_properties.prev_value,
                "new_value": alert_properties.new_value,
                "t_value": 1000,
            },
        )
        alert.timestamp_first_triage().save()

        return Response({"alert_id": alert.id})

    def calculate_alert_properties(
        self, alert_summary: PerformanceAlertSummary, series_signature: PerformanceSignature
    ) -> AlertProperties:
        prev_range = series_signature.max_back_window
        if not prev_range:
            prev_range = settings.PERFHERDER_ALERTS_MAX_BACK_WINDOW
        new_range = series_signature.fore_window
        if not new_range:
            new_range = settings.PERFHERDER_ALERTS_FORE_WINDOW

        prev_data = PerformanceDatum.objects.filter(
            signature=series_signature, push_timestamp__lte=alert_summary.prev_push.time
        ).order_by("-push_timestamp")
        prev_values = prev_data.values_list("value", flat=True)[:prev_range]

        new_data = PerformanceDatum.objects.filter(
            signature=series_signature, push_timestamp__gt=alert_summary.prev_push.time
        ).order_by("push_timestamp")
        new_values = new_data.values_list("value", flat=True)[:new_range]

        if not prev_data or not new_data:
            raise InsufficientAlertCreationData

        prev_value = sum(prev_values) / len(prev_values)
        new_value = sum(new_values) / len(new_values)

        return get_alert_properties(prev_value, new_value, series_signature.lower_is_better)

    @transaction.atomic
    def nudge(
        self, alert: PerformanceAlert, new_push_id: int | None, new_prev_push_id: int | None
    ) -> NoReturn:
        # Bug 1532230 disabled nudging because it broke links
        # Bug 1532283 will re enable a better version of it
        raise exceptions.APIException("Nudging has been disabled", 400)


class PerformanceBugTemplateViewSet(viewsets.ReadOnlyModelViewSet):
    queryset = PerformanceBugTemplate.objects.all()
    serializer_class = PerformanceBugTemplateSerializer
    renderer_classes = [ORJSONRenderer]
    filter_backends = (django_filters.rest_framework.DjangoFilterBackend, filters.OrderingFilter)
    filterset_fields = ["framework"]


class PerformanceIssueTrackerViewSet(viewsets.ReadOnlyModelViewSet):
    queryset = IssueTracker.objects.all()
    serializer_class = IssueTrackerSerializer
    renderer_classes = [ORJSONRenderer]
    filter_backends = [filters.OrderingFilter]
    ordering = "id"


class PerformanceSummary(generics.ListAPIView):
    serializer_class = PerformanceSummarySerializer
    renderer_classes = [ORJSONRenderer]

    def list(self, request: Request) -> Response:
        query_params = PerformanceQueryParamsSerializer(data=request.query_params)
        if not query_params.is_valid():
            return Response(data=query_params.errors, status=HTTP_400_BAD_REQUEST)

        startday = query_params.validated_data["startday"]
        endday = query_params.validated_data["endday"]
        revision = query_params.validated_data["revision"]
        repository_name = query_params.validated_data["repository"]
        interval = query_params.validated_data["interval"]
        frameworks = query_params.validated_data["framework"]
        parent_signature = query_params.validated_data["parent_signature"]
        signature = query_params.validated_data["signature"]
        no_subtests = query_params.validated_data["no_subtests"]
        all_data = query_params.validated_data["all_data"]
        no_retriggers = query_params.validated_data["no_retriggers"]
        replicates = query_params.validated_data["replicates"]
        include_missing_data = query_params.validated_data["include_missing_data"]

        signature_data = PerformanceSignature.objects.select_related(
            "framework", "repository", "platform", "push", "job"
        ).filter(repository__name=repository_name)

        # TODO deprecate signature hash support
        if signature and len(signature) == 40:
            signature_data = signature_data.filter(signature_hash=signature)
        elif signature:
            signature_data = signature_data.filter(id=signature)
        else:
            signature_data = signature_data.filter(parent_signature__isnull=no_subtests)

        if frameworks:
            signature_data = signature_data.filter(framework__in=frameworks)

        if parent_signature:
            signature_data = signature_data.filter(parent_signature_id=parent_signature)

        # we do this so all relevant signature data is returned even if there isn't performance data
        # and it's also not needed since this param is used to filter directly on signature_id
        if interval and not all_data:
            signature_data = signature_data.filter(
                last_updated__gte=datetime.datetime.utcfromtimestamp(
                    int(time.time() - int(interval))
                )
            )

        # TODO signature_hash is being returned for legacy support - should be removed at some point
        signature_data = signature_data.values(
            "framework_id",
            "id",
            "lower_is_better",
            "has_subtests",
            "extra_options",
            "suite",
            "signature_hash",
            "platform__platform",
            "platform_id",
            "test",
            "option_collection_id",
            "option_collection__option_collection_hash",
            "parent_signature_id",
            "repository_id",
            "tags",
            "measurement_unit",
            "application",
            "should_alert",
            "alert_change_type",
            "alert_threshold",
            "parent_signature__should_alert",
        )

        signature_data = list(signature_data)
        self.check_and_update_should_alert(signature_data)

        signature_ids = [item["id"] for item in signature_data]

        data = (
            PerformanceDatum.objects.select_related("push", "repository", "job")
            .filter(signature_id__in=signature_ids, repository__name=repository_name)
            .order_by("job_id", "id")
        )

        if revision:
            data = data.filter(push__revision=revision)
        elif interval and not startday and not endday:
            data = data.filter(
                push_timestamp__gt=datetime.datetime.utcfromtimestamp(
                    int(time.time() - int(interval))
                )
            )
        else:
            data = data.filter(push_timestamp__gt=startday, push_timestamp__lt=endday)

        # more efficient than creating a join on option_collection and option
        option_collection = OptionCollection.objects.select_related("option").values(
            "id", "option__name"
        )
        option_collection_map = {
            item["id"]: item["option__name"] for item in list(option_collection)
        }

        # --- Batch pre-fetch for the missing-data overlay (avoids N+1 DB queries) ---
        # Step 1: fetch all datum columns needed by both the existing_by_sig grouping
        # and the main data loop in a single DB round-trip, then reuse the result for
        # both purposes to avoid evaluating the datum queryset twice.
        existing_by_sig = defaultdict(list)
        prefetched_datum_rows = None  # list of dicts; set only when include_missing_data

        if include_missing_data:
            _datum_columns = [
                "signature_id",
                "push_id",
                "job__job_type_id",
                "push_timestamp",
                "value",
                "job_id",
                "id",
                "push__revision",
                "job__submit_time",
                "job__machine__name",
            ]
            if replicates:
                _datum_columns.append("performancedatumreplicate__value")

            prefetched_datum_rows = list(
                data.values(*_datum_columns).order_by("push_timestamp", "push_id", "job_id")
            )
            for row in prefetched_datum_rows:
                existing_by_sig[row["signature_id"]].append(
                    (row["push_id"], row["job__job_type_id"], row["push_timestamp"])
                )

        # Step 2: for each signature, derive the metadata needed to filter pushes and jobs:
        # which push_ids already have data, which job types produced data, and the time range.
        # Stored in sig_meta keyed by signature id so _compute_missing_data_from_cache can
        # look up the right filters without touching the database.
        sig_meta = {}
        if include_missing_data and existing_by_sig:
            for item in signature_data:
                sig_id = item["id"]
                rows = existing_by_sig.get(sig_id, [])
                if not rows:
                    continue
                push_ids = {push_id for (push_id, job_type_id, push_timestamp) in rows}
                job_type_ids = {
                    job_type_id
                    for (push_id, job_type_id, push_timestamp) in rows
                    if job_type_id is not None
                }
                timestamps = [
                    push_timestamp
                    for (push_id, job_type_id, push_timestamp) in rows
                    if push_timestamp is not None
                ]
                if not job_type_ids or not timestamps:
                    continue
                sig_meta[sig_id] = {
                    "existing_push_ids": push_ids,
                    "expected_job_type_ids": job_type_ids,
                    "min_ts": min(timestamps),
                    "max_ts": max(timestamps),
                    "platform_id": item["platform_id"],
                    "option_hash": item["option_collection__option_collection_hash"],
                    "repository_id": item["repository_id"],
                }

        # Step 3: one Push query covering the combined time range of all signatures.
        # Using the global min/max avoids one query per signature.
        # All signatures in a request share the same repository (filtered at query time).
        # A push is excluded only when ALL signatures already have a datum for it —
        # using intersection rather than union so a push that is missing from signature B
        # is still a candidate even if signature A already has data for it.
        all_candidate_pushes = {}
        if sig_meta:
            _push_id_sets = [info["existing_push_ids"] for info in sig_meta.values()]
            all_existing_push_ids = set.intersection(*_push_id_sets)
            global_min_ts = min(sig_info["min_ts"] for sig_info in sig_meta.values())
            global_max_ts = max(sig_info["max_ts"] for sig_info in sig_meta.values())
            repo_id = next(iter(sig_meta.values()))["repository_id"]
            all_candidate_pushes = {
                push["id"]: push
                for push in models.Push.objects.filter(
                    repository_id=repo_id,
                    time__gte=global_min_ts,
                    time__lte=global_max_ts,
                )
                .exclude(id__in=all_existing_push_ids)
                .values("id", "revision", "time")
            }

        # Step 4: one Job query for all candidate pushes at once.
        # DB-level filters for job type, platform, and option hash restrict the result
        # to only the job kinds that can produce performance data for the requested
        # signatures, avoiding a full-push job scan on busy repos.
        # _compute_missing_data_from_cache applies per-signature Python filters to
        # disambiguate between signatures that share a push.
        all_jobs_by_push = defaultdict(list)
        if all_candidate_pushes:
            all_expected_job_type_ids = set().union(
                *(meta["expected_job_type_ids"] for meta in sig_meta.values())
            )
            all_platform_ids = {meta["platform_id"] for meta in sig_meta.values()}
            all_option_hashes = {meta["option_hash"] for meta in sig_meta.values()}
            candidate_push_id_set = set(all_candidate_pushes.keys())
            min_push_id = min(candidate_push_id_set)
            max_push_id = max(candidate_push_id_set)
            for job in models.Job.objects.filter(
                repository_id=repo_id,
                push_id__gte=min_push_id,
                push_id__lte=max_push_id,
                state__in=("pending", "running", "completed"),
                job_type_id__in=all_expected_job_type_ids,
                machine_platform_id__in=all_platform_ids,
                option_collection_hash__in=all_option_hashes,
            ).values(
                "id",
                "push_id",
                "result",
                "state",
                "job_type_id",
                "machine_platform_id",
                "option_collection_hash",
            ):
                if job["push_id"] in candidate_push_id_set:
                    all_jobs_by_push[job["push_id"]].append(job)
        # --- end of missing-data pre-fetch ---

        if signature and all_data:
            for item in signature_data:
                if replicates:
                    item["data"] = list()
                    if prefetched_datum_rows is not None:
                        for row in prefetched_datum_rows:
                            if row["signature_id"] != item["id"]:
                                continue
                            replicate_value = row["performancedatumreplicate__value"]
                            value = row["value"]
                            if replicate_value is not None or value is not None:
                                item["data"].append(
                                    {
                                        "value": replicate_value
                                        if replicate_value is not None
                                        else value,
                                        "job_id": row["job_id"],
                                        "id": row["id"],
                                        "push_id": row["push_id"],
                                        "push_timestamp": row["push_timestamp"],
                                        "push__revision": row["push__revision"],
                                        "job__submit_time": row["job__submit_time"],
                                        "job__machine__name": row["job__machine__name"],
                                    }
                                )
                    else:
                        for (
                            value,
                            job_id,
                            datum_id,
                            push_id,
                            push_timestamp,
                            push_revision,
                            replicate_value,
                            submit_time,
                            machine_name,
                        ) in data.values_list(
                            "value",
                            "job_id",
                            "id",
                            "push_id",
                            "push_timestamp",
                            "push__revision",
                            "performancedatumreplicate__value",
                            "job__submit_time",
                            "job__machine__name",
                        ).order_by("push_timestamp", "push_id", "job_id"):
                            if replicate_value is not None:
                                item["data"].append(
                                    {
                                        "value": replicate_value,
                                        "job_id": job_id,
                                        "id": datum_id,
                                        "push_id": push_id,
                                        "push_timestamp": push_timestamp,
                                        "push__revision": push_revision,
                                        "job__submit_time": submit_time,
                                        "job__machine__name": machine_name,
                                    }
                                )
                            elif value is not None:
                                item["data"].append(
                                    {
                                        "value": value,
                                        "job_id": job_id,
                                        "id": datum_id,
                                        "push_id": push_id,
                                        "push_timestamp": push_timestamp,
                                        "push__revision": push_revision,
                                        "job__submit_time": submit_time,
                                        "job__machine__name": machine_name,
                                    }
                                )
                else:
                    if prefetched_datum_rows is not None:
                        item["data"] = [
                            row
                            for row in prefetched_datum_rows
                            if row["signature_id"] == item["id"]
                        ]
                    else:
                        item["data"] = data.values(
                            "value",
                            "job_id",
                            "id",
                            "push_id",
                            "push_timestamp",
                            "push__revision",
                            "job__submit_time",
                            "job__machine__name",
                        ).order_by("push_timestamp", "push_id", "job_id")

                item["option_name"] = option_collection_map[item["option_collection_id"]]
                item["repository_name"] = repository_name

                if include_missing_data:
                    item["missing_data"] = self._compute_missing_data_from_cache(
                        item, sig_meta, all_candidate_pushes, all_jobs_by_push
                    )

        else:
            grouped_values = defaultdict(list)
            grouped_job_ids = defaultdict(list)
            grouped_submit_times = defaultdict(list)
            if replicates:
                for signature_id, value, job_id, replicate_value, submit_time in data.values_list(
                    "signature_id",
                    "value",
                    "job_id",
                    "performancedatumreplicate__value",
                    "job__submit_time",
                ):
                    if replicate_value is not None:
                        grouped_values[signature_id].append(replicate_value)
                        grouped_job_ids[signature_id].append(job_id)
                        grouped_submit_times[signature_id].append(submit_time)
                    elif value is not None:
                        grouped_values[signature_id].append(value)
                        grouped_job_ids[signature_id].append(job_id)
                        grouped_submit_times[signature_id].append(submit_time)
            else:
                for signature_id, value, job_id, submit_time in data.values_list(
                    "signature_id", "value", "job_id", "job__submit_time"
                ):
                    if value is not None:
                        grouped_values[signature_id].append(value)
                        grouped_job_ids[signature_id].append(job_id)
                        grouped_submit_times[signature_id].append(submit_time)

            # name field is created in the serializer
            for item in signature_data:
                item["values"] = grouped_values.get(item["id"], [])
                item["job_ids"] = grouped_job_ids.get(item["id"], [])
                item["submit_times"] = grouped_submit_times.get(item["id"], [])
                item["option_name"] = option_collection_map[item["option_collection_id"]]
                item["repository_name"] = repository_name

        serializer = self.get_serializer(signature_data, many=True)
        serialized_data = serializer.data

        if no_retriggers:
            serialized_data = self._filter_out_retriggers(serialized_data)

        return Response(data=serialized_data)

    def check_and_update_should_alert(self, signatures: Iterable[dict[str, Any]]) -> None:
        """
        If a suite has a `should_alert` value of either null or True and there is a suite-level value set,
        but the subtests do not have the `should_alert` set to True, then those subtests will not trigger an alert.
        A null value for these subtests indicates that the `should_alert` parameter is set to False.
        """
        candidate_parent_ids = {
            signature["parent_signature_id"]
            for signature in signatures
            if signature["should_alert"] is None
            and signature["parent_signature_id"] is not None
            and signature["parent_signature__should_alert"] is not False
        }

        parents_with_data = set(
            PerformanceDatum.objects.filter(
                signature_id__in=candidate_parent_ids, value__isnull=False
            )
            .values_list("signature_id", flat=True)
            .distinct()
        )
        for signature in signatures:
            if (
                signature["should_alert"] is None
                and signature["parent_signature_id"] is not None
                and signature["parent_signature__should_alert"] is not False
                and signature["parent_signature_id"] in parents_with_data
            ):
                signature["should_alert"] = False

    # Job results for the missing-jobs overlay: ran but produced no PerformanceDatum.
    _MISSING_FAILED_RESULTS = frozenset({"testfailed", "busted", "exception"})
    # Results with no definitive outcome — skip rather than flag a false positive.
    _MISSING_INCONCLUSIVE_RESULTS = frozenset({"retry", "superseded", "usercancel"})

    @staticmethod
    def _compute_missing_data_from_cache(item, sig_meta, all_candidate_pushes, all_jobs_by_push):
        """
        Return a list of pushes within the data's time range that produced no
        PerformanceDatum for this signature, classified as 'failed' or 'not_run'.
        One entry per push (deduped).

        Uses pre-fetched dicts built before the loop so no DB queries are made here.
        Per-signature filters (job type, platform, option hash) are applied in Python.
        """
        # Look up the pre-computed metadata for this specific signature.
        # If absent, the signature had no existing data so there's nothing to compare against.
        meta = sig_meta.get(item["id"])
        if not meta:
            return []

        # Narrow the globally fetched pushes down to the time range of this signature
        # and exclude pushes that already have a datum.
        candidate_pushes = [
            push
            for push in all_candidate_pushes.values()
            if meta["min_ts"] <= push["time"] <= meta["max_ts"]
            and push["id"] not in meta["existing_push_ids"]
        ]
        if not candidate_pushes:
            return []

        # Apply per-signature filters (job type, platform, option hash) in Python
        # since the DB query intentionally fetched all jobs for all signatures at once.
        completed_by_push = defaultdict(list)
        in_progress_push_ids = set()
        for push in candidate_pushes:
            for job in all_jobs_by_push.get(push["id"], []):
                if (
                    job["job_type_id"] not in meta["expected_job_type_ids"]
                    or job["machine_platform_id"] != meta["platform_id"]
                    or job["option_collection_hash"] != meta["option_hash"]
                ):
                    continue
                if job["state"] == "completed":
                    completed_by_push[push["id"]].append(job)
                else:
                    in_progress_push_ids.add(push["id"])

        failed = PerformanceSummary._MISSING_FAILED_RESULTS
        inconclusive = PerformanceSummary._MISSING_INCONCLUSIVE_RESULTS
        missing = []
        for push in candidate_pushes:
            jobs = completed_by_push.get(push["id"], [])
            if not jobs:
                # No completed jobs: either still running or never scheduled.
                status = "in_progress" if push["id"] in in_progress_push_ids else "not_run"
                job_id = None
            elif all(job["result"] in inconclusive for job in jobs):
                # All completed jobs are inconclusive (retried, superseded, cancelled).
                # If a retry is still running, surface it as in_progress; otherwise skip
                # to avoid a false-positive missing entry.
                if push["id"] in in_progress_push_ids:
                    status = "in_progress"
                    job_id = None
                else:
                    continue
            elif any(job["result"] in failed for job in jobs):
                status = "failed"
                job_id = min(job["id"] for job in jobs if job["result"] in failed)
            else:
                # Jobs completed with success but produced no datum — data-collection gap.
                status = "not_run"
                job_id = None

            missing.append(
                {
                    "push_id": push["id"],
                    "push_timestamp": push["time"],
                    "revision": push["revision"],
                    "job_id": job_id,
                    "status": status,
                }
            )

        missing.sort(key=lambda entry: entry["push_timestamp"])
        return missing

    @staticmethod
    def _filter_out_retriggers(
        serialized_data: Sequence[dict[str, Any]],
    ) -> Sequence[dict[str, Any]]:
        """
        Removes data points resulted from retriggers
        """

        for perf_summary in serialized_data:
            retriggered_jobs, seen_push_id = set(), None
            for idx, datum in enumerate(perf_summary["data"]):
                if seen_push_id == datum["push_id"]:
                    retriggered_jobs.add(idx)
                else:
                    seen_push_id = datum["push_id"]

            if retriggered_jobs:
                perf_summary["data"] = [
                    datum
                    for idx, datum in enumerate(perf_summary["data"])
                    if idx not in retriggered_jobs
                ]

        return serialized_data


class PerformanceAlertSummaryTasks(generics.ListAPIView):
    serializer_class = PerformanceAlertSummaryTasksSerializer
    renderer_classes = [ORJSONRenderer]

    def list(self, request: Request) -> Response:
        query_params = PerfAlertSummaryTasksQueryParamSerializer(data=request.query_params)
        if not query_params.is_valid():
            return Response(data=query_params.errors, status=HTTP_400_BAD_REQUEST)

        alert_summary_id = query_params.validated_data["id"]
        signature_ids = PerformanceAlertSummary.objects.filter(id=alert_summary_id).values_list(
            "alerts__series_signature__id", "related_alerts__series_signature__id"
        )
        signature_ids = [id for id_set in signature_ids for id in id_set]
        tasks = (
            PerformanceDatum.objects.filter(signature__in=signature_ids)
            .values_list("job__job_type__name", flat=True)
            .order_by("job__job_type__name")
            .distinct()
        )
        alert_summary_data = {"id": alert_summary_id, "tasks": tasks}
        serializer = self.get_serializer(alert_summary_data)

        return Response(data=serializer.data)


@dataclass(frozen=True)
class _RepoPerfData:
    signatures_map: dict
    values: dict
    replicates: dict
    stats: dict
    job_ids: dict
    rev: str | None
    repo_name: str


@dataclass(frozen=True)
class _ComparisonData:
    base: _RepoPerfData
    new: _RepoPerfData
    option_collection_map: dict
    framework: int
    push_timestamp: int


@dataclass(frozen=True)
class GroupedPerfData:
    values: dict
    job_ids: dict
    replicates: dict


@dataclass(frozen=True)
class SignaturesMap:
    map: dict
    header_names: list
    platforms: list


@dataclass(frozen=True)
class SignatureInfo:
    extra_options: str
    lower_is_better: bool | str
    option_name: str
    signature_hash: str
    suite: str
    test: str


@dataclass(frozen=True)
class ComparisonRow:
    stats_base: list
    stats_new: list
    header: str
    lower_is_better: bool | str
    common: dict


@dataclass(frozen=True)
class MwuTask:
    row: ComparisonRow


class PerfCompareResults(generics.ListAPIView):
    serializer_class = PerfCompareResultsSerializer
    renderer_classes = [ORJSONRenderer]

    def get_serializer_class(self) -> type[serializers.ModelSerializer]:
        test_version = self.request.query_params.get("test_version", "")
        if test_version == "student-t":
            return PerfCompareResultsSerializer
        if test_version == "mann-whitney-u":
            return PerfCompareResultsSerializerV2
        else:
            return PerfCompareResultsSerializer

    def list(self, request: Request) -> Response:
        query_params = PerfCompareResultsQueryParamsSerializer(data=request.query_params)
        if not query_params.is_valid():
            return Response(data=query_params.errors, status=HTTP_400_BAD_REQUEST)

        base_rev = query_params.validated_data["base_revision"]
        new_rev = query_params.validated_data["new_revision"]
        base_repo_name = query_params.validated_data["base_repository"]
        new_repo_name = query_params.validated_data["new_repository"]
        interval = query_params.validated_data["interval"]
        framework = query_params.validated_data["framework"]
        no_subtests = query_params.validated_data["no_subtests"]
        base_parent_signature = query_params.validated_data["base_parent_signature"]
        new_parent_signature = query_params.validated_data["new_parent_signature"]
        replicates = query_params.validated_data["replicates"]
        test_version = query_params.validated_data["test_version"]
        number_of_data_points = query_params.validated_data["number_of_data_points"]

        try:
            new_push = models.Push.objects.get(revision=new_rev, repository__name=new_repo_name)
        except models.Push.DoesNotExist:
            return Response(
                f"No new push with revision {new_rev} from repo {new_repo_name}.",
                status=HTTP_400_BAD_REQUEST,
            )

        try:
            base_push, start_day, end_day = None, None, None
            if base_rev:
                base_push = models.Push.objects.get(
                    revision=base_rev, repository__name=base_repo_name
                )
                # Dynamically calculate a time interval based on the base and new push
                interval = self._get_interval(base_push, new_push)
            else:
                # Comparing without a base needs a timerange from which to gather the data needed
                # based on the interval param received, which can be last day or last 2/ 7/ 14 /30 /90 days or last year
                start_day = datetime.datetime.utcfromtimestamp(
                    int(to_timestamp(str(new_push.time)) - int(interval))
                )
                end_day = new_push.time
        except models.Push.DoesNotExist:
            return Response(
                f"No base push with revision {base_rev} from repo {base_repo_name}.",
                status=HTTP_400_BAD_REQUEST,
            )

        push_timestamp = self._get_push_timestamp(base_push, new_push)

        base_signatures = self._get_signatures(
            base_repo_name, framework, base_parent_signature, interval, no_subtests
        )

        new_signatures = self._get_signatures(
            new_repo_name, framework, new_parent_signature, interval, no_subtests
        )

        base_perf_data = self._get_perf_data(
            base_repo_name,
            base_rev,
            base_signatures,
            interval,
            start_day,
            end_day,
            number_of_data_points,
        )
        new_perf_data = self._get_perf_data(
            new_repo_name,
            new_rev,
            new_signatures,
            interval,
            None,
            None,
            number_of_data_points,
        )

        option_collection_map = perfcompare_utils.get_option_collection_map()

        base_grouped = self._get_grouped_perf_data(base_perf_data)
        new_grouped = self._get_grouped_perf_data(new_perf_data)

        statistics_base_grouped_data = base_grouped.values
        statistics_new_grouped_data = new_grouped.values
        if replicates:
            statistics_base_grouped_data = base_grouped.replicates
            statistics_new_grouped_data = new_grouped.replicates

        base_signatures_map = self._get_signatures_map(
            base_signatures, statistics_base_grouped_data, option_collection_map
        )
        new_signatures_map = self._get_signatures_map(
            new_signatures, statistics_new_grouped_data, option_collection_map
        )

        header_names = list(set(base_signatures_map.header_names + new_signatures_map.header_names))
        header_names.sort()
        platforms = set(base_signatures_map.platforms + new_signatures_map.platforms)

        base = _RepoPerfData(
            signatures_map=base_signatures_map.map,
            values=base_grouped.values,
            replicates=base_grouped.replicates,
            stats=statistics_base_grouped_data,
            job_ids=base_grouped.job_ids,
            rev=base_rev,
            repo_name=base_repo_name,
        )
        new = _RepoPerfData(
            signatures_map=new_signatures_map.map,
            values=new_grouped.values,
            replicates=new_grouped.replicates,
            stats=statistics_new_grouped_data,
            job_ids=new_grouped.job_ids,
            rev=new_rev,
            repo_name=new_repo_name,
        )
        comparison_inputs = _ComparisonData(
            base=base,
            new=new,
            option_collection_map=option_collection_map,
            framework=framework,
            push_timestamp=push_timestamp,
        )

        alerts_by_signature = self._get_alerts_by_signature(new_push)

        # Process results based on test version
        cache_key = None
        if test_version == "mann-whitney-u":
            cache_key = self._compute_mwu_cache_key(
                comparison_inputs,
                interval,
                no_subtests,
                base_parent_signature,
                new_parent_signature,
                replicates,
                base_signatures,
                new_signatures,
            )

            cached = PerfCompareMwuCache.objects.filter(hash_key=cache_key).first()
            if cached:
                self._add_alerts(cached.results, alerts_by_signature)
                return Response(data=cached.results)

            comparison_results = PerfCompareResults._process_mann_whitney_u(
                comparison_inputs, header_names, platforms
            )
        else:
            comparison_results = PerfCompareResults._process_student_t(
                comparison_inputs, header_names, platforms
            )

        serializer = self.get_serializer(comparison_results, many=True)
        serialized_data = serializer.data

        if test_version == "mann-whitney-u":
            json_safe_data = json.loads(json.dumps(serialized_data, cls=DecimalEncoder))
            PerfCompareMwuCache.objects.get_or_create(hash_key=cache_key, results=json_safe_data)

        return Response(data=self._add_alerts(serialized_data, alerts_by_signature))

    @staticmethod
    def _get_alerts_by_signature(
        new_push: models.Push,
    ) -> dict[int, Sequence[dict[str, int]]]:
        """
        Map signature id -> every alert on new_push for that test, as
        {"id": alert id, "summary_id": id of the summary tracking it}.
        Reassigned alerts belong to the push of the summary they were moved to.
        Downstream alerts stay on their own push and point to the upstream summary.
        Invalid alerts are ignored.
        """
        # Resolve the push's summaries first so the alert lookup below can use the
        # indexed summary_id/related_summary_id columns instead of scanning all alerts.
        summaries_on_push = list(
            PerformanceAlertSummary.objects.filter(push=new_push).values_list("id", flat=True)
        )
        if not summaries_on_push:
            return {}

        alerts = (
            PerformanceAlert.objects.filter(
                (Q(summary_id__in=summaries_on_push) & ~Q(status=PerformanceAlert.REASSIGNED))
                | Q(status=PerformanceAlert.REASSIGNED, related_summary_id__in=summaries_on_push)
            )
            .exclude(status=PerformanceAlert.INVALID)
            # stable order of the alerts listed for a test
            .order_by("id")
        )
        alerts_by_signature: dict[int, list[dict[str, int]]] = defaultdict(list)
        for alert_id, signature_id, summary_id, related_summary_id in alerts.values_list(
            "id", "series_signature_id", "summary_id", "related_summary_id"
        ):
            alerts_by_signature[signature_id].append(
                {"id": alert_id, "summary_id": related_summary_id or summary_id}
            )
        return dict(alerts_by_signature)

    @staticmethod
    def _add_alerts(
        rows: MutableSequence[dict], alerts_by_signature: dict[int, Sequence[dict[str, int]]]
    ) -> MutableSequence[dict]:
        for row in rows:
            row["alerts"] = alerts_by_signature.get(row["new_signature_id"], [])
        return rows

    @staticmethod
    def _comparison_pairs(
        comparison_inputs: _ComparisonData, header_names: Sequence[str], platforms: set[str]
    ) -> Iterator[ComparisonRow]:
        """Yield a ComparisonRow for each (header, platform) pair that has results."""
        for header in header_names:
            for platform in platforms:
                row = PerfCompareResults._build_common_result(comparison_inputs, header, platform)
                if row is not None:
                    yield row

    @staticmethod
    def _process_mann_whitney_u(
        comparison_inputs: _ComparisonData,
        header_names: Sequence[str],
        platforms: set[str],
    ) -> Sequence[dict]:
        """
        Process performance comparison results using Mann-Whitney U test with parallel processing.
        """
        tasks = [
            MwuTask(row=row)
            for row in PerfCompareResults._comparison_pairs(
                comparison_inputs, header_names, platforms
            )
        ]

        # Use 'fork' context explicitly because Python 3.14+ defaults to 'forkserver'
        # which deadlocks when used within a Django process.
        workers = multiprocessing.cpu_count()
        logger.warning(f"Workers used for MWU analysis: {workers}")
        ctx = multiprocessing.get_context("fork")
        with ctx.Pool(processes=workers) as pool:
            results = pool.map(PerfCompareResults._process_mann_whitney_task, tasks)

        return results

    @staticmethod
    def _process_student_t(
        comparison_inputs: _ComparisonData, header_names: Sequence[str], platforms: set[str]
    ) -> Sequence[dict]:
        """
        Process performance comparison results using Student's t-test (sequential processing).
        """
        results = []
        for row in PerfCompareResults._comparison_pairs(comparison_inputs, header_names, platforms):
            lower_is_better = row.lower_is_better
            stats_base = row.stats_base
            stats_new = row.stats_new
            header = row.header
            common = row.common
            # Calculate Student's t-test specific data
            base_runs_count = len(stats_base)
            new_runs_count = len(stats_new)
            is_complete = base_runs_count and new_runs_count

            base_avg_value = perfcompare_utils.get_avg(stats_base, header)
            base_stddev = perfcompare_utils.get_stddev(stats_base, header)
            base_median_value = perfcompare_utils.get_median(stats_base)
            new_avg_value = perfcompare_utils.get_avg(stats_new, header)
            new_stddev = perfcompare_utils.get_stddev(stats_new, header)
            new_median_value = perfcompare_utils.get_median(stats_new)
            base_stddev_pct = perfcompare_utils.get_stddev_pct(base_avg_value, base_stddev)
            new_stddev_pct = perfcompare_utils.get_stddev_pct(new_avg_value, new_stddev)
            confidence = perfcompare_utils.get_abs_ttest_value(stats_base, stats_new)
            confidence_text = perfcompare_utils.get_confidence_text(confidence)
            delta_value = perfcompare_utils.get_delta_value(new_avg_value, base_avg_value)
            delta_percentage = perfcompare_utils.get_delta_percentage(delta_value, base_avg_value)
            magnitude = perfcompare_utils.get_magnitude(delta_percentage)
            new_is_better = perfcompare_utils.is_new_better(delta_value, lower_is_better)
            is_confident = perfcompare_utils.is_confident(
                base_runs_count, new_runs_count, confidence
            )
            more_runs_are_needed = perfcompare_utils.more_runs_are_needed(
                is_complete, is_confident, base_runs_count
            )
            class_name = perfcompare_utils.get_class_name(
                new_is_better, base_avg_value, new_avg_value, confidence
            )

            is_improvement = class_name == "success"
            is_regression = class_name == "danger"
            is_meaningful = class_name == ""

            row_result = {
                **common,
                "base_avg_value": base_avg_value,
                "new_avg_value": new_avg_value,
                "base_median_value": base_median_value,
                "new_median_value": new_median_value,
                "base_stddev": base_stddev,
                "new_stddev": new_stddev,
                "confidence": confidence,
                "confidence_text": confidence_text,
                "delta_value": delta_value,
                "delta_percentage": delta_percentage,
                "magnitude": magnitude,
                "new_is_better": new_is_better,
                "lower_is_better": lower_is_better,
                "is_confident": is_confident,
                "more_runs_are_needed": more_runs_are_needed,
                "is_improvement": is_improvement,
                "is_regression": is_regression,
                "is_meaningful": is_meaningful,
                "base_stddev_pct": base_stddev_pct,
                "new_stddev_pct": new_stddev_pct,
            }

            results.append(row_result)

        return results

    @staticmethod
    def _build_common_result(
        comparison_inputs: _ComparisonData, header: str, platform: str
    ) -> ComparisonRow | None:
        """
        Build the common result shared between Mann-Whitney U and Student's t-test
        processing.

        Returns a ComparisonRow, or None when neither revision has data for this
        (header, platform) pair.
        """
        sig_identifier = perfcompare_utils.get_sig_identifier(header, platform)
        base_sig = comparison_inputs.base.signatures_map.get(sig_identifier, {})
        base_sig_id = base_sig.get("id", None)
        new_sig = comparison_inputs.new.signatures_map.get(sig_identifier, {})
        new_sig_id = new_sig.get("id", None)

        # Get signature-based properties
        sig_info = PerfCompareResults._get_signature_based_properties(
            base_sig or new_sig, comparison_inputs.option_collection_map
        )

        # Extract performance data
        base_perf_data_values = comparison_inputs.base.values.get(base_sig_id, [])
        new_perf_data_values = comparison_inputs.new.values.get(new_sig_id, [])
        base_perf_data_replicates = comparison_inputs.base.replicates.get(base_sig_id, [])
        new_perf_data_replicates = comparison_inputs.new.replicates.get(new_sig_id, [])
        statistics_base_perf_data = comparison_inputs.base.stats.get(base_sig_id, [])
        statistics_new_perf_data = comparison_inputs.new.stats.get(new_sig_id, [])

        # Check if there are no results to show
        base_runs_count = len(statistics_base_perf_data)
        new_runs_count = len(statistics_new_perf_data)
        has_results = base_runs_count or new_runs_count
        if not has_results:
            return None

        # Build common result dictionary (contains only data both test versions use)
        is_complete = base_runs_count and new_runs_count
        common_result = {
            "base_rev": comparison_inputs.base.rev,
            "new_rev": comparison_inputs.new.rev,
            "header_name": header,
            "platform": platform,
            "base_app": base_sig.get("application", ""),
            "new_app": new_sig.get("application", ""),
            "suite": sig_info.suite,
            "test": sig_info.test,
            "is_complete": is_complete,
            "framework_id": comparison_inputs.framework,
            "option_name": sig_info.option_name,
            "extra_options": sig_info.extra_options,
            "base_repository_name": comparison_inputs.base.repo_name,
            "new_repository_name": comparison_inputs.new.repo_name,
            "base_measurement_unit": base_sig.get("measurement_unit", ""),
            "new_measurement_unit": new_sig.get("measurement_unit", ""),
            "base_runs": base_perf_data_values,
            "new_runs": new_perf_data_values,
            "base_runs_replicates": base_perf_data_replicates,
            "new_runs_replicates": new_perf_data_replicates,
            "graphs_link": PerfCompareResults._create_graph_links(
                comparison_inputs.base.repo_name,
                comparison_inputs.new.repo_name,
                comparison_inputs.base.rev,
                comparison_inputs.new.rev,
                str(comparison_inputs.framework),
                comparison_inputs.push_timestamp,
                str(sig_info.signature_hash),
            ),
            "base_retriggerable_job_ids": comparison_inputs.base.job_ids.get(base_sig_id, []),
            "new_retriggerable_job_ids": comparison_inputs.new.job_ids.get(new_sig_id, []),
            "base_parent_signature": base_sig.get("parent_signature_id", None),
            "new_parent_signature": new_sig.get("parent_signature_id", None),
            "base_signature_id": base_sig_id,
            "new_signature_id": new_sig_id,
            "has_subtests": (
                base_sig.get("has_subtests", None) or new_sig.get("has_subtests", None)
            ),
        }

        return ComparisonRow(
            stats_base=statistics_base_perf_data,
            stats_new=statistics_new_perf_data,
            header=header,
            lower_is_better=sig_info.lower_is_better,
            common=common_result,
        )

    @staticmethod
    def _get_signature_based_properties(
        sig: dict[str, Any], option_collection_map: dict[int, str]
    ) -> SignatureInfo:
        option_collection_id = sig.get("option_collection_id", "")

        return SignatureInfo(
            extra_options=sig.get("extra_options", ""),
            lower_is_better=sig.get("lower_is_better", ""),
            option_name=option_collection_map.get(option_collection_id, ""),
            signature_hash=sig.get("signature_hash", ""),
            suite=sig.get("suite", ""),
            test=sig.get("test", ""),
        )

    @staticmethod
    def _get_push_timestamp(base_push: models.Push | None, new_push: models.Push) -> int:
        # This function will determine the right push time stamp to assign a revision.
        # It will do this by comparing timestamps with ph_time_ranges
        new_push_timestamp = new_push.time

        timestamps = [new_push_timestamp]
        if base_push:
            base_push_timestamp = base_push.time
            timestamps.append(base_push_timestamp)

        timeranges = perfcompare_utils.PERFHERDER_TIMERANGES
        values = []

        date_now = (time.time() * 1000) / 1000.0
        for ts in timestamps:
            ph_value = date_now - to_timestamp(str(ts))
            for ph_range in timeranges:
                if ph_value < ph_range["value"]:
                    values.append(ph_range["value"])
                    break
        return max(values)

    @staticmethod
    def _get_perf_data(
        repository_name: str,
        revision: str | None,
        signatures: QuerySet,
        interval: int | None,
        startday: datetime.datetime | None,
        endday: datetime.datetime | None,
        number_of_data_points: int | None,
    ) -> QuerySet:
        signature_ids = [signature["id"] for signature in list(signatures)]
        perf_data = PerformanceDatum.objects.select_related("push", "repository").filter(
            signature_id__in=signature_ids,
            repository__name=repository_name,
        )
        if revision:
            perf_data = perf_data.filter(push__revision=revision)
        elif interval and not startday and not endday:
            perf_data = perf_data.filter(
                push_timestamp__gt=datetime.datetime.utcfromtimestamp(
                    int(time.time() - int(interval))
                )
            )
        else:
            perf_data = perf_data.filter(push_timestamp__gt=startday, push_timestamp__lt=endday)

        if number_of_data_points:
            limited_pks = (
                perf_data.annotate(
                    row_number=Window(
                        expression=RowNumber(),
                        partition_by=[F("signature_id")],
                        order_by=[F("push_timestamp").desc(), F("id").desc()],
                    )
                )
                .filter(row_number__lte=number_of_data_points)
                .values("pk")
            )
            return PerformanceDatum.objects.filter(pk__in=Subquery(limited_pks)).order_by(
                "signature_id", "-push_timestamp", "-id"
            )
        return perf_data

    @staticmethod
    def _get_signatures(
        repository_name: str,
        framework: int | None,
        parent_signature: str | None,
        interval: int | None,
        no_subtests: bool,
    ) -> QuerySet:
        signatures = PerformanceSignature.objects.select_related("repository", "platform").filter(
            repository__name=repository_name
        )
        signatures = signatures.filter(parent_signature__isnull=no_subtests)
        if framework:
            signatures = signatures.filter(framework__id=framework)
        if parent_signature:
            signatures = signatures.filter(parent_signature_id=parent_signature)
        if interval:
            signatures = signatures.filter(
                last_updated__gte=datetime.datetime.utcfromtimestamp(
                    int(time.time() - int(interval))
                )
            )
        signatures = signatures.values(
            "framework_id",
            "id",
            "lower_is_better",
            "has_subtests",
            "extra_options",
            "suite",
            "signature_hash",
            "platform__platform",
            "test",
            "option_collection_id",
            "parent_signature_id",
            "repository_id",
            "measurement_unit",
            "application",
        )
        return signatures

    @staticmethod
    def _create_graph_links(
        base_repo_name: str,
        new_repo_name: str,
        base_revision: str | None,
        new_revision: str | None,
        framework: str,
        time_range: int,
        signature: str,
    ) -> str:
        highlighted_revision_key = "highlightedRevisions"
        time_range_key = "timerange"
        series_key = "series"

        highlighted_revisions_params = []
        if base_revision:
            highlighted_revisions_params.append((highlighted_revision_key, base_revision[:12]))
        if new_revision:
            highlighted_revisions_params.append((highlighted_revision_key, new_revision[:12]))

        encoded = urlencode(highlighted_revisions_params)
        graph_link = f"graphs?{encoded}"

        if new_repo_name == base_repo_name:
            # if repo for base and new are not the same then make diff
            # series data one for each repo, else generate one
            repo_value = ",".join([new_repo_name, signature, "1", framework])
            encoded = urlencode({series_key: repo_value})
            graph_link = f"{graph_link}&{encoded}"
        else:
            # if repos selected are not the same
            base_repo_value = ",".join([base_repo_name, signature, "1", framework])
            new_repo_value = ",".join([new_repo_name, signature, "1", framework])
            encoded = urlencode([(series_key, base_repo_value), (series_key, new_repo_value)])
            graph_link = f"{graph_link}&{encoded}"

        encoded = urlencode({time_range_key: time_range})
        graph_link = f"{graph_link}&{encoded}"

        return f"https://treeherder.mozilla.org/perfherder/{graph_link}"

    @staticmethod
    def _get_interval(base_push: models.Push, new_push: models.Push) -> int:
        base_push_timestamp = base_push.time
        new_push_timestamp = new_push.time

        date_now = (time.time() * 1000) / 1000.0
        time_range = min(base_push_timestamp, new_push_timestamp)
        time_range = round(date_now - to_timestamp(str(time_range)))

        ph_ranges = perfcompare_utils.PERFHERDER_TIMERANGES
        for ph_range in ph_ranges:
            if ph_range["value"] >= time_range:
                new_time_range = ph_range["value"]
                break
        return new_time_range

    @staticmethod
    def _get_grouped_perf_data(perf_data: QuerySet) -> GroupedPerfData:
        grouped_replicate_values = defaultdict(list)
        grouped_values = defaultdict(list)
        grouped_job_ids = defaultdict(list)
        for signature_id, value, job_id, replicate_value in perf_data.values_list(
            "signature_id", "value", "job_id", "performancedatumreplicate__value"
        ):
            if value is not None:
                grouped_values[signature_id].append(value)
                grouped_job_ids[signature_id].append(job_id)
            if replicate_value is not None:
                grouped_replicate_values[signature_id].append(replicate_value)
            else:
                grouped_replicate_values[signature_id].append(value)
        return GroupedPerfData(
            values=grouped_values,
            job_ids=grouped_job_ids,
            replicates=grouped_replicate_values,
        )

    @staticmethod
    def _get_signatures_map(
        signatures: QuerySet, grouped_values: dict, option_collection_map: dict
    ) -> SignaturesMap:
        """
        @return: SignaturesMap - mapping of all the signatures for easy access and
                 matching, plus the header names and platforms for all given signatures
        """
        header_names = []
        platforms = []
        signatures_map = {}
        for signature in signatures:
            suite = signature["suite"]
            test = signature["test"]
            extra_options = signature["extra_options"]
            application = signature["application"]
            option_name = option_collection_map[signature["option_collection_id"]]
            test_suite = perfcompare_utils.get_test_suite(suite, test)
            platform = signature["platform__platform"]
            header = perfcompare_utils.get_header_name(
                extra_options, option_name, test_suite, application
            )
            sig_identifier = perfcompare_utils.get_sig_identifier(header, platform)

            if sig_identifier not in signatures_map or (
                sig_identifier in signatures_map
                and len(grouped_values.get(signature["id"], [])) != 0
            ):
                signatures_map[sig_identifier] = signature
            header_names.append(header)
            platforms.append(platform)

        return SignaturesMap(
            map=signatures_map,
            header_names=header_names,
            platforms=platforms,
        )

    """
    _process_new_stats does the following for base and new:
    1. calculate basic statistics, mean, median, variance, standard deviation, average, min, max
    2. Runs a Shapiro-Wilk normality test, is it normal and interpretation
    3. Runs a Kolmogorov-Smirnov test for goodness of fit, is fit good and interpretation
    4. Runs a Mann-Whitney U test test null hypothesis, data between two base and new, calculates p-value
    5. Calculate Cliff's delta and interpretation, check if new is better than base based on delta and lower_is_better
    6. Interpret Common Language Effect Size, with p-value and p-threshold (.05), calculate statistical effect and significance with what level of confidence interval
    7. Estimate out KDE with Silverman bandwidth, check if multimodal or irregular, calc interpretation if regressed, improved, or neutral
    8. Plot KDE with ISJ bandwidth to reduce smoothing
    """

    @staticmethod
    def _process_mann_whitney_task(task: MwuTask) -> dict:
        """
        Process a single mann-whitney-u test task for parallel execution.
        This is a static method so it can be pickled by multiprocessing.
        """
        # Suppress warnings during statistical processing to avoid cluttering output
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            new_stats = PerfCompareResults._process_stats(
                task.row.stats_base,
                task.row.stats_new,
                task.row.header,
                task.row.lower_is_better,
                remove_outliers=False,
            )

        row_result = {
            **task.row.common,
            **new_stats,
        }
        return row_result

    @staticmethod
    def _process_stats(
        base_rev_data: Sequence[float],
        new_rev_data: Sequence[float],
        header: str,
        lower_is_better: bool | str,
        remove_outliers: bool = stats.ENABLE_REMOVE_OUTLIERS,
        pvalue_threshold: float = stats.PVALUE_THRESHOLD,
    ) -> dict:
        # extract data, potentially removing outliers
        if remove_outliers:
            base_rev_data = stats.remove_outliers(base_rev_data)
            new_rev_data = stats.remove_outliers(new_rev_data)

        if not base_rev_data:
            base_rev_data = []

        if not new_rev_data:
            new_rev_data = []

        # get basic statistics for both base and new with mean, median, variance, standard deviation, standard deviation percentage, min, max

        base_min = float(np.min(base_rev_data)) if len(base_rev_data) > 0 else 0
        base_max = float(np.max(base_rev_data)) if len(base_rev_data) > 0 else 0
        base_variance = float(np.var(base_rev_data)) if base_rev_data else 0
        base_mean = perfcompare_utils.get_avg(base_rev_data, header)
        base_stddev = perfcompare_utils.get_stddev(base_rev_data, header)
        base_median = float(np.median(base_rev_data)) if base_rev_data else 0

        new_min = float(np.min(new_rev_data)) if len(new_rev_data) > 0 else 0
        new_max = float(np.max(new_rev_data)) if len(new_rev_data) > 0 else 0
        new_variance = float(np.var(new_rev_data)) if new_rev_data else 0
        new_mean = perfcompare_utils.get_avg(new_rev_data, header)
        new_stddev = perfcompare_utils.get_stddev(new_rev_data, header)
        new_median = float(np.median(new_rev_data)) if new_rev_data else 0

        # Basic statistics, normality test"
        # Shapiro-Wilk test
        # Statistical test for normality — checks whether a dataset is normally distributed.
        # <https://en.wikipedia.org/wiki/Shapiro%E2%80%93Wilk_test>
        # Is both a classic Gaussian distribution or classic bell curve

        shapiro_results_base, shapiro_results_new, shapiro_warning = (
            stats.interpret_normality_shapiro_wilk(base_rev_data, new_rev_data, pvalue_threshold)
        )

        # Kolmogorov-Smirnov test for goodness of fit
        ks_test, ks_warning = stats.interpret_ks_test(base_rev_data, new_rev_data, pvalue_threshold)

        # Mann-Whitney U test, two sided because we're never quite sure what of
        # the intent of the patch, as things stand
        # Tests the null hypothesis that the distributions of the two are identical
        (
            mann_whitney,
            mann_stat,
            mann_pvalue,
            is_significant,
        ) = stats.interpret_mann_whitneyu(base_rev_data, new_rev_data, pvalue_threshold)

        # Cliff's delta to take into account effect size:
        # https://www.researchgate.net/post/What_is_the_most_appropriate_effect_size_type_for_mann_whitney_u_analysis
        # https://www.researchgate.net/publication/262763337_Cliff's_Delta_Calculator_A_non-parametric_effect_size_program_for_two_groups_of_observations
        # https://stats.stackexchange.com/questions/450495/cliffs-delta-in-python
        # https://github.com/neilernst/cliffsDelta
        c_delta = None
        # Handle for empty data sets
        if len(base_rev_data) >= 1 and len(new_rev_data) >= 1:
            c_delta, _ = cliffs_delta(base_rev_data, new_rev_data)
        # interpret effect size
        cliffs_interpretation, is_effect_meaningful = stats.interpret_effect_size(c_delta)

        # returns CLES
        cles_obj, is_base_greater = stats.interpret_cles(
            mann_stat,
            new_rev_data,
            base_rev_data,
        )

        direction, _ = stats.is_new_better(
            is_effect_meaningful, is_base_greater, is_significant, lower_is_better
        )

        if cles_obj:
            cles_obj["cles_direction"] = direction

        stats_data = {
            "base_standard_stats": {
                "min": base_min,
                "max": base_max,
                "mean": base_mean,
                "median": base_median,
                "variance": base_variance,
                "stddev": base_stddev,
            },
            "new_standard_stats": {
                "min": new_min,
                "max": new_max,
                "mean": new_mean,
                "median": new_median,
                "variance": new_variance,
                "stddev": new_stddev,
            },
            # i.i.d tests: Shapiro-Wilk, Kolmogorov-Smirnov and Mann-Whitney
            # Shapiro-Wilk: Normality test
            "shapiro_wilk_test_base": shapiro_results_base,
            "shapiro_wilk_test_new": shapiro_results_new,
            "shapiro_wilk_warnings": shapiro_warning,
            # Kolmogorov-Smirnov: Test for goodness of fit
            "ks_test": ks_test,
            "ks_warning": ks_warning,
            # Mann-Whitney-U: Tests the null hypothesis, calculate P-Value
            "mann_whitney_test": mann_whitney,
            # cliffs delta
            "cliffs_delta": c_delta,
            "cliffs_interpretation": cliffs_interpretation,
            # CLES: Common Language Effect Size, a lot of interpretation esp from Mann-Whitney U
            "cles": cles_obj,
            # short form summary based on former tests shapiro, etc...
            "lower_is_better": lower_is_better,
            "direction_of_change": direction,  # 'no change', 'improvement', or 'regression'
        }

        return stats_data

    @staticmethod
    def _compute_mwu_cache_key(
        comparison_inputs: _ComparisonData,
        interval: int | None,
        no_subtests: bool,
        base_parent_signature: str | None,
        new_parent_signature: str | None,
        replicates: bool,
        base_signatures: QuerySet,
        new_signatures: QuerySet,
    ) -> str:
        base_sig_ids = sorted(str(s["id"]) for s in base_signatures)
        new_sig_ids = sorted(str(s["id"]) for s in new_signatures)
        total_data_points = sum(len(v) for v in comparison_inputs.base.stats.values()) + sum(
            len(v) for v in comparison_inputs.new.stats.values()
        )
        key_components = {
            "base_rev": comparison_inputs.base.rev,
            "new_rev": comparison_inputs.new.rev,
            "base_repo": comparison_inputs.base.repo_name,
            "new_repo": comparison_inputs.new.repo_name,
            "framework": comparison_inputs.framework,
            "interval": interval,
            "no_subtests": no_subtests,
            "base_parent_signature": base_parent_signature,
            "new_parent_signature": new_parent_signature,
            "replicates": replicates,
            "base_sig_ids": base_sig_ids,
            "new_sig_ids": new_sig_ids,
            "total_data_points": total_data_points,
        }
        return hashlib.sha256(json.dumps(key_components, sort_keys=True).encode()).hexdigest()


class DecimalEncoder(json.JSONEncoder):
    def default(self, obj: Any) -> Any:
        if isinstance(obj, Decimal):
            return float(obj)
        return super().default(obj)


class TestSuiteHealthViewSet(viewsets.ViewSet):
    renderer_classes = [ORJSONRenderer]

    def list(self, request: Request) -> Response:
        query_params = TestSuiteHealthParamsSerializer(data=request.query_params)
        if not query_params.is_valid():
            return Response(data=query_params.errors, status=HTTP_400_BAD_REQUEST)

        framework_id = query_params.validated_data["framework"]
        query_set = (
            PerformanceSignature.objects.prefetch_related("performancealert")
            .filter(framework_id=framework_id, parent_signature_id=None)
            .values("suite", "test")
            .annotate(repositories=GroupConcat("repository_id", distinct=True))
            .annotate(platforms=GroupConcat("platform_id", distinct=True))
            .annotate(total_alerts=Count("performancealert"))
            .annotate(
                total_regressions=Count(
                    Case(When(performancealert__is_regression=1, then=Value(1)))
                )
            )
            .annotate(
                total_untriaged=Count(
                    Case(When(performancealert__status=PerformanceAlert.UNTRIAGED, then=Value(1)))
                )
            )
            .order_by("suite", "test")
        )

        serializer = TestSuiteHealthSerializer(query_set, many=True)
        return Response(data=serializer.data)
