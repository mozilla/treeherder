import pytest
import responses

from tests.test_utils import add_log_response
from treeherder.log_parser import artifactbuildercollection
from treeherder.log_parser.artifactbuildercollection import (
    MAX_DOWNLOAD_SIZE_IN_BYTES,
    ArtifactBuilderCollection,
    LogSizeError,
)
from treeherder.log_parser.artifactbuilders import (
    ArtifactBuilderBase,
    LogViewerArtifactBuilder,
)


def test_builders_as_list():
    """test that passing in a list of builders works"""
    builder = LogViewerArtifactBuilder()
    lpc = ArtifactBuilderCollection("foo-url", builders=[builder])
    assert lpc.builders == [builder]


def test_builders_as_single_still_list():
    """test that passing in a single builder becomes a list"""
    builder = LogViewerArtifactBuilder()
    lpc = ArtifactBuilderCollection("foo-url", builders=builder)
    assert lpc.builders == [builder]


def test_default_builders():
    """test no builders"""
    lpc = ArtifactBuilderCollection(
        "foo-url",
    )
    assert isinstance(lpc.builders, list)
    assert len(lpc.builders) == 1
    assert isinstance(lpc.builders[0], LogViewerArtifactBuilder)


@responses.activate
def test_all_builders_complete():
    """test when parse.complete is true creates correct structure"""
    url = add_log_response("win-aarch64-build.txt.gz")
    lpc = ArtifactBuilderCollection(url)
    for builder in lpc.builders:
        builder.parser.complete = True

    lpc.parse()
    exp = {
        "text_log_summary": {
            "errors": [],
            "logurl": url,
        },
    }

    assert exp == lpc.artifacts


@responses.activate
def test_log_download_size_limit():
    """Test that logs whose Content-Length exceed the size limit are not parsed."""
    url = "http://foo.tld/fake_large_log.tar.gz"
    responses.add(
        responses.GET,
        url,
        body="",
        adding_headers={
            "Content-Encoding": "gzip",
            "Content-Length": str(MAX_DOWNLOAD_SIZE_IN_BYTES + 1),
        },
    )
    lpc = ArtifactBuilderCollection(url)

    with pytest.raises(LogSizeError):
        lpc.parse()


def _serve(url, body, **headers):
    responses.add(responses.GET, url, body=body, adding_headers=headers or None)


@responses.activate
def test_parse_cuts_long_lines_to_what_builders_use():
    """A line of many MB is never held whole, and the error in it is still found."""
    url = "http://foo.tld/long-line.log"
    long_line = b"TEST-UNEXPECTED-FAIL | test_x.js | " + b"x" * (8 * 1024 * 1024)
    _serve(url, b"first line\n" + long_line + b"\nlast line\n")

    lpc = ArtifactBuilderCollection(url)
    lpc.parse()

    (error,) = lpc.artifacts["text_log_summary"]["errors"]
    assert error["linenumber"] == 1  # line numbers count from 0
    assert len(error["line"]) <= ArtifactBuilderBase.MAX_LINE_LENGTH
    assert error["line"].startswith("TEST-UNEXPECTED-FAIL | test_x.js | xxx")


@responses.activate
def test_parse_counts_crlf_lines_like_the_log_viewer(monkeypatch):
    """A "\\r\\n" split across two reads must not add an empty line, which shifted
    error line numbers away from the ones the log viewer shows."""
    from treeherder.utils import line_stream

    url = "http://foo.tld/crlf.log"
    body = b"".join(b"line %d\r\n" % n for n in range(1, 200)) + b"TEST-UNEXPECTED-FAIL | x\r\n"
    _serve(url, body)
    monkeypatch.setattr(line_stream, "CHUNK_SIZE", 7)

    lpc = ArtifactBuilderCollection(url)
    lpc.parse()

    (error,) = lpc.artifacts["text_log_summary"]["errors"]
    assert error["linenumber"] == 199  # line numbers count from 0


@responses.activate
def test_parse_skips_logs_over_the_decompressed_limit(monkeypatch):
    """Without a Content-Length the download limit can't apply, so the
    decompressed size is limited as the log is read."""
    url = "http://foo.tld/no-content-length.log"
    _serve(url, b"line\n" * 1000)
    monkeypatch.setattr(artifactbuildercollection, "MAX_DECOMPRESSED_LOG_BYTES", 1000)

    with pytest.raises(LogSizeError):
        ArtifactBuilderCollection(url).parse()
