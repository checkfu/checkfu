import * as Schema from "effect/Schema"
import { timingSafeEqual } from "node:crypto"
import { createServer } from "node:http"
import type { IncomingMessage } from "node:http"
import { runClaudeStep } from "./Claude.ts"
import { runCodexStep } from "./Codex.ts"
import {
	MAX_NATIVE_REQUEST_BYTES,
	NATIVE_HARNESS_PORT,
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
const encodeResult = Schema.encodeSync(Schema.fromJsonString(NativeStepResult))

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
		const prompt =
			step.history.length === 0
				? step.input
				: `Previous Checkfu messages:\n${JSON.stringify(step.history)}\n\nCurrent request:\n${step.input}`
		return runClaudeStep({ ...common, resume: false, input: { type: "prompt", text: prompt } })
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
			text: result.text,
			isError: result.isError,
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
		response.writeHead(200, { "content-type": "application/json" }).end(encodeResult(result))
	})()
		.catch(() => {
			if (!response.destroyed) {
				response.writeHead(500).end()
			}
		})
		.finally(() => {
			active = false
		})
})
server.listen(NATIVE_HARNESS_PORT, "0.0.0.0")
