"""Checkfu synchronous and asynchronous clients."""

import asyncio
import base64
import binascii
import hashlib
import hmac
import inspect
import io
import json
import os
import random
import re
import time
import uuid
from collections.abc import AsyncGenerator, Awaitable, Callable, Coroutine, Generator, Mapping, Sequence
from contextlib import aclosing, closing, suppress
from dataclasses import dataclass
from functools import partial
from importlib.resources import files
from itertools import count
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, NamedTuple, Self
from urllib.parse import quote, unquote

import httpx

if TYPE_CHECKING:
    from ._resources import Resources
else:

    class Resources:
        def __class_getitem__(cls, _):
            return cls


class _Route(NamedTuple):
    name: str
    method: str
    path: str
    kind: str
    keyed: bool
    repeatable: bool
    query: Sequence[str]


_ROUTES = [
    _Route(name, *route)
    for name, route in json.loads(files(__package__).joinpath("routes.json").read_text("utf-8")).items()
]


# Only schema diagnostics with no submitted values are safe in tracebacks.
_KEY = r"[a-zA-Z_]\w*"
_NAME = rf'"{_KEY}"'
_PATH = rf"\n  at (?:{_KEY}|\[[0-9]+\])(?:\.{_KEY}|\[[0-9]+\])*"
_VALIDATION = re.compile(
    r"(?:Model ID must not be blank\.|Expected (?:(?!, got )[\w ,.'\"|()-]|(?<=T\d\d):00:00Z)+)"
    rf"(?:{_PATH})?"
    rf"|Unknown query parameter {_KEY}(?:\[\])?; did you mean {_KEY}(?:\[\])?\?"
    rf"|(?:Missing field {_NAME}\."
    rf"|Unknown field {_NAME}\.(?: Did you mean {_NAME}\?| Expected (?:one of )?{_NAME}(?:, {_NAME})*\.)?)"
    rf"(?:{_PATH})?",
    re.ASCII,
)
# The API's own fixed words for a failure. A message may quote what was sent.
_REASON = re.compile(r"[a-z]+(?:_[a-z]+)*")


class APIError(Exception):
    """An unsuccessful HTTP response, including its correlation ID.

    `type` and `code` are the API's fixed names for the failure, or None. `retry_after` is the number of
    seconds the server asks to wait before the next try, or None. `message` is what the server says about
    it, or None: it may quote what you sent, so the exception's text leaves it out.
    """

    status: int
    request_id: str | None
    body: Any
    type: str | None
    code: str | None
    message: str | None
    retry_after: int | None

    def __init__(self, response: httpx.Response) -> None:
        self.status = response.status_code
        self.request_id = response.headers.get("request-id")
        self.retry_after = _retry_after(response)
        try:
            self.body = response.json()
        except ValueError:
            self.body = None
        self.type = self.code = self.message = None
        match self.body:
            case {"error": {"message": str(said)}}:
                self.message = said
        match self.body:
            case {
                "type": "error",
                "request_id": str(request_id),
                "error": {"type": str(kind), "message": str(message)} as error,
            } if request_id == self.request_id and _REASON.fullmatch(kind):
                self.type = kind
                code = error.get("code")
                if isinstance(code, str) and _REASON.fullmatch(code):
                    self.code = code
        reason = self.code or (self.type if self.type != "invalid_request_error" else None)
        summary = f"Checkfu returned HTTP {self.status}{f' {reason}' if reason else ''}"
        if self.request_id is not None:
            summary += f" (request {self.request_id})"
        if self.status == 400 and self.type == "invalid_request_error":
            if len(message) <= 512 and _VALIDATION.fullmatch(message):
                summary += ": " + " ".join(message.split())
        if self.retry_after is not None:
            summary += f", retry after {self.retry_after} s"
        super().__init__(summary)

    def __reduce__(self):
        # The default calls __init__ with the text, which breaks a failure raised in another process.
        return Exception.__new__, (type(self), *self.args), self.__dict__


class AuthenticationError(APIError):
    pass


class PermissionDeniedError(AuthenticationError):
    """The API key is valid but may not do this."""


class NotFoundError(APIError):
    pass


class ConflictError(APIError):
    pass


class RateLimitError(APIError):
    pass


class WebhookVerificationError(ValueError):
    pass


_BAD_SECRET = (
    "Invalid webhook signing secret. "
    "Use the whsec_ value returned when the webhook was created or its secret rotated."
)


