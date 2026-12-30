import asyncio
import base64
import gc
import hashlib
import hmac
import inspect
import io
import json
import os
import pickle
import tempfile
import threading
import tracemalloc
import traceback
import unittest
from functools import partial
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from operator import attrgetter
from pathlib import Path
from unittest.mock import patch

import httpx

import checkfu
from checkfu import (
    APIError,
    AsyncCheckfu,
    AuthenticationError,
    Checkfu,
    NotFoundError,
    PermissionDeniedError,
    WebhookVerificationError,
    verify_webhook,
)

LOCAL_TOOLS_CASES = Path(__file__).parents[2] / "sdk/test/local-tools-cases.json"
EVENT = {
    "type": "event",
    "id": "evt_test",
    "created_at": "2026-12-25T00:00:00.000Z",
    "data": {"type": "future.test", "id": "sess_test"},
}
BODY = json.dumps(EVENT).encode()
KEY = b"fixture-signing-key"
SECRET = "whsec_" + base64.b64encode(KEY).decode()


def headers(timestamp=1234567890, body=BODY):
    signature = hmac.digest(KEY, f"evt_test.{timestamp}.".encode() + body, "sha256")
    return {
        "Webhook-Id": "evt_test",
        "Webhook-Timestamp": str(timestamp),
        "Webhook-Signature": "v1,previous v1," + base64.b64encode(signature).decode(),
    }


@patch("checkfu.time.time", return_value=1234567890)
class Webhooks(unittest.TestCase):
    def test_says_why_a_delivery_is_refused(self, _):
        def refusal(changed, secret=SECRET):
            with self.assertRaises(WebhookVerificationError) as raised:
                verify_webhook(BODY, {**headers(), **changed}, secret)
            return str(raised.exception)

        for name in ("Webhook-Id", "Webhook-Timestamp", "Webhook-Signature"):
            self.assertIn("Missing webhook header", refusal({name: ""}))
        self.assertIn("not a number of seconds", refusal({"Webhook-Timestamp": "yesterday"}))
        late = headers(1234567890 - 301)
        self.assertIn("not within 300 seconds of this machine's time", refusal(late))
        self.assertIn("signing secret", refusal({}, "whsec_***"))
        self.assertIn("pass the body exactly as it was received", refusal({"Webhook-Signature": "v1,other"}))

    def test_rotation_and_unknown_event(self, _):
        self.assertEqual(verify_webhook(BODY, headers(), SECRET)["data"]["type"], "future.test")

    def test_says_that_the_body_is_bytes(self, _):
        for body, kind in ((EVENT, "dict"), (BODY.decode(), "str")):
            with self.subTest(kind), self.assertRaisesRegex(TypeError, f"bytes that were received, not {kind}"):
                verify_webhook(body, headers(), SECRET)
        self.assertEqual(verify_webhook(memoryview(BODY), headers(), SECRET)["id"], EVENT["id"])

    def test_rejects_wrong_bytes_and_key(self, _):
        for body, secret in [(BODY + b" ", SECRET), (BODY, "YWJj"), (BODY, "whsec_")]:
            with self.assertRaises(WebhookVerificationError):
                verify_webhook(body, headers(), secret)

    def test_rejects_stale_or_future_delivery(self, _):
        for delta in (-301, 301):
            with self.assertRaises(WebhookVerificationError):
                verify_webhook(BODY, headers(1234567890 + delta), SECRET)

    def test_rejects_a_signed_body_that_is_not_an_event(self, _):
        for body in (b"", b"{", b"\xff", b"[]", b'{"type":"other"}'):
            with self.subTest(body), self.assertRaises(WebhookVerificationError):
                verify_webhook(body, headers(body=body), SECRET)

    def test_rejects_a_signed_event_without_what_every_event_has(self, _):
        data = EVENT["data"]
        for changed in (
            {"id": ""},
            {"created_at": None},
            {"data": None},
            {"data": []},
            {"data": {**data, "type": ""}},
            {"data": {"type": "future.test"}},
        ):
            body = json.dumps({**EVENT, **changed}).encode()
            with self.subTest(changed), self.assertRaises(WebhookVerificationError):
                verify_webhook(body, headers(body=body), SECRET)


class Client(unittest.TestCase):
    def test_says_where_an_argument_belongs(self):
        with Checkfu(base_url="http://localhost", api_key="test") as client:
            for call, told in [
                (lambda: client.sessions.create(agent="agent_1"), 'Pass agent in body={"agent": ...}'),
                (lambda: client.agents.list(limit=5), 'Pass limit in params={"limit": ...}'),
                (lambda: client.agents.create({"name": "A"}), "Pass a request as body="),
            ]:
                with self.subTest(told), self.assertRaises(TypeError) as raised:
                    call()
                self.assertIn(told, str(raised.exception))
            with self.assertRaisesRegex(ValueError, "Invalid agent_id: ''"):
                client.agents.retrieve("")

    def test_path_values_are_required(self):
        with Checkfu(base_url="http://localhost", api_key="test") as client:
            with self.assertRaises(TypeError):
                client.agents.retrieve()
            with self.assertRaises(ValueError):
                client.sessions.events.list("..")

    def test_refuses_remote_cleartext_credentials(self):
        with self.assertRaises(ValueError):
            Checkfu(base_url="http://example.test", api_key="test")


class Configuration(unittest.TestCase):
    def test_rejects_missing_or_blank_settings_before_transport(self):
        settings = {"base_url": "https://server.test", "api_key": "fixture-secret"}
        for client in (Checkfu, AsyncCheckfu):
            for name in settings:
                variable = "CHECKFU_" + name.upper()
                env = {"CHECKFU_" + k.upper(): v for k, v in settings.items()}
                missing = env.copy()
                del missing[variable]
                cases = [
                    (missing, {}),
                    (missing, {name: None}),
                    (env, {name: ""}),
                    (env, {name: " \t "}),
                    ({**env, variable: ""}, {}),
                    ({**env, variable: " \t "}, {}),
                ]
                for index, (source, args) in enumerate(cases):
                    with self.subTest(client=client, name=name, case=index), patch.dict(
                        "os.environ", source, clear=True
                    ), patch.object(client, "_transport") as transport:
                        with self.assertRaisesRegex(ValueError, f"{name}.*{variable}") as exc:
                            client(**args)
                        self.assertNotIn("fixture-secret", str(exc.exception))
                        transport.assert_not_called()

    def test_explicit_settings_override_environment_unless_none(self):
        env = {"CHECKFU_BASE_URL": "https://server.test", "CHECKFU_API_KEY": " ambient "}
        for client in (Checkfu, AsyncCheckfu):
            with patch.dict("os.environ", env, clear=True), patch.object(client, "_transport") as transport:
                client(base_url=None, api_key=None)
                given = transport.call_args.kwargs
                self.assertEqual(given["base_url"], "https://server.test")
                self.assertEqual(given["headers"], {"Authorization": "Bearer ambient"})
                self.assertEqual(given["timeout"], 600)
                client(base_url="http://localhost", api_key="\texplicit ", timeout=10)
                given = transport.call_args.kwargs
                self.assertEqual(given["base_url"], "http://localhost")
                self.assertEqual(given["headers"], {"Authorization": "Bearer explicit"})
                self.assertEqual(given["timeout"], 10)

    def test_invalid_api_key_never_reaches_transport(self):
        for client in (Checkfu, AsyncCheckfu):
            for key in ("fixture-secret\r\ninvalid", "fixture-secret\x7f", "fixture-secreté"):
                with patch.dict("os.environ", {"CHECKFU_API_KEY": key}, clear=True), patch.object(
                    client, "_transport"
                ) as transport:
                    for value in (key, None):
                        with self.assertRaisesRegex(ValueError, "api_key") as exc:
                            client(base_url="http://localhost", api_key=value)
                        self.assertNotIn("fixture-secret", str(exc.exception))
                    transport.assert_not_called()

    @patch("checkfu._retry_wait", side_effect=[0, None, 0, None])
    def test_asks_for_the_api_key_before_every_request(self, _):
        sent = []

        def respond(request):
            sent.append(request.headers["authorization"])
            return httpx.Response([503, 200, 204][(len(sent) - 1) % 3], json={"data": []})

        def config(keys):
            return dict(base_url="https://example.test", api_key=lambda: keys.pop(0))

        async def later(key):
            return key

        transport = httpx.MockTransport(respond)
        with patch.object(Checkfu, "_transport", staticmethod(partial(httpx.Client, transport=transport))):
            with Checkfu(**config(["first", "second", " third ", "fixture-secret\n1"])) as client:
                client.agents.list()
                self.assertEqual(list(client.sessions.events.stream("sess_1")), [])
                with self.assertRaisesRegex(ValueError, "api_key") as exc:
                    client.agents.list()
                self.assertNotIn("fixture-secret", str(exc.exception))
            with patch.dict("os.environ", {"CHECKFU_API_KEY": "ambient"}), Checkfu(**config([None])) as client:
                with self.assertRaisesRegex(ValueError, "api_key"):
                    client.agents.list()
            with Checkfu(base_url="https://example.test", api_key=partial(later, "key")) as client:
                with self.assertRaisesRegex(TypeError, "AsyncCheckfu"):
                    client.agents.list()

        async def run():
            async with AsyncCheckfu(**config(["first", later("second"), later(" third ")])) as client:
                await client.agents.list()
                self.assertEqual([event async for event in client.sessions.events.stream("sess_1")], [])

        with patch.object(AsyncCheckfu, "_transport", staticmethod(partial(httpx.AsyncClient, transport=transport))):
            asyncio.run(run())
        self.assertEqual(sent, ["Bearer first", "Bearer second", "Bearer third"] * 2)

    def test_error_without_a_request_id_names_none(self):
        for headers, text in (
            ({}, "Checkfu returned HTTP 503"),
            ({"request-id": "req_1"}, "Checkfu returned HTTP 503 (request req_1)"),
        ):
            error = APIError(httpx.Response(503, headers=headers, text="<html>upstream</html>"))
            self.assertEqual(str(error), text)

    def test_base_url_preserves_proxy_before_one_version_suffix(self):
        for client in (Checkfu, AsyncCheckfu):
            for base in ("https://server.test", "https://server.test/edge%2Fproxy"):
                for suffix in ("", "/", "/v1", "/v1/"):
                    env = {"CHECKFU_BASE_URL": base + suffix, "CHECKFU_API_KEY": "test"}
                    with self.subTest(client=client, url=base + suffix), patch.dict(
                        "os.environ", env, clear=True
                    ), patch.object(client, "_transport") as transport:
                        client()
                        self.assertEqual(transport.call_args.kwargs["base_url"], base)

    def test_invalid_workspace_never_falls_back_to_default(self):
        for client in (Checkfu, AsyncCheckfu):
            for workspace in (
                " ", ".", "..", "a/b", "a\\b", "a\rb", "x" * 129,
                "ws_é", "a\tb", "a\x00b", "z\x7f", "ab\n",
            ):
                with self.subTest(client=client, workspace=workspace), self.assertRaisesRegex(
                    ValueError, "workspace"
                ):
                    client(base_url="https://server.test", api_key="test", workspace=workspace)


