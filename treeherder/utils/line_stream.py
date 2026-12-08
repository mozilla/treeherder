"""Read a streamed HTTP response line by line with bounded memory.

``requests.Response.iter_lines`` holds the whole of every line, however long,
and has no limit on the size of the response. Logs and other artifacts come
from outside Treeherder, so one huge line (a 36 MB crash stack in an
errorsummary log, a 72 MB perf blob in a raw log) or one huge file can exhaust
a worker's memory. ``iter_bounded_lines`` caps both as the bytes are read.
"""

# Bytes read per chunk. Small chunks make reading a long line slow in Python, and
# with ``iter_lines`` they made it quadratic (an 8 MB line took about 20 s).
CHUNK_SIZE = 1024 * 1024

DEFAULT_HEAD_BYTES = 64 * 1024
DEFAULT_TAIL_BYTES = 64 * 1024


class ResponseTooLargeError(Exception):
    """More than the allowed number of bytes was read, after decompression."""

    def __init__(self, limit):
        super().__init__(f"More than {limit} bytes read after decompression")
        self.limit = limit


class OversizedLine:
    """The first and last bytes of a line too long to keep whole, and its length
    in bytes. Only ``head_bytes`` and ``tail_bytes`` are held in memory."""

    def __init__(self, start, head_bytes, tail_bytes):
        self.head = bytes(start[:head_bytes])
        self.tail_bytes = tail_bytes
        self.tail = bytes(start[-tail_bytes:]) if tail_bytes else b""
        self.size = len(start)

    def add(self, piece):
        self.size += len(piece)
        if self.tail_bytes:
            self.tail = (self.tail + piece)[-self.tail_bytes :]


def _split_ending(part):
    """Split a ``splitlines(keepends=True)`` part into its body and whether it
    ended with a line break."""
    if part.endswith(b"\r\n"):
        return part[:-2], True
    if part.endswith((b"\n", b"\r")):
        return part[:-1], True
    return part, False


def iter_bounded_lines(
    response,
    max_line_bytes,
    *,
    max_total_bytes=None,
    head_bytes=DEFAULT_HEAD_BYTES,
    tail_bytes=DEFAULT_TAIL_BYTES,
):
    """Yield the lines of a streamed ``response`` as bytes, without line breaks.

    Lines are split on ``\\n``, ``\\r\\n`` and ``\\r``, as ``bytes.splitlines``
    and the log viewer's ``splitLogIntoLines`` do, including a ``\\r\\n`` split
    across two chunks, so line numbers match what users see.

    A line longer than ``max_line_bytes`` is yielded as an ``OversizedLine``
    holding only its first ``head_bytes`` and last ``tail_bytes``. Raises
    ``ResponseTooLargeError`` once more than ``max_total_bytes`` have been read
    (after decompression); the lines before that point have been yielded.
    """
    total = 0
    buf = bytearray()
    oversized = None
    # The previous chunk ended with "\r": a "\n" starting this one belongs to it.
    skip_lf = False
    for chunk in response.iter_content(chunk_size=CHUNK_SIZE):
        total += len(chunk)
        if max_total_bytes is not None and total > max_total_bytes:
            raise ResponseTooLargeError(max_total_bytes)
        if skip_lf and chunk[:1] == b"\n":
            chunk = chunk[1:]
        if not chunk:
            continue
        skip_lf = chunk.endswith(b"\r")

        for part in chunk.splitlines(keepends=True):
            body, ended = _split_ending(part)
            if ended and oversized is None and not buf and len(body) <= max_line_bytes:
                # The common case: a whole line inside one chunk, yielded without a copy.
                yield body
                continue
            if oversized is not None:
                oversized.add(body)
            else:
                buf += body
                if len(buf) > max_line_bytes:
                    oversized = OversizedLine(buf, head_bytes, tail_bytes)
                    buf = bytearray()
            if ended:
                yield oversized if oversized is not None else bytes(buf)
                buf = bytearray()
                oversized = None

    if oversized is not None:
        yield oversized
    elif buf:
        yield bytes(buf)