def verify_webhook(body: bytes, headers: Mapping[str, str], secret: str) -> dict[str, Any]:
    """Verify the original bytes before decoding. Accept rotated signatures."""
    body = _buffer(body, "Pass the request's body as the bytes that were received")
    fields = {key.lower(): value for key, value in headers.items()}
    stamp = fields.get("webhook-timestamp", "").strip()
    delivery = fields.get("webhook-id", "").strip()
    signatures = fields.get("webhook-signature", "").split()
    if not delivery or not stamp or not signatures:
        raise WebhookVerificationError(
            "Missing webhook header. A delivery has webhook-id, webhook-timestamp, webhook-signature."
        )
    if not re.fullmatch(r"[0-9]{1,16}", stamp):
        raise WebhookVerificationError("The webhook timestamp is not a number of seconds.")
    now = int(time.time())
    if abs(now - int(stamp)) > 300:
        raise WebhookVerificationError(
            f"Expired webhook timestamp: {stamp} is not within 300 seconds of this machine's time, {now}."
        )
    try:
        key = base64.b64decode(secret.removeprefix("whsec_"), validate=True)
    except (ValueError, binascii.Error) as error:
        raise WebhookVerificationError(_BAD_SECRET) from error
    if not key:
        raise WebhookVerificationError(_BAD_SECRET)
    signed = f"{delivery}.{stamp}.".encode() + body
    expected = b"v1," + base64.b64encode(hmac.digest(key, signed, hashlib.sha256))
    if not any(hmac.compare_digest(expected, token.encode()) for token in signatures):
        raise WebhookVerificationError(
            "Invalid webhook signature. Check that the secret is this webhook's, "
            "and pass the body exactly as it was received."
        )
    try:
        event = json.loads(body)
    except ValueError as error:
        raise WebhookVerificationError("Malformed webhook event") from error
    data = event.get("data") if isinstance(event, dict) and event.get("type") == "event" else None
    if not isinstance(data, dict) or not all(
        isinstance(value, str) and value
        for value in (event.get("id"), event.get("created_at"), data.get("type"), data.get("id"))
    ):
        raise WebhookVerificationError("Expected a webhook event")
    return event


def _check(response):
    if not response.is_success:
        errors = {401: AuthenticationError, 403: PermissionDeniedError, 404: NotFoundError,
                  409: ConflictError, 429: RateLimitError}
        error = errors.get(response.status_code, APIError)(response)
        if error.message is not None and " ".join(error.message.split()) not in str(error):
            error.add_note("This error's message attribute has the server's explanation. It may quote what you sent.")
        raise error


class _LostReceipt(httpx.ReadError):
    def __init__(self, response):
        super().__init__(f"Expected a JSON response (HTTP {response.status_code}).", request=response.request)
        self.response = response


def _decode(response):
    if response.status_code in (204, 205):
        return None
    try:
        return response.json()
    except ValueError:
        raise _LostReceipt(response) from None


def _query_params(params):
    """The query to send. What is None is left out, which httpx would send as an empty value."""
    if isinstance(params, httpx.QueryParams):
        return params
    if isinstance(params, Mapping):
        params = {k: v for k, v in params.items() if v is not None}
    return httpx.QueryParams(params)


def _query(route, params):
    query = _query_params(params)
    if unknown := [name for name in query if name not in route.query]:
        takes = ", ".join(route.query) or "none"
        raise TypeError(
            f"{route.name} takes no query parameter {', '.join(unknown)}. It takes {takes}. "
            "For a parameter this SDK version does not know, install a newer version."
        )
    return query


def _request(route, *ids, body=None, params=None, idempotency_key=None, **fields):
    path, kind = route.path, route.kind
    if fields:
        place, name = "body" if kind == "body" else "params", next(iter(fields))
        raise TypeError(f'Pass {", ".join(fields)} in {place}={{"{name}": ...}}')
    if body is not None and kind != "body":
        raise TypeError("This operation does not accept a body")
    names = re.findall(r"\{(\w+)\}", path)
    if len(ids) != len(names):
        expected = f"Expected path arguments: {', '.join(names) or 'none'}"
        raise TypeError(f"{expected}. Pass a request as body={{...}}" if kind == "body" else expected)
    for name, value in zip(names, ids):
        if value is None or str(value) in ("", ".", ".."):
            raise ValueError(f"Invalid {name}: {value!r}")
        path = path.replace("{" + name + "}", quote(str(value), safe=""))
    headers = {}
    if idempotency_key is not None and not route.keyed:
        raise TypeError("This operation does not accept idempotency_key")
    if route.keyed:
        headers["Idempotency-Key"] = str(uuid.uuid4()) if idempotency_key is None else idempotency_key
    if kind == "stream":
        headers["Accept"] = "text/event-stream"
    request = dict(method=route.method, url=path, params=_query(route, params), headers=headers)
    if body is not None:
        # Encode once with the installed httpx so a retry sends the same bytes under the same key.
        encoded = httpx.Request(route.method, path, json=body)
        headers["Content-Type"] = encoded.headers["Content-Type"]
        request["content"] = encoded.content
    return request


def _repeatable(route):
    return route.keyed or route.repeatable


def _retry_after(response):
    told = response.headers.get("retry-after", "")
    return int(told) if told.isascii() and told.isdecimal() else None


# No connection was made, so the server has not seen the request.
_UNSENT = (httpx.ConnectError, httpx.ConnectTimeout)
_FILES = "/v1/files"


def _named(error):
    """The failure itself. One that made no connection says which server was tried."""
    if isinstance(error, _UNSENT):
        url = error.request.url
        server = f"{url.scheme}://{url.netloc.decode('ascii')}"
        reason = f"{error}. " if str(error) else ""
        error.args = (f"{reason}Cannot reach {server}. Check base_url or CHECKFU_BASE_URL.",)
    return error