class Streams(unittest.IsolatedAsyncioTestCase):
    async def test_stream_responses(self):
        def respond(request):
            if status == 200 and "after" in request.url.params:
                return httpx.Response(204)
            return httpx.Response(status, headers=headers, content=body)

        config = dict(base_url="https://example.test", api_key="test")
        transport = httpx.MockTransport(respond)
        with patch.object(Checkfu, "_transport", staticmethod(partial(httpx.Client, transport=transport))):
            sync = Checkfu(**config)
            self.addCleanup(sync.close)
        with patch.object(AsyncCheckfu, "_transport", staticmethod(partial(httpx.AsyncClient, transport=transport))):
            client = AsyncCheckfu(**config)
            self.addAsyncCleanup(client.aclose)

        async def read_sync():
            return list(sync.sessions.events.stream("test"))

        async def read_async():
            return [event async for event in client.sessions.events.stream("test")]

        for read in (read_sync, read_async):
            with self.subTest(reader=read.__name__):
                status, body = 200, b"<html>Sign in</html>"
                for media in ("text/html", None):
                    headers = {"Content-Type": media} if media else {}
                    with self.assertRaisesRegex(ValueError, media or "missing") as exc:
                        await read()
                    self.assertNotIn("Sign in", str(exc.exception))
                headers = {"Content-Type": "Text/Event-Stream ; charset=utf-8"}
                body = b'data: {"seq":1}\n\n'
                self.assertEqual(await read(), [{"seq": 1}])
                body = (
                    '\ufeffdata: {"seq":1,"text":"hello\ufeffworld"}\n\n'
                    'data: {"seq":2}\n\n'
                    '\ufeffdata: {"seq":3}\n\n'
                ).encode()
                self.assertEqual(await read(), [{"seq": 1, "text": "hello\ufeffworld"}, {"seq": 2}])
                status, headers, body = 204, {}, b""
                self.assertEqual(await read(), [])
                status, body = 401, b'{"error":"expired"}'
                with self.assertRaises(AuthenticationError) as exc:
                    await read()
                self.assertEqual(exc.exception.body, {"error": "expired"})


class Errors(unittest.IsolatedAsyncioTestCase):
    async def test_validation_errors(self):
        def respond(request):
            return httpx.Response(400, headers={"request-id": "req_test"}, json=envelope)

        config = dict(base_url="https://example.test", api_key="fixture-secret")
        transport = httpx.MockTransport(respond)
        with patch.object(Checkfu, "_transport", staticmethod(partial(httpx.Client, transport=transport))):
            sync = Checkfu(**config)
            self.addCleanup(sync.close)
        with patch.object(AsyncCheckfu, "_transport", staticmethod(partial(httpx.AsyncClient, transport=transport))):
            client = AsyncCheckfu(**config)
            self.addAsyncCleanup(client.aclose)

        for body, message in (
            ({"name": "test"}, 'Missing field "model".'),
            (
                {"name": "test", "model": {"id": "m", "speed": 1}},
                'Unknown field "speed". Expected one of "id", "effort".\n  at model.speed',
            ),
            ({"name": "test", "model": "   "}, 'Model ID must not be blank.\n  at model'),
            ({"name": "", "model": "test"}, 'Expected a value with a length of at least 1\n  at name'),
            ({"sytem": "test"}, 'Unknown field "sytem". Did you mean "system"?'),
            ({"name": 1, "model": "test"}, "Expected string\n  at name"),
            ({}, "Expected a value between 1 and 524288000\n  at size"),
            ({}, 'Expected "active" | "archived"\n  at status'),
            ({}, "Unknown query parameter limt; did you mean limit?"),
            ({}, "Unknown query parameter event_deltas; did you mean event_deltas[]?"),
            ({}, "Expected an RFC 3339 time such as 2026-12-20T09:00:00Z\n  at events[0].scheduled_for"),
            ({}, "Expected a time in the future, at most 30 days ahead\n  at events[0].scheduled_for"),
            ({}, "Expected an RFC 3339 time with a time zone, such as 2026-12-18T00:00:00Z, or a date, such as 2026-12-18\n  at from"),
        ):
            envelope = {
                "type": "error",
                "request_id": "req_test",
                "error": {"type": "invalid_request_error", "message": message},
            }
            with self.assertRaises(APIError) as first:
                sync.agents.create(body=body)
            with self.assertRaises(APIError) as second:
                await client.agents.create(body=body)
            for error in (first.exception, second.exception):
                self.assertEqual(str(error), "Checkfu returned HTTP 400 (request req_test): " + " ".join(message.split()))
                self.assertEqual(error.body, envelope)

    def test_error_fallback_does_not_print_untrusted_content(self):
        for content in (
            b"<html>fixture-secret</html>",
            b'["fixture-secret"]',
            b'{"type":"error","error":"fixture-secret"}',
            b'{"type":"error","request_id":"req_test","error":{"type":"invalid_request_error","message":"fixture-secret"}}',
            *(
                json.dumps(
                    {
                        "type": "error",
                        "request_id": "req_test",
                        "error": {"type": "invalid_request_error", "message": message},
                    }
                ).encode()
                for message in (
                    "Expected string, got fixture-secret\n  at name",
                    "Expected each repository mounted once: https://fixture-secret is mounted at a and at b",
                    "Unknown query parameter fixture-secret; did you mean limit?",
                )
            ),
        ):
            error = APIError(httpx.Response(400, headers={"request-id": "req_test"}, content=content))
            self.assertEqual(str(error), "Checkfu returned HTTP 400 (request req_test)")

    def test_error_survives_a_process_boundary(self):
        body = {
            "type": "error",
            "request_id": "req_test",
            "error": {"type": "not_found_error", "code": "resource_not_found", "message": "gone"},
        }
        error = NotFoundError(httpx.Response(404, headers={"request-id": "req_test"}, json=body))
        copy = pickle.loads(pickle.dumps(error))
        self.assertIs(type(copy), NotFoundError)
        self.assertEqual((str(copy), vars(copy)), (str(error), vars(error)))

    def test_names_the_reason_but_not_the_message(self):
        def error(status, **detail):
            body = {"type": "error", "request_id": "req_test", "error": {"message": "fixture-secret", **detail}}
            with self.assertRaises(APIError) as raised:
                transport = httpx.MockTransport(
                    lambda _: httpx.Response(status, headers={"request-id": "req_test"}, json=body)
                )
                with patch.object(Checkfu, "_transport", staticmethod(partial(httpx.Client, transport=transport))):
                    with Checkfu(base_url="https://example.test", api_key="test", max_retries=0) as client:
                        client.agents.list()
            return raised.exception

        full = error(429, type="rate_limit_error", code="session_queue_full")
        self.assertEqual(str(full), "Checkfu returned HTTP 429 session_queue_full (request req_test)")
        self.assertEqual((full.type, full.code), ("rate_limit_error", "session_queue_full"))
        taken = error(409, type="conflict_error")
        self.assertEqual(str(taken), "Checkfu returned HTTP 409 conflict_error (request req_test)")
        self.assertIsNone(taken.code)
        denied = error(403, type="permission_error")
        self.assertIsInstance(denied, PermissionDeniedError)
        self.assertIsInstance(denied, AuthenticationError)
        odd = error(409, type="conflict_error", code="Fixture-secret 1")
        self.assertEqual(str(odd), str(taken))


class Idempotency(unittest.IsolatedAsyncioTestCase):
    async def test_retries_the_original_json_even_if_the_caller_changes_it(self):
        for client in (Checkfu, AsyncCheckfu):
            body = {"name": "Café", "metadata": {"owner": "first"}}
            original = httpx.Request("POST", "/", json=body).content
            sent = []

            def respond(request):
                sent.append(request)
                if len(sent) == 1:
                    body["metadata"]["owner"] = "second"
                    return httpx.Response(503)
                return httpx.Response(201, json={"id": "agent_1"})

            transport = partial(client._transport, transport=httpx.MockTransport(respond))
            with (
                self.subTest(client=client.__name__),
                patch.object(client, "_transport", staticmethod(transport)),
                patch("checkfu.time.sleep"),
                patch("checkfu.asyncio.sleep"),
            ):
                config = dict(base_url="https://example.test", api_key="test")
                if client is Checkfu:
                    with Checkfu(**config) as api:
                        api.agents.create(body=body)
                        api.agents.create(body=body)
                else:
                    async with AsyncCheckfu(**config) as api:
                        await api.agents.create(body=body)
                        await api.agents.create(body=body)
                first, retry, later = sent
                self.assertEqual(first.content, original)
                self.assertEqual(retry.content, original)
                self.assertEqual(later.content, httpx.Request("POST", "/", json=body).content)
                self.assertEqual(first.headers["Idempotency-Key"], retry.headers["Idempotency-Key"])
                self.assertNotEqual(first.headers["Idempotency-Key"], later.headers["Idempotency-Key"])
                self.assertEqual([r.headers["Content-Type"] for r in sent], ["application/json"] * 3)

    async def test_key_support(self):
        sent = []

        def respond(request):
            sent.append(request.headers.get_list("Idempotency-Key"))
            return httpx.Response(204)

        config = dict(base_url="https://example.test", api_key="test")
        transport = httpx.MockTransport(respond)
        with patch.object(Checkfu, "_transport", staticmethod(partial(httpx.Client, transport=transport))):
            with Checkfu(**config) as client:
                with self.subTest(client="sync"), self.assertRaisesRegex(TypeError, "idempotency_key"):
                    client.api_keys.create(body={}, idempotency_key="unsafe")
                self.assertEqual(sent, [])
                client.agents.create(body={}, idempotency_key="create")
                client.automations.run("auto", idempotency_key="run")
                client.agents.list()
                self.assertEqual(sent, [["create"], ["run"], []])
                client.agents.create(body={})
                client.agents.create(body={})
                self.assertEqual([len(keys) for keys in sent[3:]], [1, 1])
                self.assertNotEqual(sent[3], sent[4])
        sent.clear()
        with patch.object(AsyncCheckfu, "_transport", staticmethod(partial(httpx.AsyncClient, transport=transport))):
            async with AsyncCheckfu(**config) as api:
                with self.subTest(client="async"), self.assertRaisesRegex(TypeError, "idempotency_key"):
                    await api.api_keys.create(body={}, idempotency_key="unsafe")
                self.assertEqual(sent, [])
                await api.agents.create(body={}, idempotency_key="create")
                await api.automations.run("auto", idempotency_key="run")
                await api.agents.list()
                self.assertEqual(sent, [["create"], ["run"], []])


