import logging

import newrelic.agent

from treeherder.utils.http import make_request
from treeherder.utils.line_stream import (
    OversizedLine,
    ResponseTooLargeError,
    iter_bounded_lines,
)

from .artifactbuilders import ArtifactBuilderBase, LogViewerArtifactBuilder

logger = logging.getLogger(__name__)
# Max log size in bytes we will download (prior to decompression).
MAX_DOWNLOAD_SIZE_IN_BYTES = 5 * 1024 * 1024
# Max log size in bytes after decompression. The limit above only applies when the
# response has a Content-Length, and that is the compressed size: logs compress
# about 25x, so real logs just under it are about 125 MB once decompressed. This
# catches logs with no Content-Length and ones that compress unusually well.
MAX_DECOMPRESSED_LOG_BYTES = 256 * 1024 * 1024
# Builders only look at the first ``MAX_LINE_LENGTH`` characters of a line, and in
# UTF-8 those always fit in 4 bytes each, so a longer line is cut to this many bytes
# as it is read instead of being held whole (a single line can be tens of MB).
MAX_LINE_BYTES = ArtifactBuilderBase.MAX_LINE_LENGTH * 4


class ArtifactBuilderCollection:
    """
    Run a log through a collection of Artifact Builders to generate artifacts.


    Architecture
    ============

    ArtifactBuilderCollection
    ------------------
    * Holds one or more instances of ``ArtifactBuilderBase``
    * If ``builders`` passed in, uses those as the artifact
    builders, otherwise creates the default artifact builders.
    * Reads the log from the log handle/url and walks each line
    calling into each artifact builder with each line for handling
    * Maintains no state


    ArtifactBuilderBase
    -------------
    * Base class for all artifact builders`.
    * Manages:
    * artifact
    * line number
    * parser
    * Passes lines the ``Parser``

    LogViewerArtifactBuilder
    -------------
    * Parses out content for use in a visual Log Parser
    * Parsers:
    * ErrorParser"""

    def __init__(self, url, builders=None):
        """
        ``url`` - url of the log to be parsed
        ``builders`` - ArtifactBuilder instances to generate artifacts.
        In omitted, use defaults.

        """

        self.url = url
        self.artifacts = {}

        if builders:
            # ensure that self.builders is a list, even if a single parser was
            # passed in
            if not isinstance(builders, list):
                builders = [builders]
            self.builders = builders
        else:
            # use the defaults. PERFHERDER_DATA is no longer parsed from logs:
            # performance data is ingested from perfherder-data*.json artifacts
            # instead (see treeherder.perf.tasks.ingest_perfherder_data).
            self.builders = [
                LogViewerArtifactBuilder(url=self.url),
            ]

    def parse(self):
        """
        Iterate over each line of the log, running each parser against it.

        Stream lines from the gzip file and run each parser against it,
        building the ``artifact`` as we go.
        """
        with make_request(self.url, stream=True) as response:
            download_size_in_bytes = int(response.headers.get("Content-Length", -1))

            # Temporary annotation of log size to help set thresholds in bug 1295997.
            newrelic.agent.add_custom_attribute("unstructured_log_size", download_size_in_bytes)
            newrelic.agent.add_custom_attribute(
                "unstructured_log_encoding", response.headers.get("Content-Encoding", "None")
            )

            if download_size_in_bytes > MAX_DOWNLOAD_SIZE_IN_BYTES:
                raise LogSizeError(f"Download size of {download_size_in_bytes} bytes exceeds limit")

            lines = iter_bounded_lines(
                response,
                MAX_LINE_BYTES,
                max_total_bytes=MAX_DECOMPRESSED_LOG_BYTES,
                head_bytes=MAX_LINE_BYTES,
                tail_bytes=0,
            )
            try:
                for line in lines:
                    if isinstance(line, OversizedLine):
                        line = line.head
                    # Decode each line rather than the whole response, so Unicode line
                    # separators such as `\u0085` (which can appear in test output) don't
                    # split lines, and `replace` so malformed unicode can't break parsing
                    # of the rest of the log.
                    text = line.decode("utf-8", "replace")
                    for builder in self.builders:
                        builder.parse_line(text)
            except ResponseTooLargeError as e:
                raise LogSizeError(str(e)) from e

        # gather the artifacts from all builders
        for builder in self.builders:
            # Run end-of-parsing actions for this parser,
            # in case the artifact needs clean-up/summarising.
            builder.finish_parse()
            name = builder.name
            self.artifacts[name] = builder.get_artifact()


class LogSizeError(Exception):
    pass
