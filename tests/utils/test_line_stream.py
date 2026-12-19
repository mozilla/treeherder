import tracemalloc

import pytest

from treeherder.utils.line_stream import (
    CHUNK_SIZE,
    OversizedLine,
    ResponseTooLargeError,
    iter_bounded_lines,
)


class ChunkedResponse:
    """Serves ``body`` in ``chunk_size`` pieces, as ``Response.iter_content`` does."""

    def __init__(self, body, chunk_size=CHUNK_SIZE):
        self.body = body
        self.chunk_size = chunk_size
        self.iter_content_kwargs = None

    def iter_content(self, **kwargs):
        self.iter_content_kwargs = kwargs
        for start in range(0, len(self.body), self.chunk_size):
            yield self.body[start : start + self.chunk_size]


def _lines(body, chunk_size, max_line_bytes=1000, **kwargs):
    return list(iter_bounded_lines(ChunkedResponse(body, chunk_size), max_line_bytes, **kwargs))


@pytest.mark.parametrize("chunk_size", range(1, 13))
def test_splits_like_splitlines_for_any_chunking(chunk_size):
    """A "\\r\\n" split across chunks must not produce an extra empty line, which
    shifted raw log line numbers away from the log viewer's."""
    body = b"one\r\ntwo\rthree\n\nfour\r\n\r\nfive\x85six\x0bseven\r"
    assert _lines(body, chunk_size) == body.splitlines()


@pytest.mark.parametrize("body", [b"", b"\n", b"a", b"a\n", b"a\r\n", b"\r\n\r\n"])
def test_edge_bodies_match_splitlines(body):
    assert _lines(body, 1) == body.splitlines()
    assert _lines(body, 1024) == body.splitlines()


def test_reads_with_the_large_chunk_size():
    response = ChunkedResponse(b"line\n")
    list(iter_bounded_lines(response, 100))
    assert response.iter_content_kwargs == {"chunk_size": CHUNK_SIZE}


def test_long_line_is_yielded_as_its_head_and_tail():
    long_line = b"0123456789" * 500
    lines = _lines(
        b"first\n" + long_line + b"\nlast", 7, max_line_bytes=1000, head_bytes=30, tail_bytes=20
    )

    assert lines[0] == b"first"
    assert isinstance(lines[1], OversizedLine)
    assert lines[1].size == len(long_line)
    assert lines[1].head == long_line[:30]
    assert lines[1].tail == long_line[-20:]
    assert lines[2] == b"last"


def test_line_at_the_limit_is_kept_whole():
    line = b"x" * 1000
    assert _lines(line + b"\n" + line, 64, max_line_bytes=1000) == [line, line]


def test_no_tail_is_kept_when_tail_bytes_is_zero():
    (line,) = _lines(b"y" * 5000, 512, max_line_bytes=100, head_bytes=10, tail_bytes=0)
    assert (line.head, line.tail, line.size) == (b"y" * 10, b"", 5000)


def test_memory_is_bounded_by_the_line_limit():
    """A 40 MB line (the poison errorsummary lines were 36 MB) is never held whole."""
    max_line_bytes = 2 * 1024 * 1024
    piece = b"x" * CHUNK_SIZE

    class FortyMegLine:
        def iter_content(self, **kwargs):
            yield b'{"action": "crash", "stackwalk_stdout": "'
            for _ in range(40):
                yield piece
            yield b'", "line": 1}\n'

    tracemalloc.start()
    try:
        (line,) = iter_bounded_lines(FortyMegLine(), max_line_bytes)
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()

    assert isinstance(line, OversizedLine)
    assert line.size > 40 * 1024 * 1024
    assert peak < 3 * max_line_bytes


def test_total_size_limit_raises_after_the_lines_before_it():
    body = b"".join(b"line %d\n" % n for n in range(100))
    lines = iter_bounded_lines(ChunkedResponse(body, 64), 1000, max_total_bytes=200)

    seen = []
    with pytest.raises(ResponseTooLargeError) as excinfo:
        for line in lines:
            seen.append(line)

    assert excinfo.value.limit == 200
    assert seen and seen == body.splitlines()[: len(seen)]
    assert sum(len(line) + 1 for line in seen) <= 200