def _untaken(outcome):
    """Whether a request that must not be made twice certainly did nothing."""
    if isinstance(outcome, Exception):
        return isinstance(outcome, _UNSENT)
    if outcome.status_code != 429:
        return False
    try:
        body = outcome.json()
    except ValueError:
        return False
    # A proxy answers 429 without the API's body. A batch of events may be taken in part.
    match body:
        case {"type": "error", "error": {"type": str()}}:
            return not body.get("accepted") and "unconfirmed_index" not in body
    return False


def _retry_wait(attempt, outcome, repeatable=True):
    """Seconds to wait before sending a request again, or None when its outcome stands."""
    if not repeatable and not _untaken(outcome):
        return None
    if isinstance(outcome, (httpx.Response, _LostReceipt)):
        response = outcome.response if isinstance(outcome, _LostReceipt) else outcome
        advice = response.headers.get("x-should-retry")
        status = response.status_code
        if advice == "false":
            return None
        if isinstance(outcome, httpx.Response) and not (advice == "true" or status in (408, 429) or status >= 500):
            return None
        told = _retry_after(response)
        if told is not None:
            return min(told, 60)
    return min(0.5 * 2**attempt, 8) * random.uniform(0.75, 1)


def _uncertain(outcome):
    """Whether a failed attempt may have made its change."""
    if isinstance(outcome, Exception):
        return not isinstance(outcome, _UNSENT)
    return outcome.status_code == 408 or outcome.status_code >= 500


def _settle(outcome, result, request, repeatable, unknown):
    """The decoded result, or the failure with what to do about a change that may have been made."""
    try:
        if isinstance(outcome, Exception):
            raise _named(outcome)
        _check(outcome)
        return result
    except (APIError, httpx.TransportError) as error:
        # `upload` takes no key: a call without bytes makes its own, for its own tries.
        upload = request["method"] == "POST" and request["url"] == _FILES
        key = None if upload else request.get("headers", {}).get("Idempotency-Key")
        # Only the body says that a refused batch of events was taken in part.
        lost = isinstance(outcome, httpx.Response) and _BODY_LOST in outcome.extensions
        if (unknown or lost) and key is not None:
            error.add_note(f"The server may have made this change. To send it again safely, pass idempotency_key={key!r}.")
        elif unknown and request["method"] == "POST" and (match := re.fullmatch(r"/v1/files/([^/]+)/complete", request["url"])):
            body = json.loads(request["content"]) if "content" in request else None
            digest = body.get("sha256") if isinstance(body, Mapping) else None
            if isinstance(digest, str) and re.fullmatch(r"[a-fA-F0-9]{64}", digest):
                error.add_note(
                    "The file may already be saved. To avoid a duplicate, retry only the last step with "
                    f"client.files.complete_upload({unquote(match[1])!r}, body={{'sha256': {digest!r}}})."
                )
        elif unknown and (upload or not repeatable):
            error.add_note("The server may have made this change. Check before you send it again.")
        raise


def _file_version(file):
    """Track the open file even when its path is replaced. In-memory streams have no descriptor."""
    try:
        descriptor = file.fileno()
    except (AttributeError, io.UnsupportedOperation):
        return None
    info = os.fstat(descriptor)
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def _upload_source(data):
    """What to upload as a file, where it starts and how many bytes it has from there."""
    if not hasattr(data, "read") or isinstance(data, io.TextIOBase):
        data = io.BytesIO(_buffer(data, 'Pass the file\'s content as bytes or a file opened with "rb"'))
    if not data.seekable():
        raise TypeError("The file cannot seek, so its size is not known. Read it and pass its content as bytes")
    start = data.tell()
    size = data.seek(0, os.SEEK_END) - start
    data.seek(start)
    if size <= 0 < start:
        raise ValueError("The file has nothing left to read, it stands at its end. Call seek(0) on it to upload all of it")
    return data, start, size, _file_version(data)


def _empty_upload(fields):
    """The request for a file without bytes. An upload in parts has at least one."""
    headers = {"Content-Type": "application/octet-stream", "Idempotency-Key": str(uuid.uuid4())}
    return dict(method="POST", url=_FILES, params=fields, headers=headers, content=b"")


def _put_back(file, start, error):
    try:
        file.seek(start)
    except (OSError, ValueError) as unmoved:
        if not getattr(file, "closed", False):
            error.add_note(f"The file is no longer where it stood: {unmoved}. Open it again before the next upload.")


def _upload_parts(upload, file, size, digest, version):
    """The request for each part. A part is in memory until it has arrived, so it can be sent again."""
    for number, at in enumerate(range(0, size, upload["part_size"]), 1):
        pieces, left = [], min(upload["part_size"], size - at)
        while left:
            piece = file.read(left)
            if not piece:
                raise ValueError("The file became shorter while it was uploaded")
            pieces.append(piece)
            left -= len(piece)
        content = b"".join(pieces)
        if version is not None and _file_version(file) != version:
            raise ValueError("The file changed during upload. Open it again and retry")
        digest.update(content)
        path = f"/v1/files/{upload['id']}/parts/{number}"
        headers = {"Content-Type": "application/octet-stream"}
        yield dict(method="PUT", url=path, headers=headers, content=content)


