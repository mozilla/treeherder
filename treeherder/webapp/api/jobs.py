import datetime
import logging

import django_filters
from dateutil import parser
from django.conf import settings
from django.core.exceptions import ObjectDoesNotExist
from django.db import models as django_models
from rest_framework import viewsets
from rest_framework.decorators import action
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from rest_framework.reverse import reverse
from rest_framework.status import HTTP_400_BAD_REQUEST, HTTP_404_NOT_FOUND

from treeherder.log_parser.artifactbuilders import ArtifactBuilderBase
from treeherder.model.error_summary import get_error_summary, get_line_bug_suggestions
from treeherder.model.models import (
    Job,
    JobGroup,
    JobLog,
    JobType,
    MachinePlatform,
    OptionCollection,
    Repository,
    TextLogError,
)
from treeherder.webapp.api import pagination, serializers
from treeherder.webapp.api.utils import CharInFilter, NumberInFilter, to_timestamp

logger = logging.getLogger(__name__)


def build_ref_map(model, ids, fields):
    """
    Batch-fetch a ``{id: {field: value}}`` map for a small set of reference-table
    ids via a single indexed primary-key query (``WHERE id IN (...)``).

    This replaces the per-row SQL join to large reference tables (job_type in
    particular has ~70k rows, so the planner hash-scans the whole table to join
    it). By collecting the FK ids actually present on the page and fetching only
    those rows, the cost scales with the page's distinct reference values
    (median ~27 per push) instead of the whole table, and needs no cache/TTL.
    """
    if not ids:
        return {}
    return {row["id"]: row for row in model.objects.filter(id__in=ids).values("id", *fields)}


class JobFilter(django_filters.FilterSet):
    """
    We use this gigantic class to provide the same filtering interface
    as the previous jobs API
    """

    id = django_filters.NumberFilter(field_name="id")
    id__in = NumberInFilter(field_name="id", lookup_expr="in")
    tier__in = NumberInFilter(field_name="tier", lookup_expr="in")
    push_id__in = NumberInFilter(field_name="push_id", lookup_expr="in")
    job_guid = django_filters.CharFilter(field_name="guid")
    job_guid__in = CharInFilter(field_name="guid", lookup_expr="in")
    build_architecture = django_filters.CharFilter(field_name="build_platform__architecture")
    build_os = django_filters.CharFilter(field_name="build_platform__os_name")
    build_platform = django_filters.CharFilter(field_name="build_platform__platform")
    build_system_type = django_filters.CharFilter(field_name="signature__build_system_type")
    job_group_id = django_filters.NumberFilter(field_name="job_group_id")
    job_group_name = django_filters.CharFilter(field_name="job_group__name")
    job_group_symbol = django_filters.CharFilter(field_name="job_group__symbol")
    job_type_name = django_filters.CharFilter(field_name="job_type__name")
    job_type_symbol = django_filters.CharFilter(field_name="job_type__symbol")
    machine_name = django_filters.CharFilter(field_name="machine__name")
    machine_platform_architecture = django_filters.CharFilter(
        field_name="machine_platform__architecture"
    )
    machine_platform_os = django_filters.CharFilter(field_name="machine_platform__os_name")
    platform = django_filters.CharFilter(field_name="machine_platform__platform")
    ref_data_name = django_filters.CharFilter(field_name="signature__name")
    signature = django_filters.CharFilter(field_name="signature__signature")
    task_id = django_filters.CharFilter(field_name="taskcluster_metadata__task_id")
    retry_id = django_filters.NumberFilter(field_name="taskcluster_metadata__retry_id")

    class Meta:
        model = Job
        fields = {
            "option_collection_hash": ["exact"],
            "build_platform_id": ["exact"],
            "failure_classification_id": ["exact"],
            "job_type_id": ["exact"],
            "job_group_id": ["exact"],
            "reason": ["exact"],
            "state": ["exact"],
            "result": ["exact"],
            "who": ["exact"],
            "tier": ["lt", "lte", "exact", "gt", "gte"],
            "id": ["lt", "lte", "exact", "gt", "gte"],
            "push_id": ["lt", "lte", "exact", "gt", "gte"],
            "last_modified": ["lt", "lte", "exact", "gt", "gte"],
            "submit_time": ["lt", "lte", "exact", "gt", "gte"],
            "start_time": ["lt", "lte", "exact", "gt", "gte"],
            "end_time": ["lt", "lte", "exact", "gt", "gte"],
        }
        filter_overrides = {
            django_models.DateTimeField: {"filter_class": django_filters.IsoDateTimeFilter}
        }


