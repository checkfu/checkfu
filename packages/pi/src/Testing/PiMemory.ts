import type * as Schema from "effect/Schema"
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context"
import type { Models } from "@earendil-works/pi-ai/models"
import {
	Harness as PiHarnessRuntime,
	MemoryStorage,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable"
import type { Id, Storage } from "@earendil-works/pi-durable"
import { compactionShortCircuitFor, withCompactionShortCircuit } from "../Pi/Compaction.ts"
import { PI_HARNESS_SETTINGS, capOutputTokens } from "../Pi/PiContextBudget.ts"
import type { PiDurableBackend } from "../Pi/PiDurableEngine.ts"
import { createCheckfuRegistry } from "../Pi/PiRefusals.ts"
import { interruptPiRequestsOnOpen } from "../Pi/PiRequestRecovery.ts"
import { makePiHarnessBackend } from "../Pi/Session.ts"
import { withStreamLoopGuard } from "../Pi/RunValidation.ts"
import { toolTimingExtension, notingDeltas, turnTimingLog } from "../Harness/TurnTiming.ts"
import { checkCatalogProviderCredentials } from "../Pi/PiCatalog.ts"
import type { ExecutionEnv } from "@earendil-works/pi-durable/env"

export interface InMemoryPiDurableBackend extends PiDurableBackend {
	readonly storage: InMemoryStorage
	readonly close: () => Promise<void>
	readonly retire: () => void
}

export type InMemoryStorage = InstrumentedMemoryStorage

const writtenBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length

export interface StoredWrite {
	readonly kind: string
	readonly bytes: number
}

export const storedWrites: Array<StoredWrite> = []

class InstrumentedMemoryStorage extends MemoryStorage {
	readonly timingValues = new Map<string, Schema.Json>()
	readonly cancelledOps = new Set<string>()
	readonly #documentKinds = new Map<unknown, string>()

	#record(write: Parameters<Storage["commit"]>[0][number][number]): void {
		switch (write.type) {
			case "entry":
				storedWrites.push({ kind: write.value.kind, bytes: writtenBytes(write.value) })
				break
			case "task":
				storedWrites.push({ kind: "task", bytes: writtenBytes(write.value) })
				break
			case "document.create":
				this.#documentKinds.set(write.record.id, write.record.kind)
				storedWrites.push({ kind: write.record.kind, bytes: writtenBytes(write.content) })
				break
			case "document.change":
				storedWrites.push({
					kind: this.#documentKinds.get(write.id) ?? "unknown",
					bytes: writtenBytes(write.content),
				})
				break
			default:
				break
		}
	}

	override commit(
		batches: Parameters<Storage["commit"]>[0],
		receive: Parameters<Storage["commit"]>[1],
		context: Parameters<Storage["commit"]>[2],
	): ReturnType<Storage["commit"]> {
		for (const batch of batches) {
			for (const write of batch) {
				this.#record(write)
			}
		}
		return super.commit(batches, receive, context)
	}
}

type EntryLookup = Parameters<Storage["entry"]>
type EntryResult = ReturnType<Storage["entry"]>

class ObjectStorage implements Storage {
	readonly #shared: InstrumentedMemoryStorage
	#retired = false

	constructor(shared: InstrumentedMemoryStorage) {
		this.#shared = shared
	}

	retire(): void {
		this.#retired = true
	}

	fence(): Set<string> {
		return this.#live().cancelledOps
	}

	#live(): InstrumentedMemoryStorage {
		if (this.#retired) {
			throw new Error("This session object was reset")
		}
		return this.#shared
	}

	commit(...args: Parameters<Storage["commit"]>) {
		return this.#live().commit(...args)
	}
	mintId<I extends Id<string>>(): Promise<I> {
		return this.#live().mintId<I>()
	}
	conversation(...args: Parameters<Storage["conversation"]>) {
		return this.#live().conversation(...args)
	}
	scanConversations(...args: Parameters<Storage["scanConversations"]>) {
		return this.#live().scanConversations(...args)
	}
	entry(id: EntryLookup[1], context: EntryLookup[2]): EntryResult
	entry(conversationId: EntryLookup[0], id: EntryLookup[1], context: EntryLookup[2]): EntryResult
	entry(...args: [EntryLookup[1], EntryLookup[2]] | EntryLookup): EntryResult {
		const live = this.#live()
		return args.length === 2 ? live.entry(args[0], args[1]) : live.entry(args[0], args[1], args[2])
	}
	findLatestHeadMarker(...args: Parameters<Storage["findLatestHeadMarker"]>) {
		return this.#live().findLatestHeadMarker(...args)
	}
	scanEntries(...args: Parameters<Storage["scanEntries"]>) {
		return this.#live().scanEntries(...args)
	}
	task(...args: Parameters<Storage["task"]>) {
		return this.#live().task(...args)
	}
	scanTasks(...args: Parameters<Storage["scanTasks"]>) {
		return this.#live().scanTasks(...args)
	}
	submission(...args: Parameters<Storage["submission"]>) {
		return this.#live().submission(...args)
	}
	scanSubmissions(...args: Parameters<Storage["scanSubmissions"]>) {
		return this.#live().scanSubmissions(...args)
	}
	submissionByRequest(...args: Parameters<Storage["submissionByRequest"]>) {
		return this.#live().submissionByRequest(...args)
	}
	findDocument(...args: Parameters<Storage["findDocument"]>) {
		return this.#live().findDocument(...args)
	}
	document(...args: Parameters<Storage["document"]>) {
		return this.#live().document(...args)
	}
	scanDocuments(...args: Parameters<Storage["scanDocuments"]>) {
		return this.#live().scanDocuments(...args)
	}
	close(...args: Parameters<Storage["close"]>) {
		return this.#live().close(...args)
	}
}

