# `@checkfu/sdk`

```sh
npm install @checkfu/sdk
```

Requires Node.js 22.0.0 or later. The published package contains JavaScript and TypeScript declarations; it does not require Bun or a TypeScript runtime loader.

TypeScript SDK for the Checkfu API: a Promise / `AsyncIterable` client at `@checkfu/sdk` with no runtime dependencies, and an Effect-native client at `@checkfu/sdk/effect` (install `effect` to use it).

Use a model ID configured for your deployment in the examples below.

## Promise / `AsyncIterable` usage

```ts
import Checkfu from "@checkfu/sdk"

// Reads CHECKFU_API_KEY and CHECKFU_BASE_URL by default.
const client = new Checkfu()

const agent = await client.agents.create({ name: "Assistant", model: "your-model-id" })
// Without environment_id the session uses the workspace's default environment.
const session = await client.sessions.create({ agent: agent.id })

// The shortest way to an answer: send a prompt and wait up to 30 seconds for the run to end.
const run = await client.sessions.runs.create(session.id, { prompt: "Hello Checkfu!", wait: true })
console.log(run.status, run.text, run.cost)

// Or send the message as an event and follow the session live.
await client.sessions.events.send(session.id, {
	events: [{ type: "user.message", content: [{ type: "text", text: "What can you do?" }] }],
})

// Without `after` the stream starts at the session's first event. This one starts after the run above.
// To follow a later message, pass the `seq` of the newest event read before sending it.
// Live SSE streaming (supports AbortController via stream.controller.abort(), stream.tee(), and stream.toReadableStream())
const stream = await client.sessions.events.stream(session.id, { after: run.last_event_seq ?? 0 })
for await (const event of stream) {
	if (event.type === "agent.message") {
		console.log(event.content.map((b) => b.text).join(""))
	}
	if (event.type === "session.status_terminated") {
		break
	}
	if (event.type === "session.status_idle") {
		if (event.stop_reason.type === "requires_action") {
			console.log("Waiting for tool answers", event.stop_reason.event_ids, "at sequence", event.seq)
		}
		break
	}
}

// Auto-paginating cursor iteration
for await (const event of client.sessions.events.list(session.id, { limit: 50 })) {
	console.log(event.seq, event.type)
}

// Raw response metadata (single underlying HTTP call)
const { data, status, request_id, requestId } = await client.agents
	.retrieve(agent.id)
	.withResponse()
```

Pass `agent: agent.id` when creating a session to pin the latest agent version. To pin a specific version, pass `agent: { type: "agent", id: agent.id, version: agent.version }`.

`stream.tee()` lets both branches read the same events independently. Each open branch buffers events that the other branch has read, and a branch that falls behind can grow its buffer without a fixed limit. Consume both branches as they run. If you no longer need a branch, call `return()` on its iterator, or break out of its `for await` loop to release the buffer. Close the client when you are done with all its streams. To resume later, open a new stream with `after` set to the last committed event sequence you processed.

## Effect-native usage

```ts
import { CheckfuClient } from "@checkfu/sdk/effect"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

const program = Effect.gen(function* () {
	const client = yield* CheckfuClient

	const agent = yield* client.agents.create({
		name: "Assistant",
		model: "your-model-id",
		system: "You are concise and helpful.",
	})

	// Without environment_id the session uses the workspace's default environment.
	const session = yield* client.sessions.create({ agent: agent.id })

	yield* client.sessions.events.send(session.id, {
		events: [{ type: "user.message", content: [{ type: "text", text: "Hello Checkfu!" }] }],
	})

	yield* client.sessions.events.stream(session.id).pipe(
		Stream.takeUntil(
			(event) => event.type === "session.status_idle" || event.type === "session.status_terminated",
		),
		Stream.runForEach((event) =>
			event.type === "session.status_idle" && event.stop_reason.type === "requires_action"
				? Effect.log("Waiting for tool answers", event.stop_reason.event_ids, "at sequence", event.seq)
				: Effect.log(event.type),
		),
	)
}).pipe(
	Effect.catchTag("NotFoundError", (err) => Effect.logError(`Missing resource: ${err.message}`)),
	Effect.catchTag("RateLimitError", (err) => Effect.logWarning(`Rate limited (${err.requestId})`)),
)

await Effect.runPromise(
	program.pipe(
		Effect.provide(
			CheckfuClient.layerFetchFromEnv(),
			// Or configure explicitly:
			// CheckfuClient.layerFetch({ apiKey: "...", baseURL: "http://localhost:1337" })
			// Or inject your own HttpClient + SecureRandom layers via CheckfuClient.layer(...)
		),
	),
)
```

