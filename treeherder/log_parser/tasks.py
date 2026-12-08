import logging

import newrelic.agent
import simplejson as json
from celery.exceptions import SoftTimeLimitExceeded
from requests.exceptions import HTTPError

from treeherder.etl.artifact import serialize_artifact_json_blobs, store_job_artifacts
from treeherder.log_parser.artifactbuildercollection import (
    ArtifactBuilderCollection,
    LogSizeError,
)
from treeherder.model.models import Job, JobLog
from treeherder.utils.logging_context import job_log_labels, log_context
from treeherder.workers.task import retryable_task

from . import failureline, intermittents

logger = logging.getLogger(__name__)


@retryable_task(name="log-parser", max_retries=10)
def parse_logs(job_id, job_log_ids, priority):
    newrelic.agent.add_custom_attribute("job_id", str(job_id))

    job = Job.objects.get(id=job_id)

    # Attach task_id/run_id/job_id as GCP log labels to every line emitted while
    # parsing this job's logs (including deeper failure-line processing).
    with log_context(**job_log_labels(job), component="log_parser"):
        # select_related the job/repository chain: the parsers below access
        # job_log.job.repository lazily, and by then the log downloads may have
        # outlived the task's original DB connection.
        job_logs = JobLog.objects.filter(id__in=job_log_ids, job=job).select_related(
            "job__repository"
        )

        if len(job_log_ids) != len(job_logs):
            logger.warning(
                "Failed to load all expected job ids: %s", ", ".join([str(j) for j in job_log_ids])
            )

        parser_tasks = {
            "errorsummary_json": store_failure_lines,
            "live_backing_log": post_log_artifacts,
        }

        # We don't want to stop parsing logs for most Exceptions however we still
        # need to know one occurred so we can skip further steps and reraise to
        # trigger the retry decorator.
        first_exception = None
        for job_log in job_logs:
            newrelic.agent.add_custom_attribute(f"job_log_{job_log.name}_url", job_log.url)
            logger.info("parser_task for %s", job_log.id)

            if job_log.parse_attempts >= 3:
                job_log.update_status(JobLog.FAILED)
                logger.error(
                    f"Log failed to download/parse ({job_log.parse_attempts} attempts), skipping for log ID {job_log.id}"
                )
                continue

            # Only parse logs which haven't yet been processed or else failed on the last attempt.
            if job_log.status not in (JobLog.PENDING, JobLog.FAILED):
                logger.info(
                    f"Skipping parsing for job %s since log already processed.  Log Status: {job_log.status}",
                    job_log.id,
                )
                continue

            parser = parser_tasks.get(job_log.name)
            if not parser:
                continue

            try:
                parser(job_log)
            except Exception as e:
                if isinstance(e, SoftTimeLimitExceeded):
                    # stop parsing further logs but raise so NewRelic and
                    # Papertrail will still show output
                    raise

                if first_exception is None:
                    first_exception = e

                # track the exception on NewRelic but don't stop parsing future
                # log lines.
                newrelic.agent.notice_error()

        # Raise so we trigger the retry decorator.
        if first_exception:
            raise first_exception


def store_failure_lines(job_log):
    """Store the failure lines from a log corresponding to the structured
    errorsummary file."""
    job_log.parse_attempts += 1
    job_log.save()
    logger.info(
        f"Downloading/parsing structured log (attempt {job_log.parse_attempts}) for log {job_log.id}"
    )
    failureline.store_failure_lines(job_log)
    intermittents.check_and_mark_intermittent(job_log.job.id)


def post_log_artifacts(job_log):
    """Post a list of artifacts to a job."""
    job_log.parse_attempts += 1
    job_log.save()
    logger.info(f"Downloading/parsing log (attempt {job_log.parse_attempts}) for log {job_log.id}")

    try:
        artifact_list = extract_text_log_artifacts(job_log)
    except LogSizeError as e:
        job_log.update_status(JobLog.SKIPPED_SIZE)
        logger.warning("Skipping parsing log for %s: %s", job_log.id, e)
        return
    except Exception as e:
        job_log.update_status(JobLog.FAILED)

        # Unrecoverable http error (doesn't exist or permission denied).
        # Apparently this can happen somewhat often with taskcluster if
        # the job fails (bug 1154248), so just warn rather than raising,
        # to prevent the noise/load from retrying.
        if isinstance(e, HTTPError) and e.response.status_code in (403, 404):
            logger.warning("Unable to retrieve log for %s: %s", job_log.id, e)
            return

        logger.error("Failed to download/parse log for %s: %s", job_log.id, e)
        raise

    try:
        serialized_artifacts = serialize_artifact_json_blobs(artifact_list)
        store_job_artifacts(serialized_artifacts)
        job_log.update_status(JobLog.PARSED)
        logger.info(
            "Stored artifact for %s %s %s", job_log.job.repository.name, job_log.job.id, job_log.id
        )
    except Exception as e:
        logger.error("Failed to store parsed artifact for %s: %s", job_log.id, e)
        raise


def extract_text_log_artifacts(job_log):
    """Generate a set of artifacts by parsing from the raw text log."""

    # parse a log given its url
    artifact_bc = ArtifactBuilderCollection(job_log.url)
    artifact_bc.parse()

    artifact_list = []
    for name, artifact in artifact_bc.artifacts.items():
        artifact_list.append(
            {
                "job_guid": job_log.job.guid,
                "name": name,
                "type": "json",
                "blob": json.dumps(artifact),
            }
        )

    return artifact_list
