import json
import logging

import newrelic.agent

from treeherder.etl.perf import store_performance_data
from treeherder.log_parser.utils import validate_perf_data
from treeherder.model.models import JobLog
from treeherder.utils.http import ResponseTooLargeError, make_request, read_bounded

logger = logging.getLogger(__name__)
# Max size in bytes of the download, from its Content-Length. That is the compressed
# size when the artifact is gzipped (Taskcluster serves them gzipped), and it may be
# missing, so the decompressed size is limited separately below.
MAX_JSON_SIZE = 5 * 1024 * 1024
# Max size in bytes of the JSON once decompressed. In a sample of 141 recent autoland
# perfherder-data artifacts the largest was 137 KB, and they compress up to about 10x.
MAX_DECOMPRESSED_JSON_SIZE = 20 * 1024 * 1024


def _skip_size(job_log, reason):
    job_log.update_status(JobLog.SKIPPED_SIZE)
    logger.warning("Skipping perf json for %s: %s", job_log.id, reason)


def post_perfherder_artifacts(job_log):
    logger.info("Downloading/storing performance data for artifact %s", job_log.id)

    try:
        with make_request(job_log.url, stream=True, timeout=60) as response:
            download_size_in_bytes = int(response.headers.get("Content-Length", -1))
            newrelic.agent.add_custom_attribute("perf_json_size", download_size_in_bytes)
            if download_size_in_bytes > MAX_JSON_SIZE:
                _skip_size(job_log, f"size {download_size_in_bytes} bytes exceeds limit")
                return
            try:
                raw = read_bounded(response, MAX_DECOMPRESSED_JSON_SIZE)
            except ResponseTooLargeError as e:
                _skip_size(job_log, e)
                return
        newrelic.agent.add_custom_attribute("perf_json_decompressed_size", len(raw))

        # Parse once and pass the parsed data on: it used to be decoded to text,
        # parsed, serialized again and parsed a second time before being stored.
        data = json.loads(raw)
        del raw
        if not data:
            logger.warning("Empty performance data for %s", job_log.id)
            return
        validate_perf_data(data)
    except Exception as e:
        job_log.update_status(JobLog.FAILED)
        logger.error("Failed to download/parse performance data for %s: %s", job_log.id, e)
        return

    try:
        store_performance_data(job_log.job, [data], job_log.url)
        job_log.update_status(JobLog.PARSED)
        logger.info(
            "Stored performance data for %s %s %s",
            job_log.job.repository.name,
            job_log.job.id,
            job_log.id,
        )
    except Exception as e:
        logger.error("Failed to store performance data for %s: %s", job_log.id, e)
        raise