### Auto-pagination and response metadata (Effect)

```ts
import { CheckfuClient } from "@checkfu/sdk/effect"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

const program = Effect.gen(function* () {
	const client = yield* CheckfuClient

	// Stream every historical event across cursor pages:
	const events = yield* Stream.runCollect(
		client.sessions.events.listStream(sessionId, { limit: 50, order: "asc" }),
	)

	// Access HTTP status, headers, and request-id:
	const { data, status, requestId } = yield* client.agents.retrieve(agentId, undefined, {
		withResponse: true,
	})
})
```

Use `client.inboundBindings` to list, create, check Notion setup, confirm Notion verification, set a Linear signing secret, or revoke an incoming endpoint. Save the create response's signing secret for Standard Webhooks and GitHub. Reconcile a timed-out create before retrying because each accepted create allocates a new binding.

- **Single-source contract:** shares `CheckfuApi` (`effect/http-api/HttpApi`) and Effect `Schema` definitions directly with the Checkfu API server.
- **Forge-generated resources:** resource classes (`EffectResources` / `PromiseResources`), `CheckfuOperations` (`Op<Id>` / `BodyOf` / `QueryOf` / `ResultOf`, from `@checkfu/sdk/effect`), the plain `PromiseOperationTypes` and named params types, and `SDK_OPERATION_BINDINGS` are generated directly from `openapi.json` via `@cloudflare/forge` in lockstep with the CLI.
- **Core clients:** use `effect` and standard Web APIs (`fetch`, `ReadableStream`, `AbortController`, WebCrypto).
- **Resources:** `agents`, `environments`, `sessions`, `automations`, `automationRuns`, `files`, `artifacts`, `memoryStores`, `vaults`, `webhooks`, and `models`. Creates, updates and archives return the saved resource.

Use `@checkfu/sdk/provenance.json` to identify the package version, source commit, and OpenAPI SHA-256. The tarball includes that schema at `@checkfu/sdk/openapi.json`. Compare its bytes with `GET /openapi.json` on the Checkfu deployment when you need to verify an exact wire match. Candidate builds record whether they used a commit or a working tree.

## Calling from a Cloudflare Worker

A Worker in the same Cloudflare account as a `workers.dev` Checkfu cannot reach it with a plain `fetch`. Use one of these:

- Add `global_fetch_strictly_public` to the calling Worker's `compatibility_flags`, so its requests go out over the public internet.
- Bind the Checkfu API Worker as a service, for example `"services": [{ "binding": "CHECKFU", "service": "<api-worker>" }]` in `wrangler.jsonc`, and send requests through the binding:

```ts
import Checkfu from "@checkfu/sdk"

interface Env {
	readonly CHECKFU_API_KEY: string
	readonly CHECKFU: { readonly fetch: typeof fetch }
}

export default {
	async fetch(_request: Request, env: Env): Promise<Response> {
		const client = new Checkfu({
			baseURL: "https://<api-worker>.workers.dev",
			apiKey: env.CHECKFU_API_KEY,
			fetch: (input, init) => env.CHECKFU.fetch(input, init),
		})
		const agents = await client.agents.list({ limit: 10 })
		return Response.json(agents.data)
	},
}
```