class JobsViewSet(viewsets.ReadOnlyModelViewSet):
    """
    This viewset is the jobs endpoint.
    """

    # job_type, job_group and machine_platform are intentionally NOT joined:
    # they are resolved from a per-page batch-fetch (see list()/build_ref_map)
    # instead of joining the (large) reference tables on every row.
    _default_select_related = [
        "signature",
        "taskcluster_metadata",
        "push",
    ]
    _query_field_names = [
        "submit_time",
        "start_time",
        "end_time",
        "failure_classification_id",
        "id",
        "job_group_id",
        "job_type_id",
        "last_modified",
        "option_collection_hash",
        "machine_platform_id",
        "push_id",
        "push__revision",
        "result",
        "signature__signature",
        "state",
        "tier",
        "taskcluster_metadata__task_id",
        "taskcluster_metadata__retry_id",
        "taskcluster_metadata__manifest_hash",
        "taskcluster_metadata__manifest_count",
    ]
    _output_field_names = [
        "failure_classification_id",
        "id",
        "job_group_name",
        "job_group_symbol",
        "job_type_name",
        "job_type_symbol",
        "last_modified",
        "platform",
        "push_id",
        "push_revision",
        "result",
        "signature",
        "state",
        "tier",
        "task_id",
        "retry_id",
        "manifest_hash",
        "manifest_count",
        "duration",
        "platform_option",
    ]
    queryset = (
        Job.objects.all()
        .order_by("id")
        .select_related(*_default_select_related)
        .values(*_query_field_names)
    )
    serializer_class = serializers.JobSerializer
    filterset_class = JobFilter
    pagination_class = pagination.JobPagination

    def get_serializer_context(self):
        return {
            "option_collection_map": OptionCollection.objects.get_option_collection_map(),
            # Populated per-page in list() once the page's FK ids are known.
            "job_type_map": {},
            "job_group_map": {},
            "machine_platform_map": {},
        }

    def list(self, request, *args, **kwargs):
        queryset = self.filter_queryset(self.get_queryset())
        page = self.paginate_queryset(queryset)
        if page is None:
            page = list(queryset)

        # Resolve job_type/job_group/machine_platform for just this page's rows
        # via three indexed id__in fetches, rather than joining the reference
        # tables in the main query (see build_ref_map).
        ref_fields = ("name", "symbol")
        context = self.get_serializer_context()
        context["job_type_map"] = build_ref_map(
            JobType, {row["job_type_id"] for row in page}, ref_fields
        )
        context["job_group_map"] = build_ref_map(
            JobGroup, {row["job_group_id"] for row in page}, ref_fields
        )
        context["machine_platform_map"] = build_ref_map(
            MachinePlatform, {row["machine_platform_id"] for row in page}, ("platform",)
        )

        serializer = self.get_serializer(page, many=True, context=context)
        resp = self.get_paginated_response(serializer.data)
        resp.data["job_property_names"] = self._output_field_names
        return Response(resp.data)