def _buffer(data, wanted):
    if isinstance(data, bytes):
        return data
    try:
        return bytes(memoryview(data))
    except TypeError:
        raise TypeError(f"{wanted}, not {type(data).__name__}") from None


# An error's status already says what happened, so its body gets little time.
_ERROR_BODY_SECONDS = 2
_BODY_LOST = "checkfu.body_lost"


def _hurry(response):
    timeout = response.request.extensions.setdefault("timeout", {})
    timeout["read"] = min(timeout.get("read") or _ERROR_BODY_SECONDS, _ERROR_BODY_SECONDS)


def _unreadable(response, error, raw):
    """Keep the HTTP status and retry advice when the body cannot be decoded."""
    if response.is_success and (raw or isinstance(error, httpx.TransportError)):
        raise error
    headers = {name: value for name, value in response.headers.items() if name != "content-encoding"}
    return httpx.Response(
        response.status_code, headers=headers, content=b"", request=response.request, extensions={_BODY_LOST: True}
    )


def _check_stream(response):
    _check(response)
    media = response.headers.get("content-type", "").partition(";")[0].strip()
    if media.lower() != "text/event-stream":
        raise ValueError(f"Expected text/event-stream, got {media or 'missing Content-Type'}")


class _Events:
    def __init__(self):
        self.data = []
        self.first_line = True
        self.keepalive = False
        self.saw_field = False
        self.partial = b""
        self.after_cr = False

    def feed(self, chunk):
        # Only CR and LF end a line. Text helpers also split on characters JSON strings may hold.
        if self.after_cr:
            chunk = chunk.removeprefix(b"\n")
        self.after_cr = chunk.endswith(b"\r")
        *lines, self.partial = re.split(rb"\r\n|\r|\n", self.partial + chunk)
        for line in lines:
            event = self._line(line.decode())
            if event is not None:
                yield event

    def _line(self, line):
        if self.first_line:
            self.first_line = False
            line = line.removeprefix("\ufeff")
        if line.startswith(":"):
            self.keepalive = True
            return
        if line:
            self.saw_field = True
        if not line and self.data:
            payload = "\n".join(self.data)
            self.data.clear()
            return json.loads(payload)
        if line == "data" or line.startswith("data:"):
            self.data.append(line[5:].removeprefix(" "))


# The server answers at once and sends a comment every 15 seconds, so a longer silence is a lost connection.
_STREAM_SILENCE_SECONDS = 60
# A stream that never opened has a wrong address more often than a bad network.
_MAX_RECONNECTS_BEFORE_OPEN = 5
# The waits add up to about a minute.
_MAX_RECONNECTS_ONCE_OPEN = 11
_HEALTHY_SECONDS = 5


def _stream_timeout(http):
    """The client's timeout, with the limit on silence. It holds for opening a stream as well."""
    given = http.timeout.as_dict()
    for name in ("connect", "read", "write"):
        given[name] = min(given[name] or _STREAM_SILENCE_SECONDS, _STREAM_SILENCE_SECONDS)
    return httpx.Timeout(**given)


class _Follower:
    """Where a session's events resume and when to stop, across connections.

    The server closes every stream after a few minutes, so an ended connection is not the end.
    `session.archived` is, and so is an answer of 204.
    """

    def __init__(self, route, *ids, params=None, max_reconnect_attempts=None, **kwargs):
        self._request = _request(route, *ids, params=params, **kwargs)
        self._session_id = ids[0]
        self._max_reconnects = max_reconnect_attempts
        self._params = self._request["params"]
        after = self._params.get("after", "")
        self._seq = int(after) if after.isdecimal() else None
        self._failures = 0
        self.has_opened = False
        self.ended = False

    def open(self):
        """The request for the next connection."""
        self._events = _Events()
        self._opened = time.monotonic()
        self._advanced = False
        params = self._params if self._seq is None else self._params.set("after", self._seq)
        return {**self._request, "params": params}

    def feed(self, chunk):
        for event in self._events.feed(chunk):
            seq = event.get("seq")
            if seq is not None:
                if self._seq is not None and seq <= self._seq:
                    continue
                self._seq = seq
                self._advanced = True
            self.ended = event.get("type") == "session.archived"
            yield event
            if self.ended:
                return

    def wait(self, outcome):
        """Seconds before the next connection. Raises a failure that stands or keeps repeating."""
        if self._advanced or (
            self._events.keepalive
            and not self._events.saw_field
            and not self._events.partial
            and not isinstance(outcome, httpx.ReadTimeout)
            and time.monotonic() - self._opened >= _HEALTHY_SECONDS
        ):
            self._failures = 0
            if outcome is None:
                return 0
        wait = _retry_wait(self._failures, outcome)
        limit = self._max_reconnects
        if limit is None:
            limit = _MAX_RECONNECTS_ONCE_OPEN if self.has_opened else _MAX_RECONNECTS_BEFORE_OPEN
        if wait is not None and self._failures < limit:
            self._failures += 1
            return wait
        try:
            if isinstance(outcome, httpx.Response):
                _check(outcome)
            if outcome is None:
                raise httpx.RemoteProtocolError("The event stream kept closing without new events")
            raise _named(outcome)
        except (APIError, httpx.TransportError) as error:
            if wait is not None and self.has_opened and self._seq is not None:
                call = f"client.sessions.events.stream({self._session_id!r}, params={{'after': {self._seq}}})"
                error.add_note(f"To go on after the last event, call {call}.")
            raise