The binding delivers each request straight to the API Worker; `baseURL` still sets the paths. Links in responses keep their own hosts.

## Secrets

Secret request fields, such as a vault credential's `auth.token` or a repository's
`authorization_token`, take a plain string. The SDK keeps the value out of logs and error messages.
`secret()` (or `Checkfu.secret()`) is optional: it wraps a value you want to pass around without printing it:

```ts
import Checkfu, { secret } from "@checkfu/sdk"

await client.vaults.credentials.create(vault.id, {
	display_name: "Reports",
	auth: {
		type: "static_secret",
		token: secret(process.env.REPORTS_TOKEN!),
		scope: { match: "exact", targets: ["https://reports.example.com/mcp"] },
		send: { type: "header", name: "Authorization", value: "Bearer {token}" },
	},
})
```

The Promise client refuses an Effect `Redacted` value, and the Effect client one made by another copy of `effect`, with `Expected a string or secret(value) from
@checkfu/sdk`. On the wire the value is sent as a normal JSON string. In the Effect client a repository's
`authorization_token` is a plain string.

## Files

Upload bytes and download them again. These are hand-written next to the generated `list`, `retrieve`
and `delete`, with the same retries, idempotency and errors (Forge doesn't generate raw byte bodies).

```ts
const file = await client.files.upload(
	{ body: await readFile("report.pdf"), filename: "report.pdf", content_type: "application/pdf" },
	{ idempotencyKey: "upload-report-2026-11-28" }, // makes retries safe
)
const response: Response = await client.files.content(file.id) // or client.files.download(file.id)
const bytes: Uint8Array = await client.files.bytes(file.id)
```

In the Promise client, `files.content` and `artifacts.versions.content` return the HTTP `Response` without
reading its body, so a large file can stream to disk or into another response. Aborting the request's
`signal` also cancels the body. `files.bytes` and `artifacts.versions.bytes` read the whole body into a
`Uint8Array`. The Effect client's `content` methods return bytes.

`body` can be a `Uint8Array`, an `ArrayBuffer`, a `Blob` or `File`, a fetch `Response`, a `ReadableStream` or an async iterable of bytes such as a Node read stream. Attach a file to a session with
`resources: [{ type: "file", file_id: file.id }]`, or use it in an artifact version.

Set `maxBytes` on `files.bytes` and `artifacts.versions.bytes` (or the Effect client's `content`
methods) to limit the bytes buffered.
The SDK cancels a response that exceeds the limit and returns an error without retrying.
The option takes a non-negative safe integer and cannot raise the SDK's download limit.

```ts
const preview = await client.files.bytes(file.id, { maxBytes: 16 * 1024 })
const versionFile = await client.artifacts.versions.bytes(artifactId, version, { file: "report.txt" }, {
	maxBytes: 16 * 1024,
})
```

## Pausing and resuming a turn

Both examples return control when the stream reports an idle or terminated session. A `requires_action` stop leaves the turn paused, with `stop_reason.event_ids` identifying the tool calls that need answers. Read each tool call and send a `user.tool_confirmation` for an `agent.mcp_tool_use` or a `user.custom_tool_result` for an `agent.custom_tool_use`. Then call `sessions.events.stream(session.id, { after: pauseSequence })` with the paused event's `seq` to continue reading that turn.

Other idle stop reasons settle the turn, including an interrupt. A `session.error` event reports a failure or a retry, with details in `error.retry_status`. A terminal failure emits `session.status_terminated` and may leave the stream open. For an archived session the stream closes after any remaining events. If the cursor already covers those events, it closes immediately.

A newer server can send event types that this SDK version does not know. Such an event has `type: "unknown_event"`, its original `event_type`, and its full payload under `raw`. Ignore the ones you do not handle. The Effect client's `sessions.events.list` reads such an event the same way; the Promise client's `sessions.events.list` returns every event as it was sent. The stream advances using the event's `seq` when reconnecting. Fields such as a stop reason can also hold values added later, so give a `switch` over one a default branch.

## Sending session events

`sessions.events.send` accepts up to 8 events in a single JSON request of at most 802,816 UTF-8 bytes. Measure the encoded body including the `events` wrapper, field names, and JSON escaping. Each user message accepts up to 16,384 UTF-16 code units after joining its text blocks with a newline.

If a batch exceeds the byte limit, combine adjacent text blocks using `blocks.map(({ text }) => text).join("\n")` to preserve the message text. An HTTP 413 accepts no events. To split a batch, keep the same event IDs for those events and send the batches in order. Give each distinct batch its own idempotency key and reuse that key when retrying the same batch.

## Session sockets

The Promise client defaults to SSE. Use `client.sessions.events.stream(id, { after }, { transport: "websocket" })` to switch to a WebSocket. This requires a runtime with a global WebSocket and an endpoint that accepts upgrades. Custom fetch hooks still apply to ordinary HTTP requests. The socket sends the bearer credential, workspace, version and last event ID in its opening message. Use a secure origin outside local development.

Pass `transport: "websocket"` to `runWithLocalTools` to send tool answers over the same connection. It reads the latest cursor and submits the initial prompt over HTTP. If the socket drops while a tool runs, that tool's answer is sent over HTTP. For side effects that must survive a restart, use `resumeToolCalls` with a durable store. Capture the latest channel with the stream option `onToolChannel(channel)` and pass it as `channel` to `resumeToolCalls`. It checks the committed pause over HTTP and submits recorded results over the socket. If an acknowledgment is lost, resume again with the same store and the new channel.

## Reconnecting event streams

Once a stream has opened, the client connects again after the network fails, with about a minute of waits between the attempts. An attempt that gets no answer takes up to `openTimeoutMs` itself. The error it then throws names the last event's `seq` and the call that goes on from there. A stream that never opens fails after about eight seconds of waits.

`maxReconnectAttempts` limits consecutive reconnects without progress, including a clean response that closes early. A new cursor or a healthy idle connection resets the limit. A generic stream without a cursor also resets the limit when it delivers an event. Session previews are delivered as they arrive and leave the durable cursor unchanged.

`sessions.events.stream` takes these options:

| Option | Default | Meaning |
| --- | --- | --- |
| `openTimeoutMs` | 60,000 | How long to wait for the stream to open |
| `idleTimeoutMs` | 60,000 | How long the stream may go without receiving any bytes; `0` disables it |
| `maxReconnectAttempts` | 8, or 5 until the stream has opened once | Consecutive reconnects without progress before failing |
| `baseReconnectDelayMs` | 250 | First reconnect delay, doubled on each attempt up to one minute |
| `healthyIdleDurationMs` | 5,000 | How long an open connection must last to count as progress |

The API sends a `: keepalive` comment every 15 seconds, and each one resets the idle timer, so a direct stream on an idle session stays open. An `APIConnectionTimeoutError` from the idle timer means no bytes arrived at all, usually because a proxy in between buffers the response.

## Receiving webhooks

Verify and parse a delivery with `client.webhooks.unwrap`. Pass the raw body exactly as received. The client reads the signing secret from its `webhookSecret` option or `CHECKFU_WEBHOOK_SECRET`:

```ts
const client = new Checkfu({ webhookSecret: process.env.CHECKFU_WEBHOOK_SECRET })

const event = await client.webhooks.unwrap(await request.text(), request.headers)
if (event.data.type === "session.status_idled") {
	const session = await client.sessions.retrieve(event.data.id)
}
```

An event type added to the API after your SDK version is returned too, with its `data` as sent, so a new type never breaks a receiver. `client.webhooks.verifySignature(body, headers)` only checks the signature. Both accept `{ secret, toleranceSeconds }` per call, and `unwrapWebhookEvent(body, headers, { secret })` does the same without a client.

It throws `WebhookVerificationError` on a bad signature, a timestamp older than five minutes or a malformed body, and `CheckfuConfigError` when no secret is set. The body is `{ type: "event", id, created_at, data: { type, id, vault_id?, automation_id? } }`, also published as `webhooks.event` in `openapi.json`. See [Receive webhooks](https://docs.checkfu.com/guides/receive-webhooks).

## Following vault and credential erasure

Archiving a credential returns it with `custody: "erasing"` until storage confirms, then `"erased"`. Archiving a vault returns it with `custody` counts of credentials still `storing`, `held` or `erasing`. Read again to follow progress.

```ts
const credential = await client.vaults.credentials.archive(credentialId, { vault_id: vaultId })
const credentialErased = credential.custody === "erased"

const vault = await client.vaults.archive(otherVaultId)
const vaultErased = vault.custody.storing + vault.custody.held + vault.custody.erasing === 0
```

Deleting returns `{ id, type: "vault_deleted" }` for a vault and `{ id, type: "vault_credential_deleted" }` for a credential.

## Checking a queued run

`automations.run` returns a `201` queued receipt (`status: "queued"`) with the run `id` and, for an automation without a workflow, the reserved `session_id` (`null` for a workflow, whose agent steps open their own sessions). Call `automationRuns.retrieve(queued.id)`, which waits briefly for the session opening to settle and returns `ServiceUnavailableError` (HTTP 503) while still starting (automatically retried by the SDK). A settled run of an automation without a workflow returns `session_id` on success or `error` on admission failure.

## Operation type helpers

The default entry's types are plain JSON shapes, so they compile without `effect` installed:

```ts
import type { AgentCreateParams, PromiseOperationTypes, SessionEventsListParams } from "@checkfu/sdk"

type CreateAgentInput = AgentCreateParams
type ListEventsQuery = SessionEventsListParams
type JsonAgent = PromiseOperationTypes["agents.retrieve"]["result"]
```

The schema-derived helpers, whose results carry `DateTime` values, come from the Effect entry:

```ts
import type { BodyOf, Op, ResultOf } from "@checkfu/sdk/effect"

type EffectAgent = ResultOf<Op<"agents.retrieve">>
type CreateAgentBody = BodyOf<Op<"agents.create">>
```

## Retries, idempotency, and errors

- **Retries:** enabled by default (`maxRetries: 2`) with exponential backoff + jitter and `Retry-After` / `Retry-After-Ms` support. Safe retries automatically attach a stable `Idempotency-Key` on every write that accepts one, such as `agents.create`, `sessions.create` and `sessions.events.send`, unless disabled (`autoIdempotencyKey: false`).
- **Security:** refuses non-loopback `http://` base URLs by default (`allowInsecureHttp: true` to opt in) and never follows 3xx redirects with credentials.

### Handling SDK errors

```ts
import { Checkfu } from "@checkfu/sdk"

async function runRequest<T>(send: () => Promise<T>) {
	try {
		return { kind: "success", data: await send() } as const
	} catch (error) {
		if (error instanceof Checkfu.APIError && error.status !== undefined) {
			return { kind: "status_error", status: error.status, requestId: error.requestId } as const
		}
		if (error instanceof Checkfu.CheckfuError) {
			return { kind: "sdk_error", tag: error._tag, message: error.message } as const
		}
		throw error
	}
}
```

For example, call `runRequest(() => client.agents.retrieve(agentId))` using an existing client and Agent ID.

`Checkfu.APIError` matches every failed request: HTTP failures, request validation failures that carry status 400, connection errors, timeouts and canceled requests. Only HTTP failures and validation failures have a `status`; a request ID and response `headers` (a Fetch `Headers`) are available when the API supplies them.

`Checkfu.CheckfuError` matches every SDK error, including invalid client configuration and pagination errors. The example rethrows exceptions outside the SDK error hierarchy.
