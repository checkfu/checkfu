import type { DurableObjectState } from "@alchemy.run/cloudflare"
import type { SessionRequest } from "@opencode/plugin/promise/session"
import type { HarnessParkedCall, HarnessTurnRequest } from "./TurnContract.ts"
import type { WorkspaceToolCall, WorkspaceToolResult } from "../Workspace/WorkspaceTools.ts"
import { modelToolText } from "./HarnessTools.ts"
import type { HarnessToolHost } from "./HarnessTools.ts"
import { nativeOperationId } from "./HarnessTurn.ts"
import type { HarnessParkedOutcome } from "./HarnessTurn.ts"

type DurableStorage = DurableObjectState["Service"]["raw"]["storage"]
type Storage = Pick<DurableStorage, "transactionSync"> & {
	readonly kv: Pick<DurableStorage["kv"], "get" | "put">
}

type ToolCheckpoint = {
	readonly operation: string
	readonly nativeId: string
	readonly call: WorkspaceToolCall
	readonly action: HarnessParkedCall
	readonly result?: WorkspaceToolResult
}

type Segment =
	| { readonly number: number; readonly status: "running" }
	| { readonly number: number; readonly status: "cancelled" }
	| {
			readonly number: number
			readonly status: "paused"
			readonly markers: ReadonlyArray<string>
			readonly outcome: HarnessParkedOutcome
	  }

const ACTIVE = "checkfu/opencode/active-operation"
const markerPrefix = "checkfu-opencode-tool:"
const segmentKey = (operation: string) => `checkfu/opencode/segment:${operation}`
const markerKey = (marker: string) => `checkfu/opencode/marker:${marker}`
const nativeId = (operation: string, number: number) =>
	number === 1 ? nativeOperationId(operation) : `${nativeOperationId(operation)}-segment-${number}`
const resumeInput = "Resume the previous managed tool exchange."

export const openCodeOperationOf = (messageId: string | undefined) => {
	const turn = messageId?.match(/^msg_turn-([1-9][0-9]*)(?:-segment-[1-9][0-9]*)?$/u)?.[1]
	return turn === undefined ? undefined : `turn:${turn}`
}

export const openCodeRequestOperation = ({ messages }: Pick<SessionRequest, "messages">) =>
	openCodeOperationOf(
		messages.findLast(({ role, id }) => role === "user" && openCodeOperationOf(id) !== undefined)
			?.id,
	)

export const cancelOpenCodeOperation = (storage: Storage, operation: string) => {
	const key = segmentKey(operation)
	const number = storage.kv.get<Segment>(key)?.number ?? 1
	storage.kv.put<Segment>(key, { status: "cancelled", number })
	return nativeId(operation, number)
}
const waitForNativeStop = () => new Promise<never>(() => {})

type ToolResult = Extract<
	SessionRequest["messages"][number],
	{ readonly role: "tool" }
>["content"][number]
const markerOf = ({ result }: ToolResult): string | undefined => {
	const value =
		typeof result.value === "string"
			? result.value
			: result.type === "content" && result.value.length === 1 && result.value[0]?.type === "text"
				? result.value[0].text
				: undefined
	return value?.startsWith(markerPrefix) === true ? value : undefined
}