@dataclass(frozen=True)
class LocalToolRun:
    """One call a function in `tools` answered. `output` is what the function returned, as text."""

    call_id: str
    name: str
    is_error: bool
    output: str


@dataclass(frozen=True)
class LocalToolsResult:
    """How the turn of a prompt ended. `text` is the agent's last message in it.

    With the stop reason `requires_action`, `pending_ids` are the calls that wait for someone else.
    `interrupted` is True when an interrupt ended the turn: its stop reason is `end_turn`, as after a reply.
    A server that does not say so yet leaves it False.
    `truncated` is True when the model reached its output limit while writing the returned answer.
    """

    text: str
    stop_reason: str
    pending_ids: Sequence[str]
    tool_runs: Sequence[LocalToolRun]
    interrupted: bool = False
    truncated: bool = False


# The API counts a result's length in UTF-16 units.
_MAX_RESULT_UNITS = 16_384


def _clip(text):
    units = text.encode("utf-16-le", "replace")
    if len(units) <= 2 * _MAX_RESULT_UNITS:
        return units.decode("utf-16-le")
    marker = f"\n[Cut: the tool returned {len(text)} characters]"
    return units[: 2 * (_MAX_RESULT_UNITS - len(marker))].decode("utf-16-le", "ignore") + marker


def _user_message(text):
    return {"events": [{"type": "user.message", "content": [{"type": "text", "text": text}]}]}


def _needs_async(name):
    return TypeError(f"The function for {name} is async: use AsyncCheckfu, or give a function that is not")


# A turn that ends otherwise, such as with a refusal, holds the messages that wait behind it.
_STARTS_WAITING_MESSAGE = ("end_turn", "interrupted", "retries_exhausted", "tool_limit")


class _LocalTurn:
    """Follows the turn that answers one sent message, and says which calls to answer."""

    def __init__(self, tools, receipt):
        message = next(item for item in receipt["data"] if item["type"] == "user.message")
        self._message, self._turn = message["id"], message["turn"]
        self._tools = tools
        self._running = self._requeued = None
        self._logged = False
        self._calls = {}
        self._answered = set()
        self._text = ""
        self._truncated = False
        self._runs = []
        self._stopped = None
        self._interrupted = False

    def read(self, event):
        """The function and input of each call to answer now, by call ID."""
        kind = event["type"]
        if kind == "user.message_cancelled" and event["cancelled_event_id"] == self._message:
            raise RuntimeError("The message was taken back before its turn started")
        if kind == "user.message_steered" and event["steered_event_id"] == self._message:
            self._turn = self._running = event["turn"]
        if kind == "user.message_requeued" and event["requeued_event_id"] == self._message:
            self._requeued = event["turn"]
        if kind == "user.message" and event["id"] == self._message:
            self._logged = True
        if kind in ("session.status_running", "session.status_idle"):
            self._running = event["turn"]
            if self._running > self._turn:
                raise RuntimeError("The session went on to a later turn than the message's")
        if kind in ("session.status_terminated", "session.archived"):
            self._stopped = kind.removeprefix("session.").removeprefix("status_"), ()
        elif self._running != self._turn:
            # The error names the messages the queue dropped; others may still wait. No turn follows.
            if (
                kind == "session.error"
                and event["error"]["type"] == "admission_timeout"
                and self._message
                in event["error"]["message"].rpartition("dropped: ")[2].removesuffix(".").split(", ")
            ):
                raise RuntimeError("The message waited too long for a running slot and was dropped")
            # An earlier turn that ended before the message was sent does not hold it back.
            if kind == "session.status_idle" and self._logged:
                reason = event["stop_reason"]["type"]
                if reason not in ("requires_action", *_STARTS_WAITING_MESSAGE):
                    self._stopped = reason, ()
        elif kind == "agent.message":
            text = "".join(block["text"] for block in event["content"] if block["type"] == "text")
            if text or event.get("truncated"):
                self._text = text
                self._truncated = event.get("truncated", False)
        elif kind == "agent.custom_tool_use":
            # A call with a server's name asks a person for the input that server needs.
            if event["name"] in self._tools and "mcp_server_name" not in event:
                self._calls[event["tool_use_id"]] = event
        elif kind == "user.custom_tool_result":
            self._answered.add(event["custom_tool_use_id"])
        elif kind == "session.status_idle":
            return self._idle(event)
        return {}

    def _idle(self, event):
        reason = event["stop_reason"]
        if self._requeued is not None and reason["type"] in _STARTS_WAITING_MESSAGE:
            self._turn, self._requeued, self._text = self._requeued, None, ""
            self._truncated = False
            return {}
        waiting = tuple(reason.get("event_ids", ()))
        if reason["type"] == "requires_action":
            # Each result refreshes the pause. An intervening answer or interrupt can cancel the rest.
            if self._answered.intersection(waiting):
                return {}
            for call in waiting:
                if call in self._calls:
                    self._answered.add(call)
                    use = self._calls[call]
                    return {call: (self._tools[use["name"]], use["input"])}
        self._stopped = reason["type"], waiting
        self._interrupted = event.get("interrupted", False)
        return {}

    def answer(self, call, outcome):
        """The body that sends what a function returned, or the exception it raised."""
        if inspect.isawaitable(outcome):
            if inspect.iscoroutine(outcome):
                outcome.close()
            raise _needs_async(self._calls[call]["name"])
        failed = isinstance(outcome, Exception)
        if failed:
            output = str(outcome) or type(outcome).__name__
        elif isinstance(outcome, str):
            output = outcome
        else:
            try:
                output = json.dumps(outcome, ensure_ascii=False, default=str)
            except (TypeError, ValueError):
                output = str(outcome)
        self._runs.append(LocalToolRun(call, self._calls[call]["name"], failed, output))
        return {"events": [{
            "type": "user.custom_tool_result",
            "custom_tool_use_id": call,
            "is_error": failed,
            "content": [{"type": "text", "text": _clip(output)}],
        }]}

    def result(self):
        if self._stopped is None:
            return None
        reason, pending = self._stopped
        return LocalToolsResult(self._text, reason, pending, tuple(self._runs), self._interrupted, self._truncated)


