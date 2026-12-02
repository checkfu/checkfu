import { canonicalProjectJson } from "@checkfu/authoring/project"
import type { DurableObjectState } from "@alchemy.run/cloudflare"
import {
	antigravityFunctionPrefix,
	antigravityToolAliases,
	NATIVE_RELAY_ORIGIN,
	NativeTranscriptAppend,
	NativeTranscriptKey,
	nativeToolAliases,
} from "@checkfu/native-harness/protocol"
import type { NativeStepRequest } from "@checkfu/native-harness/protocol"
import {
	ProtocolError,
	ProtocolErrorCode,
	Server,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server"
import * as Schema from "effect/Schema"
import type { ModelUsageRecorder } from "../../Pi/ModelUsageCalls.ts"
import { makeModelReceiptCheckpoint } from "../ModelReceiptCheckpoint.ts"
import type { ModelReceiptStorage } from "../ModelReceiptCheckpoint.ts"
import { stoppedAfterProviderRefusal } from "../ProviderModelUsage.ts"
import type { MeteredReplyEnding } from "../ProviderModelUsage.ts"
import { makeNativeModel } from "./NativeModel.ts"
import type { NativeModelBinding, NativeModelScope } from "./NativeModel.ts"
import { makeNativeChat } from "./NativeChat.ts"
import type { NativeChatBinding } from "./NativeChat.ts"
import { readNativeBody } from "./NativeBody.ts"
import type { RuntimeResponsePreview } from "../TurnPreviews.ts"

type ObjectStorage = DurableObjectState["Service"]["raw"]["storage"]
type RelayStorage = ModelReceiptStorage &
	Pick<ObjectStorage, "transactionSync"> & {
		readonly sql: {
			readonly exec: (query: string, ...bindings: ReadonlyArray<string | null>) => Iterable<object>
		}
	}

const pendingModelReceipt = "native-pending-model-receipt"

interface Lease {
	readonly token: string
	readonly step: Omit<NativeStepRequest, "relayToken">
	readonly storedSession: string | undefined
	readonly binding: NativeModelBinding | NativeChatBinding
	readonly fetchModel: ReturnType<typeof makeNativeModel>
	readonly signal: AbortSignal
	readonly observed: NativeModelScope["observed"]
	readonly pricing: NativeModelScope["pricing"]
	readonly toolImages?: NativeModelScope["toolImages"]
	readonly startPreview?: () => RuntimeResponsePreview | undefined
	readonly tools: ReturnType<typeof nativeToolAliases>
}

const decodeAppend = Schema.decodeUnknownSync(Schema.fromJsonString(NativeTranscriptAppend))
const decodeKey = Schema.decodeUnknownSync(Schema.fromJsonString(NativeTranscriptKey))
const decodeMcpRequest = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const decodeEntry = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const decodeEntryRow = Schema.decodeUnknownSync(Schema.Struct({ entry: Schema.String }))
const transcriptEncoder = new TextEncoder()
const isCall = Schema.is(
	Schema.Struct({
		name: Schema.String,
		arguments: Schema.optionalKey(Schema.JsonObject),
		_meta: Schema.Struct({ "claudecode/toolUseId": Schema.String }),
	}),
)
const empty = (status: number) => new Response(null, { status })

const transcriptResponse = (entries: Array<string>) => {
	if (entries.length === 0) {
		return Response.json(null)
	}
	let index = 0
	return new Response(
		new ReadableStream<Uint8Array>({
			pull(controller) {
				const entry = entries[index]
				if (entry === undefined) {
					controller.enqueue(transcriptEncoder.encode("]"))
					controller.close()
					return
				}
				controller.enqueue(transcriptEncoder.encode((index === 0 ? "[" : ",") + entry))
				entries[index] = ""
				index += 1
			},
			cancel() {
				entries.length = 0
			},
		}),
		{ headers: { "content-type": "application/json" } },
	)
}

const leaseBody = async (request: Request, lease: Lease): Promise<string> => {
	const signal = AbortSignal.any([request.signal, lease.signal])
	const text = await readNativeBody(request, signal)
	if (text === null) {
		throw new Error("The native request exceeded the configured size.")
	}
	return text
}

const mcp = async (request: Request, lease: Lease, current: () => boolean) => {
	if (request.method !== "POST") {
		return empty(405)
	}
	const message = decodeMcpRequest(await leaseBody(request, lease))
	if (!current()) {
		return empty(404)
	}
	const server = new Server({ name: "checkfu", version: "1" }, { capabilities: { tools: {} } })
	server.setRequestHandler("tools/list", () => ({
		tools: lease.tools.map(({ name, alias, description, parameters }) => ({
			name: alias,
			description: `Checkfu tool ${name}. ${description}`,
			inputSchema: { ...parameters, type: "object" },
		})),
	}))
	server.setRequestHandler("tools/call", ({ params }) => {
		const result = lease.step.results.at(-1)
		if (
			!current() ||
			result === undefined ||
			!isCall(params) ||
			!lease.tools.some(({ alias, name }) => alias === params.name && name === result.name) ||
			params._meta["claudecode/toolUseId"] !== result.id ||
			canonicalProjectJson(result.arguments) !== canonicalProjectJson(params.arguments ?? {})
		) {
			throw new ProtocolError(ProtocolErrorCode.InvalidParams, "No retained result for this call")
		}
		const images = lease.toolImages?.get(result.id) ?? []
		return {
			content: [{ type: "text", text: result.text }, ...images],
			isError: result.isError,
		}
	})
	// Claude opens a fresh legacy connection on every resumed step and accepts JSON replies.
	const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
	try {
		await server.connect(transport)
		const answer = await transport.handleRequest(request, { parsedBody: message })
		return current() ? answer : empty(404)
	} finally {
		await server.close()
	}
}

export const makeNativeRelay = (options: {
	readonly session: string
	readonly storage: RelayStorage
	readonly record: ModelUsageRecorder
}) => {
	const { storage, session, record } = options
	let admitted: Lease | undefined
	let tableReady = false
	const receipts = makeModelReceiptCheckpoint(storage, pendingModelReceipt, record)
	const ensureTable = () => {
		if (tableReady) {
			return
		}
		storage.sql.exec(`CREATE TABLE IF NOT EXISTS native_transcript (
			ordinal INTEGER PRIMARY KEY AUTOINCREMENT,
			session TEXT NOT NULL,
			entry_id TEXT,
			entry TEXT NOT NULL,
			UNIQUE (session, entry_id)
		)`)
		storage.sql.exec(
			"CREATE INDEX IF NOT EXISTS native_transcript_order ON native_transcript (session, ordinal)",
		)
		tableReady = true
	}
	const matching = (lease: Lease, key: typeof NativeTranscriptKey.Type) =>
		key.sessionId === lease.storedSession && key.subpath === undefined

	return {
		recoverUsage: async () => {
			if (admitted === undefined) {
				await receipts.recover()
			}
		},
		open: (lease: Omit<Lease, "token" | "fetchModel" | "tools">) => {
			if (admitted !== undefined) {
				throw new Error("The native engine already has an admitted step.")
			}
			const tools = nativeToolAliases(lease.step.tools)
			const offered =
				lease.step.harness === "grok-build"
					? ["GetMcpTools", "CallMcpTool"]
					: lease.step.harness === "antigravity"
						? antigravityToolAliases(lease.step.tools).map(
								({ alias }) => antigravityFunctionPrefix + alias,
							)
						: tools.map(({ alias }) =>
								lease.step.harness === "claude-code" ? `mcp__checkfu__${alias}` : alias,
							)
			const names = new Set(lease.step.tools.length === 0 ? [] : offered)
			const token = crypto.randomUUID()
			let completed: RuntimeResponsePreview | undefined
			let response: symbol | undefined
			let ending: MeteredReplyEnding | undefined
			const scope: NativeModelScope = {
				session,
				turn: lease.step.turn,
				model: lease.step.model,
				pricing: lease.pricing,
				history: lease.step.history,
				toolImages: lease.toolImages,
				names,
				active: () => admitted?.token === token && !lease.signal.aborted,
				signal: lease.signal,
				checkpoint: receipts.checkpoint,
				record: {
					begin: record.begin,
					settle: receipts.settle,
				},
				observed: lease.observed,
				startResponse: () => {
					const started = Symbol()
					response = started
					ending = undefined
					return (observed) => {
						if (response === started) {
							ending = observed
						}
					}
				},
				startPreview: () => {
					completed = undefined
					const preview = lease.startPreview?.()
					return preview === undefined
						? undefined
						: {
								...preview,
								complete: () => {
									completed = preview
								},
							}
				},
			}
			const fetchModel =
				lease.binding.format === "chat-completions"
					? makeNativeChat(lease.binding, scope, lease.step.harness === "grok-build")
					: makeNativeModel(lease.binding, scope)
			const current = {
				...lease,
				token,
				tools,
				fetchModel: async (request: Request) =>
					ending?.type === "refusal" ? stoppedAfterProviderRefusal() : fetchModel(request),
			} satisfies Lease
			admitted = current
			return {
				token: current.token,
				ending: () => ending,
				previewOrigin: (text: string) =>
					completed?.matches(text) === true ? completed.startedAt : undefined,
				close: () => {
					if (admitted === current) {
						admitted = undefined
					}
				},
			}
		},
		fetch: async (request: Request): Promise<Response> => {
			const lease = admitted
			const url = new URL(request.url)
			const privateAntigravityPath =
				lease?.step.harness === "antigravity" &&
				url.pathname === `/model/${lease.token}/v1/chat/completions`
			if (
				url.origin !== NATIVE_RELAY_ORIGIN ||
				lease === undefined ||
				lease.signal.aborted ||
				(!privateAntigravityPath &&
					request.headers.get("authorization") !== `Bearer ${lease.token}`)
			) {
				return empty(404)
			}
			if (url.search !== "" && (url.pathname !== "/v1/messages" || url.search !== "?beta=true")) {
				return empty(404)
			}
			try {
				if (url.pathname === "/mcp" && lease.step.harness === "claude-code") {
					return await mcp(request, lease, () => admitted === lease && !lease.signal.aborted)
				}
				if (request.method !== "POST") {
					return empty(405)
				}
				if (lease.binding.format === "chat-completions") {
					return privateAntigravityPath || url.pathname === "/v1/chat/completions"
						? await lease.fetchModel(request)
						: empty(404)
				}
				const path = lease.binding.format === "openai-responses" ? "/v1/responses" : "/v1/messages"
				if (url.pathname === path) {
					return await lease.fetchModel(request)
				}
				if (url.pathname === "/transcript/append") {
					const { key, entries } = decodeAppend(await leaseBody(request, lease))
					if (!matching(lease, key) || admitted !== lease || lease.signal.aborted) {
						return empty(404)
					}
					ensureTable()
					storage.transactionSync(() => {
						for (const entry of entries) {
							const uuid = entry["uuid"]
							storage.sql.exec(
								"INSERT OR IGNORE INTO native_transcript(session, entry_id, entry) VALUES (?1, ?2, ?3)",
								key.sessionId,
								typeof uuid === "string" ? uuid : null,
								JSON.stringify(entry),
							)
						}
					})
					await storage.sync()
					return empty(204)
				}
				if (url.pathname === "/transcript/load") {
					const key = decodeKey(await leaseBody(request, lease))
					if (!matching(lease, key) || admitted !== lease || lease.signal.aborted) {
						return empty(404)
					}
					ensureTable()
					const entries = Array.from(
						storage.sql.exec(
							"SELECT entry FROM native_transcript WHERE session = ?1 ORDER BY ordinal",
							key.sessionId,
						),
						(row) => {
							const { entry } = decodeEntryRow(row)
							decodeEntry(entry)
							return entry
						},
					)
					return transcriptResponse(entries)
				}
				return empty(404)
			} catch {
				return empty(502)
			}
		},
		clear: (storedSession: string) => {
			ensureTable()
			storage.sql.exec("DELETE FROM native_transcript WHERE session = ?1", storedSession)
		},
	}
}