export const openCodeToolPauses = (storage: Storage, tools: HarnessToolHost) => {
	const gates = new Map<string, PromiseWithResolvers<ReadonlyArray<string>>>()
	const segment = (operation: string) => storage.kv.get<Segment>(segmentKey(operation))
	const checkpoint = (marker: string) => storage.kv.get<ToolCheckpoint>(markerKey(marker))
	const active = () => storage.kv.get<string>(ACTIVE)
	const getGate = (operation: string) => {
		let gate = gates.get(operation)
		if (gate === undefined) {
			gate = Promise.withResolvers<ReadonlyArray<string>>()
			gates.set(operation, gate)
		}
		return gate
	}
	const protect = async (request: Pick<SessionRequest, "messages">) => {
		const operation = active()
		const origin = openCodeRequestOperation(request)
		const owner = origin ?? operation
		const current = owner === undefined ? undefined : segment(owner)
		if (current?.status === "cancelled") {
			throw new Error("OpenCode attempted to wake a cancelled operation.")
		}
		if (current?.status === "paused") {
			return waitForNativeStop()
		}
		const pending = new Set<string>()
		request.messages = request.messages.flatMap<SessionRequest["messages"][number]>((message) => {
			if (message.metadata?.["notice"] === "restart") {
				return []
			}
			if (
				message.role === "user" &&
				/^msg_turn-[1-9][0-9]*-segment-[1-9][0-9]*$/u.test(message.id ?? "")
			) {
				return []
			}
			if (message.role !== "tool") {
				return [message]
			}
			const content = message.content.map((part): ToolResult => {
				const marker = markerOf(part)
				if (marker === undefined) {
					return part
				}
				const saved = checkpoint(marker)
				if (saved === undefined) {
					return part
				}
				if (saved.nativeId !== part.id) {
					throw new Error("OpenCode managed tool checkpoint has a mismatched native tool ID.")
				}
				if (saved.result === undefined) {
					if (operation === undefined || saved.operation !== operation) {
						throw new Error("An unresolved OpenCode tool belongs to another turn.")
					}
					pending.add(marker)
					return part
				}
				return {
					...part,
					result: {
						type: saved.result.isError ? "error" : "text",
						value: modelToolText(saved.result),
					},
				}
			})
			return [Object.assign(message, { content })]
		})
		if (operation !== undefined && pending.size > 0) {
			getGate(operation).resolve([...pending])
			return waitForNativeStop()
		}
	}
	return {
		active,
		nativeId: (operation: string) => nativeId(operation, segment(operation)?.number ?? 1),
		protect,
		paused: (operation: string) => {
			const current = segment(operation)
			return current?.status === "paused" ? current.outcome : undefined
		},
		isBlocked: () => {
			const operation = active()
			const current = operation === undefined ? undefined : segment(operation)
			return current?.status === "paused" || current?.status === "cancelled"
		},
		watch: (operation: string) => getGate(operation).promise,
		unwatch: (operation: string) => gates.delete(operation),
		record: (
			operation: string,
			original: string,
			call: WorkspaceToolCall,
			action: HarnessParkedCall,
		) => {
			const marker = markerPrefix + crypto.randomUUID()
			storage.kv.put<ToolCheckpoint>(markerKey(marker), {
				operation,
				nativeId: original,
				call,
				action,
			})
			return marker
		},
		park: (
			operation: string,
			markers: ReadonlyArray<string>,
			model_usage: HarnessParkedOutcome["model_usage"],
		): HarnessParkedOutcome => {
			const calls = markers.map((marker) => {
				const saved = checkpoint(marker)
				if (saved === undefined) {
					throw new Error("OpenCode could not park an unknown tool.")
				}
				return saved.action
			})
			const outcome: HarnessParkedOutcome = {
				ok: "paused",
				calls,
				...(model_usage === undefined ? {} : { model_usage }),
			}
			storage.kv.put<Segment>(segmentKey(operation), {
				status: "paused",
				number: segment(operation)?.number ?? 1,
				markers,
				outcome,
			})
			return outcome
		},
		cancel: (operation: string) => cancelOpenCodeOperation(storage, operation),
		prepare: async (
			request: HarnessTurnRequest,
			signal: AbortSignal,
			stop: (id: string) => Promise<boolean>,
		) => {
			const operation = request.operationId
			const current = segment(operation)
			signal.throwIfAborted()
			if (current?.status === "cancelled") {
				return undefined
			}
			if (current?.status === "paused") {
				for (const marker of current.markers) {
					const saved = checkpoint(marker)
					if (saved === undefined) {
						throw new Error("OpenCode lost a managed tool checkpoint.")
					}
					if (saved.result !== undefined) {
						continue
					}
					const result = await tools.call(request, saved.call, signal)
					signal.throwIfAborted()
					if (result.kind === "paused") {
						return undefined
					}
					storage.kv.put<ToolCheckpoint>(markerKey(marker), {
						...saved,
						result:
							result.truncated === true
								? {
										...result.result,
										content: [{ type: "text", text: modelToolText(result.result, true) }],
									}
								: result.result,
					})
				}
				await stop(nativeId(operation, current.number))
				signal.throwIfAborted()
			}
			const number = current?.status === "paused" ? current.number + 1 : (current?.number ?? 1)
			storage.transactionSync(() => {
				storage.kv.put(ACTIVE, operation)
				storage.kv.put<Segment>(segmentKey(operation), { status: "running", number })
			})
			return {
				operation: nativeId(operation, number),
				text: number === 1 ? request.text : resumeInput,
				first: number === 1,
			}
		},
	}
}