def _list_method(method):
    if not callable(method):
        raise TypeError("Pass the list method itself, such as client.agents.list, and not its answer")
    return method


def _items(page):
    if not isinstance(page, dict):
        raise TypeError("The answer has no pages. Call the method itself")
    if "data" not in page:
        raise TypeError(f"The answer has no pages. Call the method itself: it answers {', '.join(page)}")
    return page["data"]


def _next_page(params, cursor, seen):
    if not isinstance(cursor, str):
        raise httpx.RemoteProtocolError("Expected next_page to be a string or null")
    if cursor in seen or cursor in params.get_list("page"):
        raise httpx.RemoteProtocolError("The API returned a page cursor that was already requested")
    seen.add(cursor)
    return params.set("page", cursor)


class _Group(SimpleNamespace):
    def __getattr__(self, name):
        known = vars(self)
        methods = ", ".join(key for key in known if key != "_name")
        raise AttributeError(f"{known.get('_name')} has no {name}. It has: {methods}")


def _setting(name, value):
    variable = "CHECKFU_" + name.upper()
    if value is None:
        value = os.getenv(variable)
    if not value or not value.strip():
        raise ValueError(f"Provide a nonblank {name} or set {variable}")
    return value


def _bearer(key):
    key = _setting("api_key", key).strip()
    if not key.isascii() or not key.isprintable():
        raise ValueError("Invalid api_key or CHECKFU_API_KEY")
    return f"Bearer {key}"


class _ChangingKey(httpx.Auth):
    """Asks for the API key before each request, so that a new one is used without a new client."""

    def __init__(self, source):
        self._source = source

    def sync_auth_flow(self, request):
        key = self._source()
        if inspect.isawaitable(key):
            if inspect.iscoroutine(key):
                key.close()
            raise TypeError("The function for api_key is async: use AsyncCheckfu, or give a function that is not")
        request.headers["Authorization"] = _bearer(key or "")
        yield request

    async def async_auth_flow(self, request):
        key = self._source()
        request.headers["Authorization"] = _bearer((await key if inspect.isawaitable(key) else key) or "")
        yield request


class _Client:
    def __init__(
        self,
        *,
        base_url: str | None = None,
        api_key: str | Callable[[], str | Awaitable[str]] | None = None,
        workspace: str | None = None,
        timeout: float | httpx.Timeout | None = 600,
        max_retries: int = 2,
    ) -> None:
        self._max_retries = max_retries
        url = httpx.URL(_setting("base_url", base_url))
        changing = {"auth": _ChangingKey(api_key)} if callable(api_key) else {}
        headers = {} if changing else {"Authorization": _bearer(api_key)}
        if not url.host or url.userinfo or url.query or url.fragment or not (
            url.scheme == "https" or url.scheme == "http" and url.host in ("localhost", "127.0.0.1", "::1")
        ):
            raise ValueError("Use an HTTPS server or loopback HTTP")
        if workspace is None:
            workspace = os.getenv("CHECKFU_WORKSPACE")
        if workspace is not None:
            workspace = workspace.strip(" ")
            if (
                workspace in (".", "..")
                or not workspace.isascii()
                or not workspace.isprintable()
                or not re.fullmatch(r"[^/\\]{1,128}", workspace)
            ):
                raise ValueError("Invalid workspace or CHECKFU_WORKSPACE")
            headers["X-Checkfu-Workspace"] = workspace
        base = url.copy_with(raw_path=url.raw_path.rstrip(b"/").removesuffix(b"/v1"))
        # Each open event stream holds a connection. With a limit, enough of them would leave none to send with.
        limits = httpx.Limits(max_connections=None, max_keepalive_connections=20)
        self._http = self._transport(base_url=base, headers=headers, timeout=timeout, limits=limits, **changing)
        calls = {"stream": self._stream, "bytes": self._download}
        for route in _ROUTES:
            *groups, operation = route.name.split(".")
            resource = self
            for depth, group in enumerate(groups, 1):
                if not hasattr(resource, group):
                    setattr(resource, group, _Group(_name=".".join(groups[:depth])))
                resource = getattr(resource, group)
            setattr(resource, operation, partial(calls.get(route.kind, self._call), route))
        self.files.upload = self._upload

    if not TYPE_CHECKING:

        def __getattr__(self, name):
            kind = type(self).__name__
            if name.startswith("_"):
                raise AttributeError(f"{kind} has no {name}")
            groups = ", ".join(key for key in vars(self) if not key.startswith("_"))
            raise AttributeError(f"{kind} has no {name}. It has: {groups}")