class Streaming(unittest.IsolatedAsyncioTestCase):
    async def test_only_cr_and_lf_end_a_line(self):
        text = "one\u2028two\u2029three\x85four \u00e9"
        body = "".join(
            f"data: {json.dumps({'seq': seq, 'text': text}, ensure_ascii=False)}{end}{end}"
            for seq, end in enumerate(("\n", "\r\n", "\r"), 1)
        ).encode()
        want = [{"seq": seq, "text": text} for seq in (1, 2, 3)]
        config = dict(base_url="https://example.test", api_key="test")
        for size in (1, 7, len(body)):
            chunks = [body[at:at + size] for at in range(0, len(body), size)]

            async def pieces():
                for chunk in chunks:
                    yield chunk

            def respond(streamed):
                return httpx.MockTransport(
                    lambda request: httpx.Response(204)
                    if "after" in request.url.params
                    else httpx.Response(200, headers={"Content-Type": "text/event-stream"}, content=streamed())
                )

            sync = partial(httpx.Client, transport=respond(lambda: iter(chunks)))
            with patch.object(Checkfu, "_transport", staticmethod(sync)), Checkfu(**config) as client:
                self.assertEqual(list(client.sessions.events.stream("ses_1")), want)
            with patch.object(
                AsyncCheckfu, "_transport", staticmethod(partial(httpx.AsyncClient, transport=respond(pieces)))
            ):
                async with AsyncCheckfu(**config) as client:
                    self.assertEqual([event async for event in client.sessions.events.stream("ses_1")], want)

    def test_default_timeout_outlasts_a_held_message(self):
        with Checkfu(base_url="https://example.test", api_key="test") as client:
            self.assertEqual(client._http.timeout, httpx.Timeout(600))


class BothClients(unittest.IsolatedAsyncioTestCase):
    """Each case runs on both clients: `calls` maps a client to what it does, `answers` are the responses."""

    async def both(self, answers, call, **config):
        config = dict(base_url="https://example.test", api_key="test", **config)
        runs = []
        for client in (Checkfu, AsyncCheckfu):
            sent, waits, queue = [], [], list(answers)

            def respond(request):
                sent.append(request)
                answer = queue.pop(0)
                if isinstance(answer, Exception):
                    raise type(answer)(str(answer))
                return httpx.Response(**answer)

            async def pause(seconds):
                waits.append(seconds)

            transport = partial(client._transport, transport=httpx.MockTransport(respond))
            with (
                patch.object(client, "_transport", staticmethod(transport)),
                patch("checkfu.time.sleep", waits.append),
                patch("checkfu.asyncio.sleep", pause),
            ):
                api = client(**config)
                try:
                    result = call(api)
                    if hasattr(result, "__aiter__"):
                        result = [item async for item in result]
                    elif hasattr(result, "__await__"):
                        result = await result
                    elif hasattr(result, "__next__"):
                        result = list(result)
                except (APIError, AttributeError, TypeError, ValueError, RuntimeError, httpx.TransportError, httpx.DecodingError) as error:
                    result = error
                runs.append((result, sent, waits))
        return runs


