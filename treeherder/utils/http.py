import newrelic.agent
import requests
from django.conf import settings

# Chunk size for `Response.iter_lines()` when streaming logs. The default (512 bytes)
# re-concatenates the pending partial line on every chunk, which is quadratic in the
# length of a single line: an 8 MB line takes ~20 s and hundreds of MB, and a multi-MB
# PERFHERDER_DATA line can run for many minutes. A 1 MB chunk makes it linear.
ITER_LINES_CHUNK_SIZE = 1024 * 1024


def make_request(url, method="GET", headers=None, timeout=30, **kwargs):
    """A wrapper around requests to set defaults & call raise_for_status()."""
    headers = headers or {}
    headers["User-Agent"] = f"treeherder/{settings.SITE_HOSTNAME}"
    response = requests.request(method, url, headers=headers, timeout=timeout, **kwargs)
    if response.history:
        params = {
            "url": url,
            "redirects": len(response.history),
            "duration": sum(r.elapsed.total_seconds() for r in response.history),
        }
        newrelic.agent.record_custom_event("RedirectedRequest", params=params)

    response.raise_for_status()
    return response


def fetch_json(url, params=None, headers=None):
    if headers is None:
        headers = {"Accept": "application/json"}
    else:
        headers["Accept"] = "application/json"
    response = make_request(url, params=params, headers=headers)
    return response.json()


def fetch_text(url):
    response = make_request(url)
    return response.text


# Bytes read per chunk by ``read_bounded``.
READ_BOUNDED_CHUNK_SIZE = 64 * 1024


class ResponseTooLargeError(Exception):
    """More than the allowed number of bytes was read, after decompression."""

    def __init__(self, limit):
        super().__init__(f"More than {limit} bytes read after decompression")
        self.limit = limit


def read_bounded(response, max_bytes):
    """Return the body of a streamed ``response`` (``stream=True``), decompressed.

    ``Content-Length`` is the compressed size when the body is gzipped and may be
    missing, so it can't bound memory. This stops reading, and raises
    ``ResponseTooLargeError``, as soon as more than ``max_bytes`` have been read.
    """
    body = bytearray()
    for chunk in response.iter_content(chunk_size=READ_BOUNDED_CHUNK_SIZE):
        body += chunk
        if len(body) > max_bytes:
            raise ResponseTooLargeError(max_bytes)
    return body
