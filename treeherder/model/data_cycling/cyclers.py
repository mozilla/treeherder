import logging
from abc import ABC, abstractmethod
from datetime import datetime, timedelta

from django.db import OperationalError, connection
from django.db.backends.utils import CursorWrapper
from django.db.models import Count, Q
from django.utils import timezone

from treeherder.model.data_cycling.removal_strategies import RemovalStrategy
from treeherder.model.models import (
    BuildPlatform,
    Group,
    GroupStatus,
    Job,
    JobGroup,
    JobType,
    Machine,
    MachinePlatform,
)
from treeherder.perf.exceptions import MaxRuntimeExceededError, NoDataCyclingAtAllError
from treeherder.perf.models import (
    BackfillReport,
    PerfCompareToken,
    PerformanceAlertSummary,
    PerformanceSignature,
)

from .max_runtime import MaxRuntime
from .utils import has_valid_explicit_days

logger = logging.getLogger(__name__)

TREEHERDER = "treeherder"
PERFHERDER = "perfherder"


class DataCycler(ABC):
    def __init__(
        self, chunk_size: int, sleep_time: int, is_debug: bool = None, days: int = None, **kwargs
    ):
        self.chunk_size = chunk_size
        self.sleep_time = sleep_time
        self.is_debug = is_debug or False

    @abstractmethod
    def cycle(self):
        pass


class TreeherderCycler(DataCycler):
    DEFAULT_CYCLE_INTERVAL = 120  # in days

    def __init__(
        self, chunk_size: int, sleep_time: int, is_debug: bool = None, days: int = None, **kwargs
    ):
        super().__init__(chunk_size, sleep_time, is_debug, **kwargs)
        self.days = days or self.DEFAULT_CYCLE_INTERVAL
        self.cycle_interval = timedelta(days=self.days)

    def cycle(self):
        logger.warning(
            f"Cycling {TREEHERDER.title()} data older than {self.days} days...\n"
            f"Cycling jobs across all repositories"
        )

        try:
            rs_deleted = Job.objects.cycle_data(
                self.cycle_interval, self.chunk_size, self.sleep_time
            )
            logger.warning(f"Deleted {rs_deleted} jobs")
        except OperationalError as e:
            logger.error(f"Error running cycle_data: {e}")

        self._remove_leftovers()

    def _remove_leftovers(self):
        logger.warning("Pruning ancillary data: job types, groups and machines")

        def prune(reference_model, id_name, model, also_used_by=None):
            logger.warning(f"Pruning {model.__name__}s")
            used_ids = (
                reference_model.objects.only(id_name).values_list(id_name, flat=True).distinct()
            )
            unused = model.objects.exclude(id__in=used_ids)
            # some models outlive the jobs they were ingested with (performance
            # data is kept for years, jobs for months), so any other model still
            # referencing them must be honoured as well, or we'd cascade delete it
            for other_model, other_id_name in also_used_by or []:
                unused = unused.exclude(
                    id__in=other_model.objects.only(other_id_name)
                    .values_list(other_id_name, flat=True)
                    .distinct()
                )
            unused_ids = unused.values_list("id", flat=True)

            logger.warning(f"Removing {len(unused_ids)} records from {model.__name__}")

            while len(unused_ids):
                delete_ids = unused_ids[: self.chunk_size]
                logger.warning(f"deleting {len(delete_ids)} of {len(unused_ids)}")
                model.objects.filter(id__in=delete_ids).delete()
                unused_ids = unused_ids[self.chunk_size :]

        prune(Job, "job_type_id", JobType)
        prune(Job, "job_group_id", JobGroup)
        prune(Job, "machine_id", Machine)
        prune(GroupStatus, "group_id", Group)
        prune(Job, "build_platform_id", BuildPlatform)
        prune(
            Job,
            "machine_platform_id",
            MachinePlatform,
            also_used_by=[(PerformanceSignature, "platform_id")],
        )