class Calls(BothClients):
    async def test_deletes_only_the_reviewed_artifact(self):
        receipt = {"id": "art_review", "type": "artifact_deleted"}
        for result, sent, _ in await self.both(
            [dict(status_code=200, json=receipt)],
            lambda client: client.artifacts.delete_if_version("art_review", params={"expected_version": 2}),
        ):
            self.assertEqual(result, receipt)
            self.assertEqual(len(sent), 1)
            self.assertEqual(sent[0].method, "DELETE")
            self.assertEqual(sent[0].url.raw_path, b"/v1/artifacts/art_review/delete_if_version?expected_version=2")

    async def test_repeats_a_safe_call_and_waits_as_told(self):
        answers = [
            dict(status_code=429, headers={"Retry-After": "7"}),
            httpx.ConnectError("refused"),
            dict(status_code=200, json={"id": "agent_1"}),
        ]
        for result, sent, waits in await self.both(answers, lambda api: api.agents.retrieve("agent_1")):
            self.assertEqual(result, {"id": "agent_1"})
            self.assertEqual(len(sent), 3)
            self.assertEqual(waits[0], 7)
            self.assertTrue(0.75 <= waits[1] <= 1)

    async def test_gives_up_after_max_retries(self):
        answers = [dict(status_code=503, headers={"Retry-After": "900"})] * 2
        for result, sent, waits in await self.both(answers, lambda api: api.agents.list(), max_retries=1):
            self.assertEqual((result.status, len(sent), waits), (503, 2, [60]))

    async def test_repeats_a_create_with_one_idempotency_key(self):
        created = dict(status_code=201, json={"id": "agent_1"})
        for failure in (dict(status_code=500), httpx.ReadError("reset")):
            for result, sent, _ in await self.both([failure, created], lambda api: api.agents.create(body={})):
                self.assertEqual(result, {"id": "agent_1"})
                self.assertEqual(len({request.headers["Idempotency-Key"] for request in sent}), 1)
                self.assertEqual(len(sent), 2)
            keyed = lambda api: api.agents.create(body={}, idempotency_key="k")
            for result, sent, _ in await self.both([failure, created], keyed):
                self.assertEqual(result, {"id": "agent_1"})
                self.assertEqual([request.headers["Idempotency-Key"] for request in sent], ["k", "k"])

    async def test_interrupted_receipts_keep_retry_advice(self):
        class Interrupted(httpx.SyncByteStream, httpx.AsyncByteStream):
            def __iter__(self):
                yield b'{"id":"private'
                raise httpx.ReadError("connection reset")

            async def __aiter__(self):
                for chunk in self:
                    yield chunk

        create = lambda api: api.sessions.create(body={})
        done = dict(status_code=201, json={"id": "ses_1"})
        stopped = dict(status_code=201, headers={"x-should-retry": "false"}, stream=Interrupted())
        delayed = dict(status_code=201, headers={"Retry-After": "7"}, stream=Interrupted())
        for result, sent, waits in await self.both([stopped, done], create):
            with self.subTest(refused=True):
                self.assertIsInstance(result, httpx.ReadError)
                self.assertEqual((len(sent), waits), (1, []))
                self.assertIn(repr(sent[0].headers["Idempotency-Key"]), result.__notes__[0])
                self.assertNotIn("private", str(result))
        for result, sent, waits in await self.both([delayed, done], create):
            with self.subTest(delayed=True):
                self.assertEqual(result, {"id": "ses_1"})
                self.assertEqual(waits, [7])
                self.assertEqual(len({request.headers["Idempotency-Key"] for request in sent}), 1)
        update = lambda api: api.agents.update("agent_1", body={})
        for result, sent, waits in await self.both([delayed], update):
            self.assertIsInstance(result, httpx.ReadError)
            self.assertEqual((len(sent), waits), (1, []))
            self.assertIn("Check before you send it again", result.__notes__[0])
        download = lambda api: api.files.download("file_1")
        for result, _, _ in await self.both([dict(status_code=200, stream=Interrupted())], download, max_retries=0):
            self.assertIsInstance(result, httpx.ReadError)
            self.assertEqual(str(result), "connection reset")

    async def test_corrupt_compressed_receipts_keep_retry_advice_and_recovery_notes(self):
        create = lambda api: api.sessions.create(body={})
        lost = dict(
            status_code=201,
            headers={"Content-Encoding": "gzip", "Retry-After": "2"},
            stream=httpx.ByteStream(b"broken gzip"),
        )
        done = dict(status_code=201, json={"id": "ses_1"})
        for result, sent, waits in await self.both([lost, done], create):
            self.assertEqual(result, {"id": "ses_1"})
            self.assertEqual(waits, [2])
            self.assertEqual(len({request.headers["Idempotency-Key"] for request in sent}), 1)
        for result, sent, waits in await self.both([lost, lost], create, max_retries=1):
            self.assertIsInstance(result, httpx.ReadError)
            self.assertEqual((len(sent), waits), (2, [2]))
            self.assertIn(repr(sent[0].headers["Idempotency-Key"]), result.__notes__[0])
        update = lambda api: api.agents.update("agent_1", body={})
        for result, sent, waits in await self.both([lost], update):
            self.assertIsInstance(result, httpx.ReadError)
            self.assertEqual((len(sent), waits), (1, []))
            self.assertIn("Check before you send it again", result.__notes__[0])

    async def test_corrupt_compression_respects_status_and_raw_downloads(self):
        def broken(status, **headers):
            return dict(status_code=status, headers={"Content-Encoding": "gzip", **headers},
                        stream=httpx.ByteStream(b"broken gzip"))

        create = lambda api: api.sessions.create(body={})
        for result, sent, waits in await self.both([broken(201, **{"x-should-retry": "false"})], create):
            self.assertIsInstance(result, httpx.ReadError)
            self.assertEqual((len(sent), waits), (1, []))
        for result, sent, waits in await self.both([broken(409)], create):
            self.assertIsInstance(result, checkfu.ConflictError)
            self.assertEqual((len(sent), waits), (1, []))
            self.assertIn(repr(sent[0].headers["Idempotency-Key"]), result.__notes__[0])
        for status in (204, 205):
            for result, _, _ in await self.both([broken(status)], create):
                self.assertIsNone(result)
        download = lambda api: api.files.download("file_1")
        for result, sent, waits in await self.both([broken(200)], download):
            self.assertIsInstance(result, httpx.DecodingError)
            self.assertEqual((len(sent), waits), (1, []))

    async def test_retries_an_unreadable_receipt_with_the_original_key(self):
        create = lambda api: api.sessions.create(body={})
        lost = [dict(status_code=201, headers={"Retry-After": "2"}), dict(status_code=201, content=b'{"id":"private')]
        done = dict(status_code=201, json={"id": "ses_1"})
        for result, sent, waits in await self.both([*lost, done], create):
            self.assertEqual(result, {"id": "ses_1"})
            self.assertEqual(waits[0], 2)
            self.assertEqual(len(sent), 3)
            self.assertEqual(len({request.headers["Idempotency-Key"] for request in sent}), 1)
        for result, sent, _ in await self.both(lost, create, max_retries=1):
            self.assertIsInstance(result, httpx.ReadError)
            self.assertEqual(len(sent), 2)
            self.assertIn(repr(sent[0].headers["Idempotency-Key"]), result.__notes__[0])
            self.assertNotIn("private", str(result))

    async def test_does_not_repeat_an_unsafe_or_refused_retry_after_receipt_loss(self):
        update = lambda api: api.agents.update("agent_1", body={})
        for result, sent, waits in await self.both([dict(status_code=200)], update):
            self.assertIsInstance(result, httpx.ReadError)
            self.assertEqual((len(sent), waits), (1, []))
            self.assertIn("Check before you send it again", result.__notes__[0])
        stopped = dict(status_code=201, headers={"x-should-retry": "false"})
        for result, sent, waits in await self.both([stopped], lambda api: api.sessions.create(body={})):
            self.assertIsInstance(result, httpx.ReadError)
            self.assertEqual((len(sent), waits), (1, []))

    async def test_allows_no_content_and_empty_downloads(self):
        for status in (204, 205):
            for result, _, _ in await self.both([dict(status_code=status)], lambda api: api.agents.list()):
                self.assertIsNone(result)
        for result, _, _ in await self.both([dict(status_code=200)], lambda api: api.files.download("file_1")):
            self.assertEqual(result, b"")

    async def test_repeats_any_write_the_server_did_not_take(self):
        def limited(**more):
            error = {"type": "rate_limit_error", "message": "slow down"}
            return dict(status_code=429, headers={"Retry-After": "3"}, json={"type": "error", "error": error, **more})

        done = dict(status_code=200, json={})
        update = lambda api: api.agents.update("agent_1", body={})
        for untaken in (limited(), httpx.ConnectError("refused"), httpx.ConnectTimeout("slow")):
            for result, sent, _ in await self.both([untaken, done], update):
                self.assertEqual((result, len(sent)), ({}, 2))
        for unsure in (dict(status_code=429), limited(accepted=[{}]), limited(unconfirmed_index=0)):
            for result, sent, _ in await self.both([unsure, done], update):
                self.assertEqual((result.status, len(sent)), (429, 1))

    async def test_a_failure_says_what_to_do_next(self):
        limited = dict(status_code=429, headers={"Retry-After": "90"})
        for result, _, _ in await self.both([limited], lambda api: api.agents.list(), max_retries=0):
            self.assertEqual(result.retry_after, 90)
            self.assertIn("retry after 90 s", str(result))
        for failure in (dict(status_code=500), httpx.ReadError("reset")):
            for result, sent, _ in await self.both([failure] * 3, lambda api: api.agents.create(body={})):
                self.assertIn(repr(sent[0].headers["Idempotency-Key"]), result.__notes__[0])
            for result, _, _ in await self.both([failure], lambda api: api.agents.update("agent_1", body={})):
                self.assertIn("Check before you send it again", result.__notes__[0])
            for result, _, _ in await self.both([failure] * 3, lambda api: api.agents.list()):
                self.assertFalse(hasattr(result, "__notes__"))
            create = lambda api: api.agents.create(body={})
            for result, sent, _ in await self.both([failure, httpx.ConnectError("refused")], create, max_retries=1):
                self.assertIn(repr(sent[0].headers["Idempotency-Key"]), result.__notes__[0])
        for result, _, _ in await self.both([httpx.ConnectError("refused")] * 3, lambda api: api.agents.create(body={})):
            self.assertFalse(hasattr(result, "__notes__"))

    async def test_gives_the_servers_text_apart_from_the_errors_own(self):
        said = "Memory path /users conflicts with /users/ada.md"
        body = {"type": "error", "error": {"type": "conflict_error", "message": said}, "request_id": "req_1"}
        answer = dict(status_code=409, headers={"request-id": "req_1"}, json=body)
        for result, _, _ in await self.both([answer], lambda api: api.agents.list()):
            self.assertEqual(result.message, said)
            self.assertNotIn(said, str(result))
            shown = "".join(traceback.format_exception(result))
            self.assertIn("message attribute has the server's explanation", shown)
            self.assertNotIn(said, shown)
            self.assertEqual(pickle.loads(pickle.dumps(result)).message, said)
        for other in ({"text": "<html>"}, {"json": []}, {"json": {"error": "expired"}}, {"json": {"error": {"message": 1}}}):
            for result, _, _ in await self.both([dict(status_code=409, **other)], lambda api: api.agents.list()):
                self.assertIsNone(result.message)

    async def test_names_the_server_it_cannot_reach(self):
        stream = lambda api: api.sessions.events.stream("ses_1", params={"after": 3})
        for call in (lambda api: api.agents.list(params={"limit": 1}), stream):
            for failure in (httpx.ConnectError("refused"), httpx.ConnectTimeout("")):
                for result, _, _ in await self.both([failure] * 6, call):
                    self.assertIsInstance(result, type(failure))
                    self.assertTrue(str(result).startswith(str(failure)))
                    self.assertTrue(
                        str(result).endswith("Cannot reach https://example.test. Check base_url or CHECKFU_BASE_URL.")
                    )
        for result, _, _ in await self.both([httpx.ReadTimeout("slow")] * 3, lambda api: api.agents.list()):
            self.assertEqual(str(result), "slow")

    async def test_a_stream_that_is_refused_raises_and_goes_on_after_the_last_event(self):
        refused = dict(status_code=503, headers={"x-should-retry": "false"})
        event = dict(status_code=200, headers={"Content-Type": "text/event-stream"}, text='data: {"seq": 4}\n\n')
        seen = []

        def stream(api, after):
            return api.sessions.events.stream("ses_1", params={"after": after})

        for result, sent, _ in await self.both([refused], lambda api: stream(api, 3)):
            self.assertEqual((result.status, len(sent)), (503, 1))
        for _, sent, _ in await self.both([event, dict(status_code=204)], lambda api: stream(api, 3)):
            seen.append([request.url.params["after"] for request in sent])
        self.assertEqual(seen, [["3", "4"]] * 2)

    async def test_does_not_repeat_what_will_not_change(self):
        for status, headers in ((400, {}), (404, {}), (409, {}), (503, {"x-should-retry": "false"})):
            answers = [dict(status_code=status, headers=headers)]
            for result, sent, _ in await self.both(answers, lambda api: api.agents.list()):
                self.assertEqual((result.status, len(sent)), (status, 1))

    async def test_walks_every_page(self):
        answers = [
            dict(status_code=200, json={"data": [{"id": "e1"}, {"id": "e2"}], "next_page": "p2"}),
            dict(status_code=200, json={"data": [], "next_page": "p3"}),
            dict(status_code=200, json={"data": [{"id": "e3"}], "next_page": None}),
        ]
        walk = lambda api: api.pages(api.sessions.events.list, "sess_1", params={"limit": 2})
        for result, sent, _ in await self.both(answers, walk):
            self.assertEqual([item["id"] for item in result], ["e1", "e2", "e3"])
            self.assertEqual([request.url.params.get("page") for request in sent], [None, "p2", "p3"])
            self.assertEqual({request.url.params["limit"] for request in sent}, {"2"})

    async def test_says_when_an_answer_has_no_pages(self):
        answer = dict(status_code=200, json={"members": []})
        for result, _, _ in await self.both([answer], lambda api: api.pages(api.workspaces.members.list, "ws_1")):
            self.assertIsInstance(result, TypeError)
            self.assertEqual(str(result), "The answer has no pages. Call the method itself: it answers members")

    async def test_says_that_pages_takes_the_method(self):
        for result, sent, _ in await self.both([], lambda api: api.pages({"data": [], "next_page": None})):
            self.assertIsInstance(result, TypeError)
            self.assertIn("Pass the list method itself, such as client.agents.list", str(result))
            self.assertEqual(sent, [])

    async def test_names_the_groups_there_are(self):
        for result, _, _ in await self.both([], lambda api: api.memoryStores.list()):
            self.assertIsInstance(result, AttributeError)
            self.assertIn("Checkfu has no memoryStores. It has: ", str(result))
            self.assertIn("memory_stores", str(result))
            self.assertNotIn("_http", str(result))

    async def test_names_the_methods_there_are(self):
        for result, sent, _ in await self.both([], lambda api: api.agents.get("agent_1")):
            self.assertIsInstance(result, AttributeError)
            self.assertIn("agents has no get. It has: ", str(result))
            self.assertIn("retrieve", str(result))
            self.assertEqual(sent, [])

    async def test_refuses_a_query_parameter_the_operation_does_not_take(self):
        newer = " For a parameter this SDK version does not know, install a newer version."
        for call, told in (
            (
                lambda api: api.sessions.events.list("ses_1", params={"after": 3, "turn": 2, "limit": 1}),
                "sessions.events.list takes no query parameter after, turn. It takes page, limit, types, ",
            ),
            (
                lambda api: api.sessions.events.stream("ses_1", params={"limit": 3}),
                "sessions.events.stream takes no query parameter limit. It takes event_deltas[], include, after.",
            ),
            (
                lambda api: api.webhooks.pause("wh_1", params={"force": True}),
                "webhooks.pause takes no query parameter force. It takes none.",
            ),
            (
                lambda api: api.artifacts.versions.download("art_1", 2, params={"path": "a"}),
                "artifacts.versions.download takes no query parameter path. It takes file.",
            ),
            (
                lambda api: api.pages(api.agents.list, params={"nme": "a"}),
                "agents.list takes no query parameter nme. It takes ",
            ),
        ):
            for result, sent, _ in await self.both([], call):
                self.assertIsInstance(result, TypeError)
                self.assertTrue(str(result).startswith(told), result)
                self.assertTrue(str(result).endswith(newer), result)
                self.assertEqual(sent, [])
        gone = dict(status_code=200, json={})
        for _, sent, _ in await self.both([gone], lambda api: api.agents.list(params={"nme": None})):
            self.assertEqual(sent[0].url.query, b"")

    async def test_pages_keep_all_values_of_a_repeated_filter(self):
        answers = [
            dict(status_code=200, json={"data": [], "next_page": "p2"}),
            dict(status_code=200, json={"data": [], "next_page": None}),
        ]
        types = ["agent.message", "agent.tool_result"]
        params = httpx.QueryParams(types=types)
        walk = lambda api: api.pages(api.sessions.events.list, "sess_1", params=params)
        for result, sent, _ in await self.both(answers, walk):
            self.assertEqual(result, [])
            self.assertEqual([r.url.params.get_list("types") for r in sent], [types, types])

    async def test_pages_keep_the_original_filters_and_starting_cursor_after_a_yield(self):
        answers = [
            dict(status_code=200, json={"data": [{"id": "e1"}], "next_page": "p2"}),
            dict(status_code=200, json={"data": [], "next_page": "p1"}),
            dict(status_code=200, json={"data": [], "next_page": None}),
        ]

        async def walk(api):
            params = {"types": ["agent.message"], "page": "p1"}
            items = api.pages(api.sessions.events.list, "sess_1", params=params)
            first = await anext(items) if isinstance(api, AsyncCheckfu) else next(items)
            self.assertEqual(first["id"], "e1")
            params["types"].append("agent.tool_result")
            params["page"] = "other"
            return [item async for item in items] if isinstance(api, AsyncCheckfu) else list(items)

        for result, sent, _ in await self.both(answers, walk):
            self.assertIsInstance(result, httpx.RemoteProtocolError)
            self.assertEqual([r.url.params["page"] for r in sent], ["p1", "p2"])
            self.assertEqual([r.url.params.get_list("types") for r in sent], [["agent.message"]] * 2)

    async def test_pages_stops_before_requesting_the_same_cursor_twice(self):
        for first, cursors in (("p1", ["p1"]), (1, ["1"]), (None, ["p1", "p2", "p1"])):
            answers = [dict(status_code=200, json={"data": [], "next_page": cursor}) for cursor in cursors]
            answers.append(dict(status_code=200, json={"data": [], "next_page": None}))
            walk = lambda api: api.pages(api.agents.list, params={"page": first})
            for result, sent, _ in await self.both(answers, walk):
                self.assertIsInstance(result, httpx.RemoteProtocolError)
                requested = [req.url.params.get("page") for req in sent]
                self.assertEqual(requested, [None if first is None else str(first), *cursors[:-1]])

    async def test_pages_refuses_a_non_string_cursor_before_sending_it(self):
        for cursor in (1, ["p1"]):
            answer = dict(status_code=200, json={"data": [], "next_page": cursor})
            for result, sent, _ in await self.both([answer], lambda api: api.pages(api.agents.list)):
                self.assertIsInstance(result, httpx.RemoteProtocolError)
                self.assertEqual(len(sent), 1)

    async def test_pages_through_every_list(self):
        table = json.loads(Path(checkfu.__file__).with_name("routes.json").read_text("utf-8"))
        lists = {name: route for name, route in table.items() if "page" in route[5]}
        self.assertGreater(len(lists), 30)
        answers = [
            dict(status_code=200, json={"data": [1], "next_page": "p2"}),
            dict(status_code=200, json={"data": [2], "next_page": None}),
        ]
        for name, (_, path, *_, takes) in lists.items():
            ids = ["id"] * path.count("{")
            every = {parameter: "1" for parameter in takes if parameter != "page"}
            walk = lambda api: api.pages(attrgetter(name)(api), *ids, params=every)
            for result, sent, _ in await self.both(answers, walk):
                self.assertEqual(result, [1, 2], name)
                self.assertEqual([dict(request.url.params) for request in sent], [every, {**every, "page": "p2"}])

    async def test_leaves_out_a_none_parameter(self):
        page = dict(status_code=200, json={"data": [], "next_page": None})
        listed = lambda api: api.agents.list(params={"limit": 1, "page": None, "include_archived": False})
        for _, sent, _ in await self.both([page], listed):
            self.assertEqual(dict(sent[0].url.params), {"limit": "1", "include_archived": "false"})
        stream = lambda api: api.sessions.events.stream("ses_1", params={"after": None})
        for _, sent, _ in await self.both([dict(status_code=204)], stream):
            self.assertEqual(sent[0].url.query, b"")

    async def test_refuses_what_is_not_bytes_before_it_creates_an_upload(self):
        pipe = io.BytesIO(b"file")
        pipe.seekable = lambda: False
        for wrong, why in (
            ("text", "content as bytes or a file opened with \"rb\", not str"),
            (io.StringIO("file"), "content as bytes or a file opened with \"rb\", not StringIO"),
            (pipe, "cannot seek"),
        ):
            for result, sent, _ in await self.both([], lambda api: api.files.upload(wrong, filename="a.txt")):
                self.assertIsInstance(result, TypeError)
                self.assertIn(why, str(result))
                self.assertEqual(sent, [])

    async def test_refuses_a_file_rewritten_between_parts(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "example.bin"
            for client in (Checkfu, AsyncCheckfu):
                path.write_bytes(b"..AAAAAAAA")
                os.utime(path, (1_700_000_000, 1_700_000_000))
                sent = []

                def respond(request):
                    sent.append(request.url.path)
                    if request.url.path.endswith("/parts/1"):
                        path.write_bytes(b"..BBBBBBBB")
                    return httpx.Response(200, json={"id": "file_1", "part_size": 4})

                transport = partial(client._transport, transport=httpx.MockTransport(respond))
                with patch.object(client, "_transport", staticmethod(transport)), path.open("rb", buffering=0) as file:
                    file.seek(2)
                    api = client(base_url="https://example.test", api_key="test")
                    if isinstance(api, AsyncCheckfu):
                        self.addAsyncCleanup(api.aclose)
                    else:
                        self.addCleanup(api.close)
                    with self.assertRaisesRegex(ValueError, "changed"):
                        result = api.files.upload(file, filename="example.bin")
                        if inspect.isawaitable(result):
                            await result
                    self.assertEqual(file.tell(), 2)
                    self.assertEqual(len(sent), 2)
                    self.assertTrue(sent[-1].endswith("/parts/1"))

    async def test_uploads_an_open_file_a_part_at_a_time(self):
        class Reads(io.BytesIO):
            asked: list[int]

            def read(self, size=-1):
                self.asked.append(size)
                return super().read(min(size, 2) if size > 0 else size)

        def opened():
            file = Reads(b"..abcdefgh")
            file.asked = []
            file.seek(2)
            files.append(file)
            return file

        files = []
        begun = dict(status_code=201, json={"id": "file_1", "part_size": 3})
        sent_part, failed = dict(status_code=200, json={}), dict(status_code=503)
        upload = lambda api: api.files.upload(opened(), filename="a.txt")
        answers = [begun, sent_part, failed, sent_part, sent_part, dict(status_code=201, json={"id": "file_1"})]
        for result, sent, _ in await self.both(answers, upload):
            self.assertEqual(result, {"id": "file_1"})
            self.assertEqual(json.loads(sent[0].content)["size"], 8)
            self.assertEqual([request.content for request in sent[1:-1]], [b"abc", b"def", b"def", b"gh"])
            self.assertEqual(json.loads(sent[-1].content), {"sha256": hashlib.sha256(b"abcdefgh").hexdigest()})
        for file in files:
            self.assertTrue(all(0 < size <= 3 for size in file.asked), file.asked)
        files.clear()
        for result, _, _ in await self.both([begun, sent_part, *[failed] * 3], upload):
            self.assertEqual(result.status, 503)
        # A second try has to send the whole file, not what the first one left.
        self.assertEqual([file.tell() for file in files], [2, 2])

    async def test_a_lost_completion_says_how_to_recover_the_same_file(self):
        begun = dict(status_code=201, json={"id": "file_1", "part_size": 4})
        upload = lambda api: api.files.upload(b"ABC", filename="a.txt")
        digest = hashlib.sha256(b"ABC").hexdigest()
        for lost in (httpx.ReadError("receipt lost"), dict(status_code=201, content=b"{")):
            for result, sent, _ in await self.both([begun, dict(status_code=200), lost], upload, max_retries=0):
                self.assertIsInstance(result, httpx.ReadError)
                self.assertEqual(sent[-1].url.path, "/v1/files/file_1/complete")
                self.assertIn(f"files.complete_upload('file_1', body={{'sha256': '{digest}'}})", result.__notes__[0])

    async def test_starts_an_upload_again_when_the_first_answer_is_lost(self):
        begun = dict(status_code=201, json={"id": "file_1", "part_size": 3})
        done = [begun, dict(status_code=200, json={}), dict(status_code=201, json={"id": "file_1"})]
        for lost in (dict(status_code=503), httpx.ReadError("cut")):
            for result, sent, _ in await self.both([lost, *done], lambda api: api.files.upload(b"abc", filename="a")):
                self.assertEqual(result, {"id": "file_1"})
                self.assertEqual([r.url.path.rpartition("/")[2] for r in sent], ["uploads", "uploads", "1", "complete"])

    async def test_uploads_an_empty_file_in_one_request(self):
        answers = [dict(status_code=503), dict(status_code=201, json={"id": "file_1"})]
        for source in (lambda: b"", io.BytesIO):
            upload = lambda api: api.files.upload(source(), filename="a.csv", content_type="text/csv")
            for result, sent, _ in await self.both(answers, upload):
                self.assertEqual(result, {"id": "file_1"})
                self.assertEqual({(r.method, r.url.path, r.content) for r in sent}, {("POST", "/v1/files", b"")})
                self.assertEqual(dict(sent[0].url.params), {"filename": "a.csv", "content_type": "text/csv"})
                self.assertEqual(len({request.headers["idempotency-key"] for request in sent}), 1)

    async def test_names_no_key_when_an_empty_upload_may_have_been_stored(self):
        for result, _, _ in await self.both([dict(status_code=503)] * 3, lambda api: api.files.upload(b"", filename="a")):
            self.assertEqual(
                result.__notes__[-1], "The server may have made this change. Check before you send it again."
            )

    async def test_says_nothing_of_a_change_when_listing_files_fails(self):
        for lost in (dict(status_code=503), httpx.ReadError("cut")):
            for result, _, _ in await self.both([lost] * 3, lambda api: api.files.list()):
                self.assertNotIn("made this change", " ".join(getattr(result, "__notes__", [])))

    async def test_says_when_an_open_file_was_already_read(self):
        def read():
            file = io.BytesIO(b"abc")
            file.read()
            return file

        for result, sent, _ in await self.both([], lambda api: api.files.upload(read(), filename="a")):
            self.assertIsInstance(result, ValueError)
            self.assertIn("nothing left to read", str(result))
            self.assertIn("seek(0)", str(result))
            self.assertEqual(sent, [])

    async def test_uploads_any_buffer(self):
        answers = [
            dict(status_code=201, json={"id": "file_1", "part_size": 3}),
            *[dict(status_code=200, json={})] * 2,
            dict(status_code=201, json={"id": "file_1"}),
        ]
        for buffer in (bytearray(b"abcd"), memoryview(b"abcd")):
            for result, sent, _ in await self.both(answers, lambda api: api.files.upload(buffer, filename="a.txt")):
                self.assertEqual(result, {"id": "file_1"})
                self.assertEqual([request.content for request in sent[1:-1]], [b"abc", b"d"])

    async def test_does_not_wait_for_the_body_of_an_error(self):
        released = threading.Event()

        class Server(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                self.do_GET()

            do_PUT = do_POST

            def do_GET(self):
                self.send_response(404)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", "50")
                self.end_headers()
                self.wfile.flush()
                if "cut" not in self.path:
                    released.wait(20)

            def log_message(self, *_):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(released.set)
        config = dict(base_url=f"http://127.0.0.1:{server.server_port}", api_key="test")

        async def first(events):
            return await anext(events)

        async def notes(call):
            with self.assertRaises(NotFoundError) as caught:
                result = await asyncio.to_thread(call)
                if inspect.isawaitable(result):
                    await result
            return " ".join(getattr(caught.exception, "__notes__", []))

        with patch("checkfu._ERROR_BODY_SECONDS", 0.2):
            # Only the body says that the first events of a refused batch were taken.
            for client in (Checkfu, AsyncCheckfu):
                api = client(**config)
                send = partial(api.sessions.events.send, "cut", body={"events": []})
                self.assertRegex(await notes(send), "may have made this change.*pass idempotency_key='[^']+'")
                self.assertIn("idempotency_key='mine'", await notes(partial(send, idempotency_key="mine")))
                self.assertEqual(await notes(partial(api.automations.save_draft, "cut", body={})), "")
                closed = api.aclose() if client is AsyncCheckfu else api.close()
                if closed is not None:
                    await closed
            for agent in ("stalled", "cut"):
                with self.subTest(agent):
                    with Checkfu(**config) as api:
                        with self.assertRaises(NotFoundError):
                            await asyncio.wait_for(asyncio.to_thread(api.agents.retrieve, agent), 5)
                        with self.assertRaises(NotFoundError):
                            await asyncio.wait_for(asyncio.to_thread(next, api.sessions.events.stream(agent)), 5)
                    async with AsyncCheckfu(**config) as api:
                        with self.assertRaises(NotFoundError):
                            await asyncio.wait_for(api.agents.retrieve(agent), 5)
                        with self.assertRaises(NotFoundError):
                            await asyncio.wait_for(first(api.sessions.events.stream(agent)), 5)

    async def test_opens_a_silent_stream_again_after_the_last_event(self):
        released = threading.Event()
        asked = []

        def frame(seq, kind="agent.message"):
            return f"id: {seq}\ndata: {json.dumps({'seq': seq, 'type': kind})}\n\n".encode()

        class Server(BaseHTTPRequestHandler):
            def do_GET(self):
                asked.append(httpx.URL(self.path).params.get("after"))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                if asked[-1] is not None:
                    self.wfile.write(frame(3) + frame(4, "session.archived"))
                    return
                self.wfile.write(frame(1))
                # Longer than the limit without an event, but never silent.
                for _ in range(8):
                    self.wfile.write(b": keepalive\n\n")
                    released.wait(0.2)
                self.wfile.write(frame(2) + frame(3)[:12])
                released.wait(20)

            def log_message(self, *_):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(released.set)

        async def follow(client, config):
            api = client(base_url=f"http://127.0.0.1:{server.server_port}", api_key="test", **config)
            events = api.sessions.events.stream("ses_1")
            if client is AsyncCheckfu:
                async with api:
                    return [event["seq"] async for event in events]
            with api:
                return await asyncio.to_thread(lambda: [event["seq"] for event in events])

        for silence, config in ((0.8, {}), (60, {"timeout": 0.8})):
            for client in (Checkfu, AsyncCheckfu):
                with self.subTest(client=client.__name__, **config), patch("checkfu._STREAM_SILENCE_SECONDS", silence):
                    asked.clear()
                    released.clear()
                    # Ends the silence in the server, so a client that never notices it fails here.
                    late = threading.Timer(6, released.set)
                    late.start()
                    try:
                        self.assertEqual(await follow(client, config), [1, 2, 3, 4])
                        self.assertFalse(released.is_set(), "the client waited for the server to close")
                    finally:
                        late.cancel()
                    self.assertEqual(asked, [None, "2"])

    async def test_opens_a_stream_again_when_no_answer_comes(self):
        released = threading.Event()
        asked = []

        class Server(BaseHTTPRequestHandler):
            def do_GET(self):
                asked.append(httpx.URL(self.path).params.get("after"))
                if len(asked) == 2:
                    released.wait(20)
                    return
                kind = "agent.message" if len(asked) == 1 else "session.archived"
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(f"data: {json.dumps({'seq': len(asked), 'type': kind})}\n\n".encode())

            def log_message(self, *_):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(released.set)

        async def follow(client, config):
            api = client(base_url=f"http://127.0.0.1:{server.server_port}", api_key="test", **config)
            events = api.sessions.events.stream("ses_1")
            if client is AsyncCheckfu:
                async with api:
                    return [event["seq"] async for event in events]
            with api:
                return await asyncio.to_thread(lambda: [event["seq"] for event in events])

        for limit, config in ((0.8, {}), (0.8, {"timeout": None}), (60, {"timeout": 0.8})):
            for client in (Checkfu, AsyncCheckfu):
                with self.subTest(client=client.__name__, **config), patch("checkfu._STREAM_SILENCE_SECONDS", limit):
                    asked.clear()
                    released.clear()
                    # Ends the wait in the server, so a client that never gives up on it fails here.
                    late = threading.Timer(6, released.set)
                    late.start()
                    try:
                        self.assertEqual(await follow(client, config), [1, 3])
                        self.assertFalse(released.is_set(), "the client waited for the server to close")
                    finally:
                        late.cancel()
                    self.assertEqual(asked, [None, "1", "1"])

    async def test_names_the_failure_of_an_upload_whose_file_was_closed(self):
        class Closing(io.BytesIO):
            def read(self, size=-1):
                self.close()
                raise RuntimeError("the disk went away")

        begun = dict(status_code=201, json={"id": "file_1", "part_size": 3})
        for result, _, _ in await self.both([begun], lambda api: api.files.upload(Closing(b"abc"), filename="a")):
            self.assertIsInstance(result, RuntimeError)
            self.assertFalse(hasattr(result, "__notes__"))

        class Stuck(io.BytesIO):
            def read(self, size=-1):
                self.seek = self.fail
                raise RuntimeError("the disk went away")

            def fail(self, *_):
                raise OSError("cannot seek")

        for result, _, _ in await self.both([begun], lambda api: api.files.upload(Stuck(b"abc"), filename="a")):
            self.assertIsInstance(result, RuntimeError)
            self.assertIn("cannot seek", " ".join(getattr(result, "__notes__", [])))

    async def test_sends_while_many_streams_are_open(self):
        async def answer(reader, writer):
            opened.append(writer)
            while line := await reader.readline():
                if line.startswith(b"GET /v1/sessions/"):
                    event = b'data: {"seq": 1, "type": "agent.message"}\n\n'
                    writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n" + event)
                elif line.startswith(b"GET /v1/agents"):
                    writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: 12\r\n\r\n" + b'{"data": []}')

        opened = []
        server = await asyncio.start_server(answer, "127.0.0.1", 0)
        url = "http://127.0.0.1:{}".format(server.sockets[0].getsockname()[1])
        async with AsyncCheckfu(base_url=url, api_key="test", timeout=5) as api:
            streams = [api.sessions.events.stream(f"ses_{number}") for number in range(101)]
            await asyncio.gather(*(anext(stream) for stream in streams))
            self.assertEqual(await api.agents.list(), {"data": []})
            await asyncio.gather(*(stream.aclose() for stream in streams))
        for writer in opened:
            writer.close()
        server.close()

    async def test_holds_no_part_of_a_file_that_has_arrived(self):
        part = 1 << 20

        class Server(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                left = int(self.headers["Content-Length"])
                while left:
                    left -= len(self.rfile.read(min(left, 1 << 16)))
                answer = json.dumps({"id": "file_1", "part_size": part}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(answer)))
                self.end_headers()
                self.wfile.write(answer)

            do_PUT = do_POST

            def log_message(self, *_):
                pass

        # A mocked transport would not do: the connection itself keeps what it sent.
        server = ThreadingHTTPServer(("127.0.0.1", 0), Server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with tempfile.TemporaryFile() as file:
            file.write(bytes(20 * part))
            for client in (Checkfu, AsyncCheckfu):
                file.seek(0)
                api = client(base_url=f"http://127.0.0.1:{server.server_port}", api_key="test")
                gc.collect()
                gc.disable()
                tracemalloc.start()
                try:
                    result = api.files.upload(file, filename="a.bin")
                    if inspect.isawaitable(result):
                        await result
                    self.assertLess(tracemalloc.get_traced_memory()[1], 10 * part)
                finally:
                    tracemalloc.stop()
                    gc.enable()
                    closed = api.aclose() if client is AsyncCheckfu else api.close()
                    if closed is not None:
                        await closed

    async def test_downloads_what_an_agent_made(self):
        found = dict(status_code=200, headers={"Content-Type": "application/json"}, content=b"{}\n")
        for call, url in (
            (
                lambda api: api.artifacts.versions.download("art_1", 2, params={"file": "docs/a b.json"}),
                "/v1/artifacts/art_1/versions/2/content?file=docs%2Fa%20b.json",
            ),
            (
                lambda api: api.sessions.workspace.download("ses_1", params={"path": "/workspace/a.json"}),
                "/v1/sessions/ses_1/workspace/files/raw?path=%2Fworkspace%2Fa.json",
            ),
        ):
            for result, sent, _ in await self.both([dict(status_code=503), found], call):
                self.assertEqual((result, len(sent)), (b"{}\n", 2))
                self.assertEqual(sent[1].url.raw_path.decode().replace("+", "%20"), url)

    async def test_uploads_in_parts_and_downloads(self):
        content = b"abcdefgh"
        answers = [
            dict(status_code=201, json={"id": "file_1", "part_size": 3}),
            dict(status_code=503),
            *[dict(status_code=200, json={})] * 3,
            dict(status_code=201, json={"id": "file_1", "size": 8}),
        ]
        upload = lambda api: api.files.upload(content, filename="a.txt")
        for result, sent, _ in await self.both(answers, upload):
            self.assertEqual(result["id"], "file_1")
            self.assertEqual(json.loads(sent[0].content), {"filename": "a.txt", "size": 8})
            self.assertEqual(
                [(r.method, r.url.path, r.content) for r in sent[1:-1]],
                [
                    ("PUT", "/v1/files/file_1/parts/1", b"abc"),
                    ("PUT", "/v1/files/file_1/parts/1", b"abc"),
                    ("PUT", "/v1/files/file_1/parts/2", b"def"),
                    ("PUT", "/v1/files/file_1/parts/3", b"gh"),
                ],
            )
            self.assertEqual(json.loads(sent[-1].content), {"sha256": hashlib.sha256(content).hexdigest()})
        for result, _, _ in await self.both([dict(status_code=200, content=content)], lambda api: api.files.download("file_1")):
            self.assertEqual(result, content)

    async def test_repeats_only_the_writes_the_api_calls_safe(self):
        failed = dict(status_code=500)
        done = dict(status_code=200, json={})
        for once in (
            lambda api: api.automations.reset_state("auto_1"),
            lambda api: api.automations.save_draft("auto_1", body={}),
            lambda api: api.memory_stores.memories.delete("store_1", "mem_1"),
        ):
            for result, sent, _ in await self.both([failed, done], once):
                self.assertEqual((result.status, len(sent)), (500, 1))
        for safe in (lambda api: api.webhooks.pause("wh_1"), lambda api: api.files.delete("file_1")):
            for result, sent, _ in await self.both([failed, done], safe):
                self.assertEqual((result, len(sent)), ({}, 2))


def events(*items):
    body = "".join(f"data: {json.dumps(item)}\n\n" for item in items).encode()
    return dict(status_code=200, headers={"Content-Type": "text/event-stream"}, content=body)


def numbered(*seqs):
    return events(*({"seq": seq, "type": "agent.message"} for seq in seqs))


def custom_call(call, name="add", **extra):
    return {"type": "agent.custom_tool_use", "tool_use_id": call, "name": name, "input": {"a": 1, "b": 2}, **extra}


def running(turn):
    return {"type": "session.status_running", "turn": turn}


def idle(turn, reason="end_turn", *calls):
    stop = {"type": reason, **({"event_ids": calls} if calls else {})}
    return {"type": "session.status_idle", "turn": turn, "stop_reason": stop}


def says(text):
    return {"type": "agent.message", "content": [{"type": "text", "text": text}]}


class LocalTools(BothClients):
    """The session has one event, and the prompt gets turn 2."""

    async def follow(self, history, tools, answers=0, answer=dict(status_code=200, json={"data": []})):
        stream = events(*({"seq": seq, **event} for seq, event in enumerate(history, 6)))
        sent = dict(status_code=200, json={"data": [{"type": "user.message", "id": "msg_2", "turn": 2}]})
        responses = [dict(status_code=200, json={"data": [{"seq": 5}]}), sent, stream]
        responses += [answer] * answers
        runs = await self.both(responses, lambda api: api.run_with_local_tools("ses_1", "Add.", tools))
        results = []
        for result, requests, _ in runs:
            self.assertEqual(len(requests), len(responses))
            prompt, stream = requests[1:3]
            self.assertEqual(json.loads(prompt.content)["events"][0]["content"][0]["text"], "Add.")
            self.assertEqual(stream.url.params["after"], "5")
            results.append((result, [json.loads(r.content)["events"][0] for r in requests[3:]]))
        return results

    async def test_ends_the_shared_cases_as_the_typescript_sdk_does(self):
        def fail(_):
            raise ValueError("No such order")

        tools = {"add": lambda value: value["a"] + value["b"], "fail": fail}
        for case in json.loads(LOCAL_TOOLS_CASES.read_text()):
            expected = case.get("result")
            calls = expected["tool_runs"] if expected else []
            for result, sent in await self.follow(case["events"], tools, len(calls)):
                with self.subTest(case["name"]):
                    if expected is None:
                        self.assertIsInstance(result, RuntimeError)
                        self.assertIn(case["error"], str(result))
                        continue
                    runs = [dict(call_id=run.call_id, is_error=run.is_error, output=run.output) for run in result.tool_runs]
                    self.assertIs(result.interrupted, case["result"].get("interrupted", False))
                    self.assertEqual(
                        dict(text=result.text, stop_reason=result.stop_reason, pending_ids=[*result.pending_ids], tool_runs=runs),
                        {key: value for key, value in expected.items() if key != "interrupted"},
                    )
                    self.assertEqual(sent, [{
                        "type": "user.custom_tool_result", "custom_tool_use_id": run["call_id"],
                        "is_error": run["is_error"], "content": [{"type": "text", "text": run["output"]}],
                    } for run in calls])

    async def test_keeps_the_output_cap_with_the_last_answer(self):
        for capped in (True, False):
            history = [running(2), {**says("Partial"), "truncated": True}]
            if not capped:
                history.append(says("Complete"))
            for result, _ in await self.follow([*history, idle(2)], {}):
                self.assertEqual(result.text, "Partial" if capped else "Complete")
                self.assertIs(result.truncated, capped)

    async def test_sends_an_error_and_cuts_a_long_result(self):
        def fail(_):
            raise ValueError("No such order")

        history = [
            running(2), custom_call("bad", "fail"), custom_call("long", "talk"),
            idle(2, "requires_action", "bad", "long"),
            idle(2, "requires_action", "long"), running(2), idle(2),
        ]
        long = "\N{GRINNING FACE}" * 9000
        for result, sent in await self.follow(history, {"fail": fail, "talk": lambda _: long}, 2):
            self.assertEqual([run.is_error for run in result.tool_runs], [True, False])
            self.assertEqual((sent[0]["is_error"], sent[0]["content"][0]["text"]), (True, "No such order"))
            cut = sent[1]["content"][0]["text"]
            self.assertLessEqual(len(cut.encode("utf-16-le")) // 2, 16_384)
            self.assertTrue(cut.endswith("[Cut: the tool returned 9000 characters]"))
            self.assertEqual(result.tool_runs[1].output, long)

    async def test_interrupt_during_a_function_cancels_the_rest_of_the_pause(self):
        history = [
            running(2), custom_call("mine"), custom_call("next"),
            idle(2, "requires_action", "mine", "next", "approval"),
            {**idle(2), "interrupted": True, "cancelled_event_ids": ["mine", "next", "approval"]},
        ]
        calls = []
        for result, sent in await self.follow(history, {"add": calls.append}, 1, dict(status_code=409, json={})):
            self.assertEqual([event["custom_tool_use_id"] for event in sent], ["mine"])
            self.assertEqual((result.stop_reason, result.pending_ids, result.interrupted), ("end_turn", (), True))
        self.assertEqual(len(calls), 2)

    async def test_leaves_what_a_person_must_answer(self):
        history = [
            running(2), custom_call("mine"), custom_call("form", mcp_server_name="docs"), custom_call("lost", "none"),
            idle(2, "requires_action", "mine", "approval", "form", "lost"),
            idle(2, "requires_action", "approval", "form", "lost"),
        ]
        for result, sent in await self.follow(history, {"add": lambda _: "ok"}, 1):
            self.assertEqual([event["custom_tool_use_id"] for event in sent], ["mine"])
            self.assertEqual((result.stop_reason, result.pending_ids), ("requires_action", ("approval", "form", "lost")))

    async def test_surfaces_a_coded_tool_result_conflict_without_following_later_events(self):
        history = [
            running(2), custom_call("mine"), idle(2, "requires_action", "mine"),
            {"type": "session.archived"},
        ]
        for code in ("resource_archived", "workspace_paused", "idempotency_key_reused"):
            calls = []
            body = {"type": "error", "request_id": "req_1",
                    "error": {"type": "conflict_error", "message": "Write refused.", "code": code}}
            refusal = dict(status_code=409, headers={"request-id": "req_1"}, json=body)
            for result, sent in await self.follow(history, {"add": calls.append}, 1, refusal):
                self.assertIsInstance(result, checkfu.ConflictError)
                self.assertEqual((result.code, result.request_id), (code, "req_1"))
                self.assertEqual([answer["custom_tool_use_id"] for answer in sent], ["mine"])
            self.assertEqual(len(calls), 2)

    async def test_goes_on_when_another_client_answered_first(self):
        history = [
            running(2), custom_call("mine"), idle(2, "requires_action", "mine"),
            {"type": "session.added_later"}, running(2), says("Theirs."), idle(2),
        ]
        body = {"type": "error", "request_id": "req_1",
                "error": {"type": "conflict_error", "message": "Call does not wait for an answer."}}
        for reply in (dict(status_code=409, json={}), dict(status_code=409, headers={"request-id": "req_1"}, json=body)):
            for result, sent in await self.follow(history, {"add": lambda _: "ok"}, 1, reply):
                self.assertEqual((result.text, result.stop_reason, len(sent)), ("Theirs.", "end_turn", 1))

    async def test_sends_a_result_again_under_its_own_key(self):
        history = [running(2), custom_call("mine"), idle(2, "requires_action", "mine"), running(2), idle(2)]
        done = dict(status_code=200, json={"data": []})
        sent = dict(status_code=200, json={"data": [{"type": "user.message", "id": "msg_2", "turn": 2}]})
        stream = events(*({"seq": seq, **event} for seq, event in enumerate(history, 1)))
        follow = lambda api: api.run_with_local_tools("ses_1", "Add.", {"add": lambda _: "ok"})
        for result, requests, _ in await self.both([done, sent, stream, httpx.ReadError("reset"), done], follow):
            self.assertEqual((result.stop_reason, len(result.tool_runs)), ("end_turn", 1))
            prompt, first, second = (requests[at].headers["Idempotency-Key"] for at in (1, 3, 4))
            self.assertEqual(first, second)
            self.assertNotEqual(prompt, first)

    def test_refuses_an_async_function_on_the_sync_client(self):
        async def add(value):
            return value["a"] + value["b"]

        receipt = {"data": [{"type": "user.message", "id": "msg_2", "turn": 2}]}
        history = [running(2), custom_call("mine"), idle(2, "requires_action", "mine")]
        pending = []

        def wrapped(value):
            pending.append(add(value))
            return pending[-1]

        for tool, count in ((add, 0), (wrapped, 3)):
            sent = []
            answers = [
                dict(status_code=200, json={"data": []}), dict(status_code=200, json=receipt),
                events(*({"seq": seq, **event} for seq, event in enumerate(history, 1))),
            ]

            def respond(request):
                sent.append(request)
                return httpx.Response(**answers.pop(0))

            transport = partial(httpx.Client, transport=httpx.MockTransport(respond))
            with patch.object(Checkfu, "_transport", staticmethod(transport)):
                with Checkfu(base_url="https://example.test", api_key="test") as api:
                    with self.assertRaisesRegex(TypeError, "add is async: use AsyncCheckfu"):
                        api.run_with_local_tools("ses_1", "Add.", {"add": tool})
            self.assertEqual(len(sent), count)
        self.assertEqual(inspect.getcoroutinestate(pending[0]), inspect.CORO_CLOSED)

    async def test_waits_for_an_async_function(self):
        async def add(value):
            return {"sum": value["a"] + value["b"]}

        answers = [
            dict(status_code=200, json={"data": []}),
            dict(status_code=200, json={"data": [{"type": "user.message", "id": "msg_2", "turn": 1}]}),
            events(
                {"seq": 1, **running(1)}, {"seq": 2, **custom_call("mine")},
                {"seq": 3, **idle(1, "requires_action", "mine")}, {"seq": 4, **idle(1)},
            ),
            dict(status_code=200, json={"data": []}),
        ]
        transport = partial(httpx.AsyncClient, transport=httpx.MockTransport(lambda _: httpx.Response(**answers.pop(0))))
        with patch.object(AsyncCheckfu, "_transport", staticmethod(transport)):
            async with AsyncCheckfu(base_url="https://example.test", api_key="test") as api:
                result = await api.run_with_local_tools("ses_1", "Add.", {"add": add})
        self.assertEqual([run.output for run in result.tool_runs], ['{"sum": 3}'])


class Reconnects(BothClients):
    ended = dict(status_code=204)
    follow = staticmethod(lambda api: api.sessions.events.stream("ses_1", params={"include": "thinking"}))

    def seqs(self, result):
        return [event["seq"] for event in result]

    async def test_follows_past_a_closed_connection_without_repeats(self):
        answers = [numbered(1, 2), numbered(2, 3), httpx.ReadError("reset"), numbered(4), self.ended]
        for result, sent, waits in await self.both(answers, self.follow):
            self.assertEqual(self.seqs(result), [1, 2, 3, 4])
            self.assertEqual([r.url.params.get("after") for r in sent], [None, "2", "3", "3", "4"])
            self.assertEqual({r.url.params["include"] for r in sent}, {"thinking"})
            self.assertEqual((waits[:2], waits[3:]), ([0, 0], [0]))

    async def test_starts_after_the_given_event(self):
        for result, sent, _ in await self.both(
            [numbered(7, 8), self.ended], lambda api: api.sessions.events.stream("ses_1", params={"after": 7})
        ):
            self.assertEqual(self.seqs(result), [8])
            self.assertEqual([r.url.params["after"] for r in sent], ["7", "8"])

    async def test_stops_at_the_archived_event(self):
        for result, sent, _ in await self.both([events({"seq": 1, "type": "session.archived"})], self.follow):
            self.assertEqual((self.seqs(result), len(sent)), ([1], 1))

    async def test_passes_on_values_added_later(self):
        idle = {"seq": 1, "type": "session.status_idle", "stop_reason": {"type": "sleeping"}}
        for result, _, _ in await self.both([events(idle), self.ended], self.follow):
            self.assertEqual(result, [idle])

    async def test_a_break_in_the_middle_of_an_event_reads_it_again(self):
        torn = numbered(1, 2)
        torn["content"] = torn["content"][:-10]
        for result, _, _ in await self.both([torn, numbered(2), self.ended], self.follow):
            self.assertEqual(self.seqs(result), [1, 2])

    async def test_raises_what_reconnecting_cannot_fix(self):
        missing = dict(status_code=404, json={})
        for result, sent, _ in await self.both([numbered(1), missing], self.follow):
            self.assertEqual((result.status, len(sent)), (404, 2))
        for result, sent, _ in await self.both([dict(status_code=503)] * 6, self.follow):
            self.assertEqual((result.status, len(sent)), (503, 6))

    async def test_tries_for_about_a_minute_once_open_and_then_says_how_to_resume(self):
        advice = "To go on after the last event, call client.sessions.events.stream('ses_1', params={'after': 7})."
        for failure in (httpx.ReadError("gone"), dict(status_code=503), events()):
            for result, sent, waits in await self.both([numbered(7)] + [failure] * 12, self.follow):
                self.assertIsInstance(result, (APIError, httpx.TransportError))
                self.assertEqual(result.__notes__, [advice])
                self.assertEqual(len(sent), 13)
                self.assertTrue(45 < sum(waits) <= 63.5, waits)
        for result, sent, waits in await self.both([httpx.ReadError("gone")] * 6, self.follow):
            self.assertEqual((getattr(result, "__notes__", []), len(sent)), ([], 6))
            self.assertLess(sum(waits), 16)

    @patch("checkfu._HEALTHY_SECONDS", 0)
    async def test_no_progress_after_a_keepalive(self):
        def follow(api):
            return api.sessions.events.stream("ses_1", params={"after": 7}, max_reconnect_attempts=1)

        for frame in (b"id: 8\ndata: {", b"data: {\n", b'data: {"seq":7}\n\n'):
            stalled = dict(events(), content=b": keepalive\n\n" + frame)
            for result, sent, waits in await self.both([stalled, stalled, self.ended], follow):
                self.assertIsInstance(result, httpx.RemoteProtocolError)
                self.assertEqual([r.url.params["after"] for r in sent], ["7", "7"])
                self.assertEqual(len(waits), 1)

    @patch("checkfu._HEALTHY_SECONDS", 0)
    async def test_opening_keepalive_cannot_hide_repeated_read_timeouts(self):
        class Stalled(httpx.SyncByteStream, httpx.AsyncByteStream):
            def __iter__(self):
                yield b": keepalive\n\n"
                raise httpx.ReadTimeout("silent")

            async def __aiter__(self):
                for chunk in self:
                    yield chunk

        def follow(api):
            return api.sessions.events.stream("ses_1", params={"after": 7}, max_reconnect_attempts=1)

        def stalled():
            return dict(status_code=200, headers={"Content-Type": "text/event-stream"}, stream=Stalled())

        for result, sent, waits in await self.both([stalled(), stalled(), self.ended], follow):
            self.assertIsInstance(result, httpx.ReadTimeout)
            self.assertIn("params={'after': 7}", result.__notes__[0])
            self.assertEqual([r.url.params["after"] for r in sent], ["7", "7"])
            self.assertEqual(len(waits), 1)

        for result, sent, _ in await self.both([stalled(), numbered(8), stalled(), self.ended], follow):
            self.assertEqual(self.seqs(result), [8])
            self.assertEqual([r.url.params["after"] for r in sent], ["7", "7", "8", "8"])

    @patch("checkfu._HEALTHY_SECONDS", 0)
    async def test_healthy_keepalive_close_costs_no_reconnect_attempt(self):
        def once(api):
            return api.sessions.events.stream("ses_1", max_reconnect_attempts=0)

        healthy = dict(events(), content=b": keepalive\n\n")
        for result, sent, waits in await self.both([healthy, self.ended], once):
            self.assertEqual((result, len(sent), waits), ([], 2, [0]))

    async def test_fails_at_once_when_asked_to(self):
        def once(api):
            return api.sessions.events.stream("ses_1", max_reconnect_attempts=0)

        for result, sent, _ in await self.both([numbered(7), httpx.ReadError("gone")], once):
            self.assertIn("params={'after': 7}", result.__notes__[0])
            self.assertEqual(len(sent), 2)
        for result, sent, _ in await self.both([httpx.ConnectError("refused")], once):
            self.assertIsInstance(result, httpx.ConnectError)
            self.assertEqual(len(sent), 1)
        for result, _, _ in await self.both([numbered(1), numbered(2), self.ended], once):
            self.assertEqual(self.seqs(result), [1, 2])