class Checkfu(_Client, Resources[Any, Generator[dict[str, Any], None, None], bytes]):
    _transport = httpx.Client

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def close(self) -> None:
        self._http.close()

    def _read(self, response, *, raw=False):
        if not response.is_success:
            _hurry(response)
        try:
            response.read()
        except (httpx.TransportError, httpx.DecodingError) as error:
            return _unreadable(response, error, raw)
        return response

    def _send(self, request, repeatable=True, *, raw=False):
        unknown = False
        for attempt in count():
            try:
                with self._http.stream(**request) as response:
                    outcome = self._read(response, raw=raw)
                    result = _decode(outcome) if outcome.is_success and not raw else outcome
            except httpx.TransportError as error:
                outcome, result = error, None
            unknown = unknown or _uncertain(outcome)
            wait = _retry_wait(attempt, outcome, repeatable) if attempt < self._max_retries else None
            if wait is None:
                return _settle(outcome, result, request, repeatable, unknown)
            time.sleep(wait)

    def _call(self, *args, **kwargs):
        return self._send(_request(*args, **kwargs), _repeatable(args[0]))

    def pages(
        self, method: Callable[..., Any], *ids: str | int, params: Mapping[str, Any] | None = None
    ) -> Generator[dict[str, Any], None, None]:
        """Yield every item of a list method, reading its pages as they are needed."""
        query = _query_params(params)
        page = _list_method(method)(*ids, params=query)
        yield from _items(page)
        seen: set[str] = set()
        while (cursor := page.get("next_page")) is not None:
            page = method(*ids, params=_next_page(query, cursor, seen))
            yield from _items(page)

    def run_with_local_tools(
        self, session_id: str, prompt: str, tools: Mapping[str, Callable[[Any], Any]]
    ) -> LocalToolsResult:
        """Send a prompt and follow its turn to the end, answering its custom tool calls.

        `tools` maps the name of a custom tool of the agent to a function that takes the call's input. An
        exception it raises is sent to the agent as the call's error. A call without a function here, such as
        one that waits for an approval, ends the wait with the stop reason `requires_action`.

        A prompt never answers a waiting call. Sent while the session waits, even "yes" ends that wait and the
        waiting calls never run: approve one with a `user.tool_confirmation` event instead.

        When an earlier turn ends with a refusal or at a spend limit, the message keeps waiting for the
        session's next message. The result then has that turn's stop reason and an empty `text`.
        """
        for name, tool in tools.items():
            if inspect.iscoroutinefunction(tool):
                raise _needs_async(name)
        events = self.sessions.events
        newest = events.list(session_id, params={"limit": 1, "order": "desc"})["data"]
        turn = _LocalTurn(tools, events.send(session_id, body=_user_message(prompt)))
        after = {"after": newest[0]["seq"]} if newest else None
        with closing(events.stream(session_id, params=after)) as stream:
            for event in stream:
                for call, (tool, value) in turn.read(event).items():
                    try:
                        outcome = tool(value)
                    except Exception as error:
                        outcome = error
                    # The call no longer waits: another client answered it or the turn ended. The events say which.
                    with suppress(ConflictError):
                        events.send(session_id, body=turn.answer(call, outcome))
                if (result := turn.result()) is not None:
                    return result
        raise RuntimeError("The session's events ended before the turn did")

    def _upload(self, data, **fields):
        """Upload bytes, or an open binary file from where it stands.

        `filename` is required; `content_type` and `expires_in_seconds` are not. A file is read a part at a
        time, and stands where it stood before when the upload fails.
        """
        file, start, size, version = _upload_source(data)
        if size == 0:
            return self._send(_empty_upload(fields))
        digest = hashlib.sha256()
        try:
            upload = self.files.create_upload(body={**fields, "size": size})
            for part in _upload_parts(upload, file, size, digest, version):
                # The answer and its stream hold each other, and with them the sent part, until a garbage collection.
                self._send(part, raw=True).stream = None
            return self.files.complete_upload(upload["id"], body={"sha256": digest.hexdigest()})
        except BaseException as error:
            _put_back(file, start, error)
            raise

    def _download(self, *args, **kwargs):
        return self._send(_request(*args, **kwargs), raw=True).content

    def _stream(self, *args, **kwargs):
        follower = _Follower(*args, **kwargs)
        while True:
            outcome = None
            try:
                with self._http.stream(**follower.open(), timeout=_stream_timeout(self._http)) as response:
                    if response.status_code == 204:
                        return
                    if response.is_success:
                        _check_stream(response)
                        follower.has_opened = True
                        for chunk in response.iter_bytes():
                            yield from follower.feed(chunk)
                            if follower.ended:
                                return
                    else:
                        outcome = self._read(response)
            except httpx.TransportError as error:
                outcome = error
            time.sleep(follower.wait(outcome))