class PerfherderCycler(DataCycler):
    DEFAULT_MAX_RUNTIME = timedelta(hours=23)

    @has_valid_explicit_days
    def __init__(
        self,
        chunk_size: int,
        sleep_time: int,
        is_debug: bool = None,
        days: int = None,
        strategies: list[RemovalStrategy] = None,
        **kwargs,
    ):
        super().__init__(chunk_size, sleep_time, is_debug)
        self.strategies = strategies or RemovalStrategy.fabricate_all_strategies(
            chunk_size, days=days
        )
        self.timer = MaxRuntime()

    @property
    def max_timestamp(self):
        """
        Returns the most recent timestamp from all strategies.
        """
        strategy = max(self.strategies, key=lambda s: s.max_timestamp)
        return strategy.max_timestamp

    def cycle(self):
        """
        Delete data older than cycle_interval, splitting the target data
        into chunks of chunk_size size.
        """
        logger.warning(f"Cycling {PERFHERDER.title()} data...")
        self.timer.start_timer()

        try:
            for strategy in self.strategies:
                try:
                    logger.warning(f"Cycling data using {strategy.name}...")
                    self._delete_in_chunks(strategy)
                except NoDataCyclingAtAllError as ex:
                    logger.warning(str(ex))

            self._remove_leftovers()
        except MaxRuntimeExceededError as ex:
            logger.warning(ex)

    def _remove_leftovers(self):
        self.__remove_empty_alert_summaries()
        self.__remove_empty_backfill_reports()
        self.__remove_stale_perfcompare_tokens()

    def __remove_empty_alert_summaries(self):
        logger.warning("Removing alert summaries which no longer have any alerts...")
        (
            PerformanceAlertSummary.objects.prefetch_related("alerts", "related_alerts")
            .annotate(
                total_alerts=Count("alerts"),
                total_related_alerts=Count("related_alerts"),
            )
            .filter(
                total_alerts=0,
                total_related_alerts=0,
                # WARNING! Don't change this without proper approval!           #
                # Otherwise we risk deleting data that's actively investigated  #
                # and cripple the perf sheriffing process!                      #
                created__lt=(datetime.now() - timedelta(days=180)),
                #################################################################
            )
            .delete()
        )

    def __remove_empty_backfill_reports(self):
        logger.warning("Removing backfill reports which no longer have any records...")
        four_months_ago = datetime.now() - timedelta(days=120)

        BackfillReport.objects.annotate(total_records=Count("records")).filter(
            created__lt=four_months_ago, total_records=0
        ).delete()

    def __remove_stale_perfcompare_tokens(self):
        """
        Delete PerfCompare tokens that expired or were revoked over a day ago.

        Tokens are re-issued on every SSO renewal (roughly every 15 minutes per
        active user), so these rows pile up quickly. The day of grace keeps a
        short trail for debugging sign-in problems.
        """
        logger.warning("Removing stale PerfCompare tokens...")
        cutoff = timezone.now() - timedelta(days=1)

        PerfCompareToken.objects.filter(Q(expires__lt=cutoff) | Q(revoked_at__lt=cutoff)).delete()

    def _delete_in_chunks(self, strategy: RemovalStrategy):
        any_successful_attempt = False

        with connection.cursor() as cursor:
            while True:
                self.timer.quit_on_timeout()

                try:
                    strategy.remove(using=cursor)
                except Exception as ex:
                    self.__handle_chunk_removal_exception(ex, cursor, any_successful_attempt)
                    break
                else:
                    deleted_rows = cursor.rowcount

                    if deleted_rows == 0 or deleted_rows == -1:
                        break  # either finished removing all expired data or failed
                    else:
                        any_successful_attempt = True
                        logger.debug(f"Successfully deleted {deleted_rows} performance datum rows")

    def __handle_chunk_removal_exception(
        self, exception, cursor: CursorWrapper, any_successful_attempt: bool
    ):
        msg = "Failed to delete performance data chunk"
        if hasattr(cursor, "_last_executed"):
            msg = f'{msg}, while running "{cursor._last_executed}" query'

        if any_successful_attempt:
            # an intermittent error may have occurred
            logger.warning(f"{msg}: (Exception: {exception})")
        else:
            logger.warning(msg)
            raise NoDataCyclingAtAllError() from exception
