import { canonicalProjectJson } from "@checkfu/authoring/project"
import type { DurableObjectState } from "@alchemy.run/cloudflare"
import {
	NATIVE_RELAY_ORIGIN,
	NativeTranscriptAppend,
	NativeTranscriptKey,
	nativeToolAliases,
} from "@checkfu/native-harness/protocol"
import type { NativeStepRequest } from "@checkfu/native-harness/protocol"
import * as Schema from "effect/Schema"
import type { ModelUsageRecorder, SettleUsageInput } from "../../Pi/ModelUsageCalls.ts"
import { makeNativeModel } from "./NativeModel.ts"
import type { NativeModelBinding, NativeModelScope } from "./NativeModel.ts"
import { readNativeBody } from "./NativeBody.ts"
import type { RuntimeResponsePreview } from "../TurnPreviews.ts"

type ObjectStorage = DurableObjectState["Service"]["raw"]["storage"]
type RelayStorage = Pick<ObjectStorage, "transactionSync" | "sync"> & {
	readonly kv: Pick<ObjectStorage["kv"], "get" | "put" | "delete">
	readonly sql: {
		readonly exec: (query: string, ...bindings: ReadonlyArray<string | null>) => Iterable<object>
	}
}

const pendingModelReceipt = "native-pending-model-receipt"

interface Lease {
	readonly token: string
	readonly step: Omit<NativeStepRequest, "relayToken">
	readonly storedSession: string | undefined
	readonly binding: NativeModelBinding
	readonly fetchModel: ReturnType<typeof makeNativeModel>
	readonly signal: AbortSignal
	readonly observed: NativeModelScope["observed"]
	readonly pricing: NativeModelScope["pricing"]
	readonly startPreview?: () => RuntimeResponsePreview | undefined
	readonly tools: ReturnType<typeof nativeToolAliases>
}

const decodeAppend = Schema.decodeUnknownSync(Schema.fromJsonString(NativeTranscriptAppend))
const decodeKey = Schema.decodeUnknownSync(Schema.fromJsonString(NativeTranscriptKey))
const decodeRpc = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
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
	const message = decodeRpc(await leaseBody(request, lease))
	if (!current()) {
		return empty(404)
	}
	if (message["jsonrpc"] !== "2.0" || typeof message["method"] !== "string") {
		return empty(400)
	}
	const id = message["id"]
	if (id === undefined) {
		return empty(202)
	}
	const reply = (result: Schema.JsonObject) => Response.json({ jsonrpc: "2.0", id, result })
	switch (message["method"]) {
		case "initialize":
			return reply({
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "checkfu", version: "1" },
			})
		case "ping":
			return reply({})
		case "tools/list":
			return reply({
				tools: lease.tools.map(({ name, alias, description, parameters }) => ({
					name: alias,
					description: `Checkfu tool ${name}. ${description}`,
					inputSchema: parameters,
				})),
			})
		case "tools/call": {
			const params = message["params"]
			const result = lease.step.results.at(-1)
			if (
				result === undefined ||
				!isCall(params) ||
				!lease.tools.some(({ alias, name }) => alias === params.name && name === result.name) ||
				params._meta["claudecode/toolUseId"] !== result.id ||
				canonicalProjectJson(result.arguments) !== canonicalProjectJson(params.arguments ?? {})
			) {
				return Response.json({
					jsonrpc: "2.0",
					id,
					error: { code: -32_602, message: "No retained result for this call" },
				})
			}
			return reply({ content: [{ type: "text", text: result.text }], isError: result.isError })
		}
		default:
			return Response.json({
				jsonrpc: "2.0",
				id,
				error: { code: -32_601, message: "Method not found" },
			})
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
	let recoveringUsage: Promise<void> | undefined
	const pending = () => storage.kv.get<SettleUsageInput>(pendingModelReceipt)
	const checkpoint = async (receipt: SettleUsageInput) => {
		const existing = pending()
		if (existing !== undefined && existing.request_id !== receipt.request_id) {
			throw new Error("A native model receipt is awaiting settlement.")
		}
		storage.kv.put(pendingModelReceipt, receipt)
		await storage.sync()
	}
	const settleReceipt = async (receipt: SettleUsageInput) => {
		await record.settle(receipt)
		if (pending()?.request_id === receipt.request_id) {
			storage.kv.delete(pendingModelReceipt)
		}
	}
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
			const receipt = pending()
			if (admitted === undefined && receipt !== undefined) {
				await (recoveringUsage ??= settleReceipt(receipt).finally(() => {
					recoveringUsage = undefined
				}))
			}
		},
		open: (lease: Omit<Lease, "token" | "fetchModel" | "tools">) => {
			if (admitted !== undefined) {
				throw new Error("The native engine already has an admitted step.")
			}
			const tools = nativeToolAliases(lease.step.tools)
			const offered = tools.map(({ alias }) =>
				lease.step.harness === "claude-code" ? `mcp__checkfu__${alias}` : alias,
			)
			const token = crypto.randomUUID()
			let completed: RuntimeResponsePreview | undefined
			const current = {
				...lease,
				token,
				tools,
				fetchModel: makeNativeModel(lease.binding, {
					session,
					turn: lease.step.turn,
					model: lease.step.model,
					pricing: lease.pricing,
					history: lease.step.history,
					names: new Set(offered),
					active: () => admitted?.token === token && !lease.signal.aborted,
					signal: lease.signal,
					checkpoint,
					record: {
						begin: record.begin,
						settle: async (receipt) => {
							await checkpoint(receipt)
							await settleReceipt(receipt)
						},
					},
					observed: lease.observed,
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
				}),
			} satisfies Lease
			admitted = current
			return {
				token: current.token,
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
			if (
				url.origin !== NATIVE_RELAY_ORIGIN ||
				lease === undefined ||
				lease.signal.aborted ||
				request.headers.get("authorization") !== `Bearer ${lease.token}`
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
				const path = lease.binding.provider === "openai" ? "/v1/responses" : "/v1/messages"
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