class AsyncCheckfu(
    _Client,
    Resources[Coroutine[Any, Any, Any], AsyncGenerator[dict[str, Any], None], Coroutine[Any, Any, bytes]],
):
    _transport = httpx.AsyncClient

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        await self._http.aclose()

    async def _read(self, response, *, raw=False):
        if not response.is_success:
            _hurry(response)
        try:
            await response.aread()
        except (httpx.TransportError, httpx.DecodingError) as error:
            return _unreadable(response, error, raw)
        return response

    async def _send(self, request, repeatable=True, *, raw=False):
        unknown = False
        for attempt in count():
            try:
                async with self._http.stream(**request) as response:
                    outcome = await self._read(response, raw=raw)
                    result = _decode(outcome) if outcome.is_success and not raw else outcome
            except httpx.TransportError as error:
                outcome, result = error, None
            unknown = unknown or _uncertain(outcome)
            wait = _retry_wait(attempt, outcome, repeatable) if attempt < self._max_retries else None
            if wait is None:
                return _settle(outcome, result, request, repeatable, unknown)
            await asyncio.sleep(wait)

    async def _call(self, *args, **kwargs):
        return await self._send(_request(*args, **kwargs), _repeatable(args[0]))

    async def pages(
        self, method: Callable[..., Any], *ids: str | int, params: Mapping[str, Any] | None = None
    ) -> AsyncGenerator[dict[str, Any], None]:
        """Yield every item of a list method, reading its pages as they are needed."""
        query = _query_params(params)
        page = await _list_method(method)(*ids, params=query)
        for item in _items(page):
            yield item
        seen: set[str] = set()
        while (cursor := page.get("next_page")) is not None:
            page = await method(*ids, params=_next_page(query, cursor, seen))
            for item in _items(page):
                yield item

    async def run_with_local_tools(
        self, session_id: str, prompt: str, tools: Mapping[str, Callable[[Any], Any]]
    ) -> LocalToolsResult:
        """Send a prompt and follow its turn to the end, answering its custom tool calls.

        As on `Checkfu`. A function in `tools` may also be async.
        """
        events = self.sessions.events
        newest = (await events.list(session_id, params={"limit": 1, "order": "desc"}))["data"]
        turn = _LocalTurn(tools, await events.send(session_id, body=_user_message(prompt)))
        after = {"after": newest[0]["seq"]} if newest else None
        async with aclosing(events.stream(session_id, params=after)) as stream:
            async for event in stream:
                for call, (tool, value) in turn.read(event).items():
                    try:
                        outcome = tool(value)
                        if inspect.isawaitable(outcome):
                            outcome = await outcome
                    except Exception as error:
                        outcome = error
                    # The call no longer waits: another client answered it or the turn ended. The events say which.
                    with suppress(ConflictError):
                        await events.send(session_id, body=turn.answer(call, outcome))
                if (result := turn.result()) is not None:
                    return result
        raise RuntimeError("The session's events ended before the turn did")

    async def _upload(self, data, **fields):
        """Upload bytes, or an open binary file from where it stands.

        `filename` is required; `content_type` and `expires_in_seconds` are not. A file is read a part at a
        time, and stands where it stood before when the upload fails.
        """
        file, start, size, version = _upload_source(data)
        if size == 0:
            return await self._send(_empty_upload(fields))
        digest = hashlib.sha256()
        try:
            upload = await self.files.create_upload(body={**fields, "size": size})
            for part in _upload_parts(upload, file, size, digest, version):
                # The answer and its stream hold each other, and with them the sent part, until a garbage collection.
                (await self._send(part, raw=True)).stream = None
            return await self.files.complete_upload(upload["id"], body={"sha256": digest.hexdigest()})
        except BaseException as error:
            _put_back(file, start, error)
            raise

    async def _download(self, *args, **kwargs):
        return (await self._send(_request(*args, **kwargs), raw=True)).content

    async def _stream(self, *args, **kwargs):
        follower = _Follower(*args, **kwargs)
        while True:
            outcome = None
            try:
                async with self._http.stream(**follower.open(), timeout=_stream_timeout(self._http)) as response:
                    if response.status_code == 204:
                        return
                    if response.is_success:
                        _check_stream(response)
                        follower.has_opened = True
                        async for chunk in response.aiter_bytes():
                            for event in follower.feed(chunk):
                                yield event
                            if follower.ended:
                                return
                    else:
                        outcome = await self._read(response)
            except httpx.TransportError as error:
                outcome = error
            await asyncio.sleep(follower.wait(outcome))