export const createInMemoryPiDurableBackend = async (
	models: Models,
	retryBaseDelayMs = 1,
	registry = createCheckfuRegistry(),
	hasApiKey: PiDurableBackend["hasApiKey"] = () => true,
	object: {
		readonly storage?: InMemoryStorage
		readonly now?: () => number
		readonly reset?: PiDurableBackend["reset"]
		readonly env?: ExecutionEnv
		readonly turnCalls?: PiDurableBackend["turnCalls"]
		readonly publishMcp?: PiDurableBackend["publishMcp"]
		readonly mcpToolOf?: PiDurableBackend["mcpToolOf"]
		readonly mcpErrors?: PiDurableBackend["mcpErrors"]
		readonly model?: PiDurableBackend["model"]
	} = {},
): Promise<InMemoryPiDurableBackend> => {
	const shared = object.storage ?? new InstrumentedMemoryStorage()
	const storage = new ObjectStorage(shared)
	const { timingValues } = shared
	const turnTiming = turnTimingLog(
		{
			get: (key) => timingValues.get(key),
			put: (key, value) => void timingValues.set(key, value),
		},
		object.now,
	)
	registry.install(toolTimingExtension(turnTiming))
	const pi = await PiHarnessRuntime.open(
		storage,
		{
			models: withCompactionShortCircuit(
				notingDeltas(withStreamLoopGuard(capOutputTokens(models)), turnTiming.token),
				compactionShortCircuitFor(registry),
			),
			registry,
			settings: {
				...PI_HARNESS_SETTINGS,
				retry: { ...PI_HARNESS_SETTINGS.retry, baseDelayMs: retryBaseDelayMs },
			},
			...(object.env === undefined ? {} : { env: () => object.env }),
		},
		BACKGROUND_CONTEXT,
	)
	await interruptPiRequestsOnOpen(pi, BACKGROUND_CONTEXT, "sess_memory", () =>
		turnTiming.interruptOnOpen((op) => storage.fence().has(op)),
	)
	pi.resume()

	const backend = makePiHarnessBackend(
		{
			pi: () => Promise.resolve(pi),
			root: ({ agent }) => pi.root(BACKGROUND_CONTEXT, { agent }),
			submit: async (content, { operationId, ...options }) =>
				(await pi.root(BACKGROUND_CONTEXT)).submit(
					{ type: "input", content, requestId: operationId, ...options },
					BACKGROUND_CONTEXT,
				),
			wait: async (operationId, { signal }) => {
				const ctx =
					signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT)
				const record = await storage.submissionByRequest(ROOT_CONVERSATION_ID, operationId, ctx)
				const submission = record === undefined ? undefined : await pi.submission(record.id, ctx)
				return submission === undefined
					? { status: "unanswered", reason: "not_found" }
					: await submission.wait(ctx)
			},
			signal: (taskId, token, key, value) =>
				pi.signal(taskId, token, key, value, BACKGROUND_CONTEXT),
		},
		{
			isCancelled: (operationId) => storage.fence().has(operationId),
			markCancelled: (operationId) => {
				storage.fence().add(operationId)
			},
		},
		() => {
			throw new Error("The Pi session object was reset")
		},
		() => Promise.resolve(true),
		(provider) =>
			hasApiKey(provider) ? { ok: true } : checkCatalogProviderCredentials(provider, { env: {} }),
	)
	return {
		...backend,
		storage: shared,
		hasApiKey,
		turnTiming,
		...(object.reset === undefined ? {} : { reset: object.reset }),
		...(object.turnCalls === undefined ? {} : { turnCalls: object.turnCalls }),
		...(object.publishMcp === undefined ? {} : { publishMcp: object.publishMcp }),
		...(object.mcpToolOf === undefined ? {} : { mcpToolOf: object.mcpToolOf }),
		...(object.mcpErrors === undefined ? {} : { mcpErrors: object.mcpErrors }),
		...(object.model === undefined ? {} : { model: object.model }),
		close: () => pi.close(BACKGROUND_CONTEXT),
		retire: () => {
			storage.retire()
		},
	}
}
