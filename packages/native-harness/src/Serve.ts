import * as Schema from "effect/Schema"
import { timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import type { IncomingMessage } from "node:http"
import { runClaudeStep } from "./Claude.ts"
import { runCodexStep } from "./Codex.ts"
import { runAntigravityStep } from "./Antigravity.ts"
import { runGrokStep } from "./Grok.ts"
import {
	isNativeEngineFailure,
	MAX_NATIVE_REQUEST_BYTES,
	NATIVE_HARNESS_PORT,
	NATIVE_FAILURE_HEADER,
	NativeEngineFailure,
	NATIVE_RELAY_ORIGIN,
	NativeStepRequest,
	NativeStepResult,
	nativeToolAliases,
} from "./Protocol.ts"
import { remoteTranscript } from "./Transcript.ts"

const controlToken = process.env["CHECKFU_NATIVE_CONTROL_TOKEN"]
if (controlToken === undefined || controlToken.length === 0) {
	throw new Error("The Checkfu engine needs a control token.")
}
const expected = Buffer.from(`Bearer ${controlToken}`)
const authorised = (request: IncomingMessage) => {
	const supplied = Buffer.from(request.headers.authorization ?? "")
	return supplied.length === expected.length && timingSafeEqual(expected, supplied)
}

const parseRequest = Schema.decodeUnknownSync(Schema.fromJsonString(NativeStepRequest), {
	onExcessProperty: "error",
})
const encodeResult = Schema.encodeExit(Schema.fromJsonString(NativeStepResult))

const readRequest = async (request: IncomingMessage) => {
	const chunks: Array<Buffer> = []
	let length = 0
	for await (const value of request) {
		const chunk: unknown = value
		if (!Buffer.isBuffer(chunk) || length + chunk.length > MAX_NATIVE_REQUEST_BYTES) {
			throw new Error("The Checkfu engine request exceeded its limit.")
		}
		length += chunk.length
		chunks.push(chunk)
	}
	return parseRequest(Buffer.concat(chunks, length).toString("utf8"))
}

const runStep = (step: NativeStepRequest, signal: AbortSignal): Promise<NativeStepResult> => {
	const relay = { origin: NATIVE_RELAY_ORIGIN, token: step.relayToken }
	const cwd = process.cwd()
	if (step.harness === "codex") {
		return runCodexStep({ ...step, relay, cwd, signal })
	}
	if (step.harness === "antigravity") {
		return runAntigravityStep(
			{
				...step,
				python: "/opt/checkfu-antigravity/bin/python",
				modelUrl: new URL(`/model/${encodeURIComponent(step.relayToken)}/v1`, relay.origin),
			},
			signal,
		)
	}
	if (step.harness === "grok-build") {
		return runGrokStep(
			{
				...step,
				executable: "/opt/checkfu-grok/grok",
				relay: { baseUrl: new URL("/v1", relay.origin), token: relay.token },
			},
			signal,
		)
	}
	if (step.harness !== "claude-code") {
		throw new NativeEngineFailure({ reason: "invalid_step" })
	}
	const tools = nativeToolAliases(step.tools)
	const common = {
		cwd,
		model: step.model,
		instructions: step.instructions,
		sessionId: step.nativeSession,
		relay,
		toolAliases: new Map(tools.map(({ alias, name }) => [alias, name])),
		transcript: remoteTranscript(relay.origin, relay.token, signal),
		signal,
	}
	const result = step.results.at(-1)
	if (result === undefined) {
		return runClaudeStep({
			...common,
			resume: false,
			input: { type: "prompt", text: step.input },
		})
	}
	const alias = tools.find(({ name }) => name === result.name)?.alias
	if (alias === undefined) {
		throw new Error("The tool result does not belong to the admitted catalog.")
	}
	return runClaudeStep({
		...common,
		resume: true,
		input: {
			type: "tool_result",
			id: result.id,
			alias,
			arguments: result.arguments,
		},
	})
}

let active = false
let lastTurn = 0
let lastStep = -1
const server = createServer((request, response) => {
	if (!authorised(request)) {
		response.writeHead(401).end()
		return
	}
	if (request.method !== "POST" || request.url !== "/step") {
		response.writeHead(404).end()
		return
	}
	if (active) {
		response.writeHead(409).end()
		return
	}
	active = true
	const connection = new AbortController()
	response.once("close", () => connection.abort())
	const signal = AbortSignal.any([connection.signal, AbortSignal.timeout(120_000)])
	void (async () => {
		const step = await readRequest(request)
		if (step.turn < lastTurn || (step.turn === lastTurn && step.results.length <= lastStep)) {
			response.writeHead(409).end()
			return
		}
		lastTurn = step.turn
		lastStep = step.results.length
		const result = await runStep(step, signal)
		signal.throwIfAborted()
		const encoding = encodeResult(result)
		if (encoding._tag === "Failure") {
			throw new NativeEngineFailure({ reason: "invalid_result" })
		}
		response.writeHead(200, { "content-type": "application/json" }).end(encoding.value)
	})()
		.catch((error: unknown) => {
			if (!response.destroyed && !response.headersSent) {
				const reason = isNativeEngineFailure(error)
					? error.reason
					: Schema.isSchemaError(error)
						? "invalid_step"
						: "engine_failure"
				response.writeHead(500, { [NATIVE_FAILURE_HEADER]: reason }).end()
			}
		})
		.finally(() => {
			active = false
		})
})
server.listen(NATIVE_HARNESS_PORT, "0.0.0.0")