class JobsProjectViewSet(viewsets.ViewSet):
    """
    This viewset is the project bound version of the jobs endpoint.
    """

    # data that we want to do select_related on when returning job objects
    # (so we don't have a zillion db queries)
    _default_select_related = [
        "build_platform",
        "job_type",
        "job_group",
        "machine_platform",
        "machine",
        "signature",
        "repository",
        "taskcluster_metadata",
    ]

    _property_query_mapping = [
        ("build_architecture", "build_platform__architecture", None),
        ("build_os", "build_platform__os_name", None),
        ("build_platform", "build_platform__platform", None),
        ("build_platform_id", "build_platform_id", None),
        ("build_system_type", "signature__build_system_type", None),
        ("end_timestamp", "end_time", to_timestamp),
        ("failure_classification_id", "failure_classification_id", None),
        ("id", "id", None),
        ("job_group_description", "job_group__description", None),
        ("job_group_id", "job_group_id", None),
        ("job_group_name", "job_group__name", None),
        ("job_group_symbol", "job_group__symbol", None),
        ("job_guid", "guid", None),
        ("job_type_description", "job_type__description", None),
        ("job_type_id", "job_type_id", None),
        ("job_type_name", "job_type__name", None),
        ("job_type_symbol", "job_type__symbol", None),
        ("last_modified", "last_modified", None),
        ("machine_name", "machine__name", None),
        ("machine_platform_architecture", "machine_platform__architecture", None),
        ("machine_platform_os", "machine_platform__os_name", None),
        ("option_collection_hash", "option_collection_hash", None),
        ("platform", "machine_platform__platform", None),
        ("push_id", "push_id", None),
        ("reason", "reason", None),
        ("ref_data_name", "signature__name", None),
        ("result", "result", None),
        ("result_set_id", "push_id", None),
        ("signature", "signature__signature", None),
        ("start_timestamp", "start_time", to_timestamp),
        ("state", "state", None),
        ("submit_timestamp", "submit_time", to_timestamp),
        ("tier", "tier", None),
        ("who", "who", None),
        ("task_id", "taskcluster_metadata__task_id", None),
        ("retry_id", "taskcluster_metadata__retry_id", None),
    ]

    # Output properties resolved from per-page batch-fetched reference maps
    # (keyed by the job's FK id) instead of joining the reference table. Each
    # maps output-property name -> key within the fetched reference dict.
    _job_group_props = {
        "job_group_description": "description",
        "job_group_name": "name",
        "job_group_symbol": "symbol",
    }
    _job_type_props = {
        "job_type_description": "description",
        "job_type_name": "name",
        "job_type_symbol": "symbol",
    }
    _machine_platform_props = {
        "machine_platform_architecture": "architecture",
        "machine_platform_os": "os_name",
        "platform": "platform",
    }
    _cached_property_names = (
        _job_group_props.keys() | _job_type_props.keys() | _machine_platform_props.keys()
    )
    # Columns fetched directly from the job row. The reference props above are
    # resolved from the batch-fetched maps, so we only need each FK id
    # (job_group_id/job_type_id are already output props; machine_platform_id is
    # added explicitly). Built with a loop rather than a comprehension so it can
    # reference the sibling class attributes (class-body comprehensions get their
    # own scope and cannot see them).
    _direct_query_fields = {"machine_platform_id"}
    for _pq in _property_query_mapping:
        if _pq[0] not in _cached_property_names:
            _direct_query_fields.add(_pq[1])
    del _pq

    def _get_job_list_response(self, job_qs, offset, count, return_type):
        """
        custom method to serialize + format jobs information

        It's worth doing this big ugly thing (as opposed to using
        the django rest framework serializer or whatever) as
        this function is often in the critical path
        """
        option_collection_map = OptionCollection.objects.get_option_collection_map()
        page = list(job_qs[offset : (offset + count)].values(*self._direct_query_fields))

        # Resolve job_type/job_group/machine_platform for just this page's rows
        # via three indexed id__in fetches instead of joining the reference
        # tables (see build_ref_map).
        job_group_map = build_ref_map(
            JobGroup, {row["job_group_id"] for row in page}, ("name", "symbol", "description")
        )
        job_type_map = build_ref_map(
            JobType, {row["job_type_id"] for row in page}, ("name", "symbol", "description")
        )
        machine_platform_map = build_ref_map(
            MachinePlatform,
            {row["machine_platform_id"] for row in page},
            ("platform", "os_name", "architecture"),
        )

        property_names = [pq[0] for pq in self._property_query_mapping]
        results = []
        for row in page:
            platform_option = option_collection_map.get(row["option_collection_hash"], "")
            job_group = job_group_map.get(row["job_group_id"]) or {}
            job_type = job_type_map.get(row["job_type_id"]) or {}
            machine_platform = machine_platform_map.get(row["machine_platform_id"]) or {}

            values = []
            for name, query_field, func in self._property_query_mapping:
                if name in self._job_group_props:
                    value = job_group.get(self._job_group_props[name], "")
                elif name in self._job_type_props:
                    value = job_type.get(self._job_type_props[name], "")
                elif name in self._machine_platform_props:
                    value = machine_platform.get(self._machine_platform_props[name], "")
                else:
                    value = row[query_field]
                    if func:
                        value = func(value)
                values.append(value)

            # append results differently depending on if we are returning
            # a dictionary or a list
            if return_type == "dict":
                results.append(
                    dict(zip(property_names + ["platform_option"], values + [platform_option]))
                )
            else:
                results.append(values + [platform_option])

        response_dict = {"results": results}
        if return_type == "list":
            response_dict.update(
                {
                    "job_property_names": [pq[0] for pq in self._property_query_mapping]
                    + ["platform_option"]
                }
            )

        return response_dict

    def retrieve(self, request, project, pk=None):
        """
        GET method implementation for detail view

        Return a single job with log_references and
        artifact names and links to the artifact blobs.
        """
        try:
            job = Job.objects.select_related(*self._default_select_related).get(
                repository__name=project, id=pk
            )
        except Job.DoesNotExist:
            return Response(f"No job with id: {pk}", status=HTTP_404_NOT_FOUND)

        resp = serializers.JobProjectSerializer(job, read_only=True).data

        resp["resource_uri"] = reverse("jobs-detail", kwargs={"project": project, "pk": pk})
        resp["logs"] = []
        for name, url in JobLog.objects.filter(job=job).values_list("name", "url"):
            resp["logs"].append({"name": name, "url": url})

        platform_option = job.get_platform_option()
        if platform_option:
            resp["platform_option"] = platform_option

        try:
            resp["task_id"] = job.taskcluster_metadata.task_id
            resp["retry_id"] = job.taskcluster_metadata.retry_id
            resp["manifest_hash"] = job.taskcluster_metadata.manifest_hash
            resp["manifest_count"] = job.taskcluster_metadata.manifest_count
            resp["chunk_total"] = job.taskcluster_metadata.chunk_total
            # Keep for backwards compatability
            resp["taskcluster_metadata"] = {
                "task_id": job.taskcluster_metadata.task_id,
                "retry_id": job.taskcluster_metadata.retry_id,
            }
        except ObjectDoesNotExist:
            pass

        return Response(resp)

    def list(self, request, project):
        """
        GET method implementation for list view
        Optional parameters (default):
        - offset (0)
        - count (10)
        - return_type (dict)
        """
        max_jobs_count = 2000

        filter_params = {}

        # various hacks to ensure API backwards compatibility
        for param_key, param_value in request.query_params.items():
            # replace `result_set_id` with `push_id`
            if param_key.startswith("result_set_id"):
                new_param_key = param_key.replace("result_set_id", "push_id")
                filter_params[new_param_key] = param_value
            # convert legacy timestamp parameters to time ones
            elif param_key in ["submit_timestamp", "start_timestamp", "end_timestamp"]:
                new_param_key = param_key.replace("timestamp", "time")
                filter_params[new_param_key] = datetime.datetime.fromtimestamp(float(param_value))
            # sanity check 'last modified'
            elif param_key.startswith("last_modified"):
                try:
                    parser.parse(param_value)
                except ValueError:
                    return Response(
                        f"Invalid date value for `last_modified`: {param_value}",
                        status=HTTP_400_BAD_REQUEST,
                    )
                filter_params[param_key] = param_value
            # default case
            else:
                filter_params[param_key] = param_value

        try:
            offset = int(filter_params.get("offset", 0))
            count = int(filter_params.get("count", 10))
        except ValueError:
            return Response("Invalid value for offset or count", status=HTTP_400_BAD_REQUEST)
        return_type = filter_params.get("return_type", "dict").lower()

        if count > max_jobs_count:
            msg = f"Specified count exceeds API MAX_JOBS_COUNT value: {max_jobs_count}"
            return Response({"detail": msg}, status=HTTP_400_BAD_REQUEST)

        try:
            repository = Repository.objects.get(name=project)
        except Repository.DoesNotExist:
            return Response(
                {"detail": f"No project with name {project}"}, status=HTTP_404_NOT_FOUND
            )
        jobs = JobFilter(
            {k: v for (k, v) in filter_params.items()},
            queryset=Job.objects.filter(repository=repository).select_related(
                *self._default_select_related
            ),
        ).qs

        response_body = self._get_job_list_response(jobs, offset, count, return_type)
        response_body["meta"] = dict(repository=project, offset=offset, count=count)

        return Response(response_body)

    @action(detail=True, methods=["get"])
    def text_log_errors(self, request, project, pk=None):
        """
        Gets a list of error lines associated with this job
        """
        try:
            job = Job.objects.get(repository__name=project, id=pk)
        except Job.DoesNotExist:
            return Response(f"No job with id: {pk}", status=HTTP_404_NOT_FOUND)
        textlog_errors = (
            TextLogError.objects.filter(job=job)
            .select_related("_metadata", "_metadata__failure_line")
            .prefetch_related("classified_failures", "matches")
            .order_by("id")
        )
        return Response(
            serializers.TextLogErrorSerializer(textlog_errors, many=True, read_only=True).data
        )

    @action(detail=True, methods=["get"])
    def bug_suggestions(self, request, project, pk=None):
        """
        Gets a set of bug suggestions for this job
        """
        try:
            job = Job.objects.get(repository__name=project, id=pk)
        except ObjectDoesNotExist:
            return Response(f"No job with id: {pk}", status=HTTP_404_NOT_FOUND)

        return Response(get_error_summary(job))

    @action(detail=True, methods=["post"], permission_classes=[AllowAny])
    def line_bug_suggestions(self, request, project, pk=None):
        """
        Gets bug suggestions for failure lines of this job sent as
        `{"lines": [...]}`, for lines its parsed log does not hold. Read only,
        so anyone may ask; a POST because the lines do not fit in a URL.
        """
        lines = request.data.get("lines") if isinstance(request.data, dict) else None
        if not isinstance(lines, list) or not all(isinstance(line, str) for line in lines):
            return Response("lines must be a list of strings", status=HTTP_400_BAD_REQUEST)

        try:
            job = Job.objects.select_related("push", "repository").get(
                repository__name=project, id=pk
            )
        except ObjectDoesNotExist:
            return Response(f"No job with id: {pk}", status=HTTP_404_NOT_FOUND)

        lines = [
            line[: ArtifactBuilderBase.MAX_LINE_LENGTH]
            for line in lines[: settings.MAX_ERROR_LINES]
        ]
        return Response(get_line_bug_suggestions(job, lines))

    @action(detail=True, methods=["get"])
    def similar_jobs(self, request, project, pk=None):
        """
        Get a list of jobs similar to the one selected.
        """
        try:
            repository = Repository.objects.get(name=project)
        except Repository.DoesNotExist:
            return Response(
                {"detail": f"No project with name {project}"}, status=HTTP_404_NOT_FOUND
            )

        try:
            job = Job.objects.get(repository=repository, id=pk)
        except ObjectDoesNotExist:
            return Response(f"No job with id: {pk}", status=HTTP_404_NOT_FOUND)

        filter_params = request.query_params.copy()

        try:
            offset = int(filter_params.get("offset", 0))
            # we don't need a big page size on this endoint,
            # let's cap it to 50 elements
            count = int(filter_params.get("count", 50))
        except ValueError:
            return Response("Invalid value for offset or count", status=HTTP_400_BAD_REQUEST)

        return_type = filter_params.get("return_type", "dict").lower()

        nosuccess = filter_params.get("nosuccess", False)

        jobs = JobFilter(
            {k: v for (k, v) in filter_params.items()},
            queryset=Job.objects.filter(job_type_id=job.job_type_id, repository=repository)
            .exclude(id=job.id)
            .exclude(result=("success" if nosuccess is not False else None))
            .select_related(*self._default_select_related),
        ).qs

        # similar jobs we want in descending order from most recent
        jobs = jobs.order_by("-push_id", "-start_time")

        response_body = self._get_job_list_response(jobs, offset, count, return_type)
        response_body["meta"] = dict(offset=offset, count=count, repository=project)

        return Response(response_body)
