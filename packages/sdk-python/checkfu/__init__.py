"""Checkfu synchronous and asynchronous clients."""

import base64
import binascii
import hashlib
import hmac
import json
import os
import re
import time
from collections.abc import Mapping
from functools import partial
from importlib.resources import files
from types import SimpleNamespace
from urllib.parse import quote

import httpx

_ROUTES = json.loads(files(__package__).joinpath("routes.json").read_text("utf-8"))


# Only schema diagnostics with no submitted values are safe in tracebacks.
_NAME = r'"[a-zA-Z_]\w*"'
_PATH = rf"\n  at (?:\[(?:{_NAME}|[0-9]+)\])+"
_VALIDATION = re.compile(
    rf"(?:Model ID must not be blank\.|Expected (?:string|a value with a length of at least [0-9]+)){_PATH}"
    rf"|(?:Missing field {_NAME}\."
    rf"|Unknown field {_NAME}\.(?: Did you mean {_NAME}\?| Expected (?:one of )?{_NAME}(?:, {_NAME})*\.)?)"
    rf"(?:{_PATH})?",
    re.ASCII,
)


class APIError(Exception):
    """An unsuccessful HTTP response, including its correlation ID."""

    def __init__(self, response: httpx.Response):
        self.status = response.status_code
        self.request_id = response.headers.get("request-id")
        try:
            self.body = response.json()
        except ValueError:
            self.body = None
        summary = f"Checkfu returned HTTP {self.status} (request {self.request_id})"
        match self.body:
            case {
                "type": "error",
                "request_id": str(request_id),
                "error": {"type": "invalid_request_error", "message": str(message)},
            } if self.status == 400 and request_id == self.request_id:
                if len(message) <= 512 and _VALIDATION.fullmatch(message):
                    summary += ": " + " ".join(message.split())
        super().__init__(summary)


class AuthenticationError(APIError):
    pass


class NotFoundError(APIError):
    pass


class ConflictError(APIError):
    pass


class RateLimitError(APIError):
    pass


class WebhookVerificationError(ValueError):
    pass


def verify_webhook(body: bytes, headers: Mapping[str, str], secret: str) -> dict:
    """Verify the original bytes before decoding. Accept rotated signatures."""
    fields = {key.lower(): value for key, value in headers.items()}
    stamp = fields.get("webhook-timestamp", "").strip()
    delivery = fields.get("webhook-id", "").strip()
    signatures = fields.get("webhook-signature", "").split()
    if not delivery or not re.fullmatch(r"[0-9]{1,16}", stamp) or abs(int(time.time()) - int(stamp)) > 300:
        raise WebhookVerificationError("Missing delivery ID or invalid timestamp")
    try:
        key = base64.b64decode(secret.removeprefix("whsec_"), validate=True)
    except (ValueError, binascii.Error) as error:
        raise WebhookVerificationError("Invalid signing key") from error
    if not key:
        raise WebhookVerificationError("Empty signing key")
    signed = f"{delivery}.{stamp}.".encode() + body
    expected = b"v1," + base64.b64encode(hmac.digest(key, signed, hashlib.sha256))
    if not any(hmac.compare_digest(expected, token.encode()) for token in signatures):
        raise WebhookVerificationError("Invalid signature")
    event = json.loads(body)
    if not isinstance(event, dict) or event.get("type") != "event":
        raise ValueError("Expected a webhook event")
    return event


def _check(response):
    if not response.is_success:
        errors = {401: AuthenticationError, 403: AuthenticationError, 404: NotFoundError,
                  409: ConflictError, 429: RateLimitError}
        raise errors.get(response.status_code, APIError)(response)


def _decode(response):
    _check(response)
    return response.json() if response.content else None


def _request(route, *ids, body=None, params=None, idempotency_key=None):
    method, path, kind, supports_key = route
    if body is not None and kind != "body":
        raise TypeError("This operation does not accept a body")
    names = re.findall(r"\{(\w+)\}", path)
    if len(ids) != len(names):
        raise TypeError(f"Expected path arguments: {', '.join(names)}")
    for name, value in zip(names, ids):
        if value is None or str(value) in ("", ".", ".."):
            raise ValueError(f"Invalid {name}")
        path = path.replace("{" + name + "}", quote(str(value), safe=""))
    headers = {}
    if idempotency_key is not None:
        if not supports_key:
            raise TypeError("This operation does not accept idempotency_key")
        headers["Idempotency-Key"] = idempotency_key
    if kind == "stream":
        headers["Accept"] = "text/event-stream"
    return dict(method=method, url=path, params=params, json=body, headers=headers)


def _check_stream(response):
    _check(response)
    media = response.headers.get("content-type", "").partition(";")[0].strip()
    if media.lower() != "text/event-stream":
        raise ValueError(f"Expected text/event-stream, got {media or 'missing Content-Type'}")


class _Events:
    def __init__(self):
        self.data = []
        self.first_line = True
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
        if not line and self.data:
            payload = "\n".join(self.data)
            self.data.clear()
            return json.loads(payload)
        if line == "data" or line.startswith("data:"):
            self.data.append(line[5:].removeprefix(" "))


def _setting(name, value):
    variable = "CHECKFU_" + name.upper()
    if value is None:
        value = os.getenv(variable)
    if not value or not value.strip():
        raise ValueError(f"Provide a nonblank {name} or set {variable}")
    return value


class _Client:
    def __init__(self, *, base_url=None, api_key=None, workspace=None, timeout=600):
        url = httpx.URL(_setting("base_url", base_url))
        key = _setting("api_key", api_key).strip()
        if not key.isascii() or not key.isprintable():
            raise ValueError("Invalid api_key or CHECKFU_API_KEY")
        if not url.host or url.userinfo or url.query or url.fragment or not (
            url.scheme == "https" or url.scheme == "http" and url.host in ("localhost", "127.0.0.1", "::1")
        ):
            raise ValueError("Use an HTTPS server or loopback HTTP")
        headers = {"Authorization": f"Bearer {key}"}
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
        self._http = self._transport(base_url=base, headers=headers, timeout=timeout)
        for name, route in _ROUTES.items():
            *groups, operation = name.split(".")
            resource = self
            for group in groups:
                if not hasattr(resource, group):
                    setattr(resource, group, SimpleNamespace())
                resource = getattr(resource, group)
            call = self._stream if route[2] == "stream" else self._call
            setattr(resource, operation, partial(call, route))


class Checkfu(_Client):
    _transport = httpx.Client

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        self._http.close()

    def _call(self, *args, **kwargs):
        return _decode(self._http.request(**_request(*args, **kwargs)))

    def _stream(self, *args, **kwargs):
        with self._http.stream(**_request(*args, **kwargs)) as response:
            if not response.is_success:
                response.read()
            if response.status_code == 204:
                return
            _check_stream(response)
            events = _Events()
            for chunk in response.iter_bytes():
                for event in events.feed(chunk):
                    yield event


class AsyncCheckfu(_Client):
    _transport = httpx.AsyncClient

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        await self.aclose()

    async def aclose(self):
        await self._http.aclose()

    async def _call(self, *args, **kwargs):
        return _decode(await self._http.request(**_request(*args, **kwargs)))

    async def _stream(self, *args, **kwargs):
        async with self._http.stream(**_request(*args, **kwargs)) as response:
            if not response.is_success:
                await response.aread()
            if response.status_code == 204:
                return
            _check_stream(response)
            events = _Events()
            async for chunk in response.aiter_bytes():
                for event in events.feed(chunk):
                    yield event
