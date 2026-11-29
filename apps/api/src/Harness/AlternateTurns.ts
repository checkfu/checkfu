import type { DurableObjectState } from "@alchemy.run/cloudflare"
import * as Schema from "effect/Schema"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { PiTurnRequest, turnOperationId } from "../Pi/PiTurn.ts"
import type { PiTurnOutcome } from "../Pi/PiTurn.ts"
import type { SqliteTurnFence } from "../Pi/TurnFence.ts"
import { failedHarnessTurn, interruptedTurn } from "./HarnessTurn.ts"
import type { AlternateHarness, HarnessTurnDriver } from "./HarnessTurn.ts"

const HARNESS = "checkfu-session-harness"
const requestKey = (id: string) => `harness-operation:${id}`
const outcomeKey = (id: string) => `harness-outcome:${id}`

type AlternateTurnRequest = PiTurnRequest & { readonly harness: AlternateHarness }
type DurableStorage = DurableObjectState["Service"]["raw"]["storage"]
type TurnStorage = Pick<DurableStorage, "transactionSync"> & {
	readonly kv: Pick<DurableStorage["kv"], "get" | "put">
}
type TurnCancellation = {
	readonly controller: AbortController
	submission?: Promise<void>
}
const isTurnRequest = Schema.is(PiTurnRequest)
const mismatch = () =>
	failedHarnessTurn("harness_mismatch", "The session is bound to a different harness.", true)

export const makeAlternateTurns = (
	storage: TurnStorage,
	fence: Pick<SqliteTurnFence, "isCancelled" | "markCancelled">,
	enterWorkspace: (turn: number) => Promise<boolean>,
	open: (request: AlternateTurnRequest) => Promise<HarnessTurnDriver>,
) => {
	const active = new Map<
		string,
		{ readonly outcome: Promise<PiTurnOutcome>; readonly cancellation: TurnCancellation }
	>()
	const aborting = new Map<string, Promise<boolean>>()
	let driver: Promise<HarnessTurnDriver> | undefined
	const getDriver = (request: AlternateTurnRequest) => {
		driver ??= open(request).catch((error: unknown) => {
			driver = undefined
			throw error
		})
		return driver
	}
	const harness = () => storage.kv.get<unknown>(HARNESS)
	const admits = (value: PiTurnRequest): value is AlternateTurnRequest => {
		const { harness: requested } = value
		if (requested === undefined || requested === "pi" || !AGENT_HARNESSES.includes(requested)) {
			return false
		}
		const selected = harness()
		return selected === undefined || selected === value.harness
	}
	const receipt = (id: string) => storage.kv.get<PiTurnOutcome>(outcomeKey(id))
	const storedRequest = (id: string) => storage.kv.get<unknown>(requestKey(id))
	const request = (id: string) => {
		const pending = storedRequest(id)
		return isTurnRequest(pending) && admits(pending) ? pending : undefined
	}
	const history = (input: PiTurnRequest) => {
		const exchanges: Array<{ user: string; assistant: string }> = []
		const unpublished = new Set(input.unpublishedOperationIds)
		for (let turn = input.turn - 1; turn >= Math.max(1, input.turn - 16); turn--) {
			const id = turnOperationId(turn)
			const prior = request(id)
			if (prior === undefined) {
				continue
			}
			const outcome = receipt(id)
			if (!unpublished.has(id) && outcome?.ok === true && !fence.isCancelled(id)) {
				exchanges.push({ user: prior.text, assistant: outcome.reply.text })
			}
			for (const omitted of prior.unpublishedOperationIds) {
				unpublished.add(omitted)
			}
		}
		return exchanges.reverse()
	}
	const finalize = (id: string, outcome: PiTurnOutcome) => {
		const result = receipt(id) ?? (fence.isCancelled(id) ? interruptedTurn : outcome)
		storage.kv.put(outcomeKey(id), result)
		return result
	}
	const abort = (id: string): Promise<boolean> => {
		if (receipt(id) !== undefined) {
			return Promise.resolve(true)
		}
		const previous = aborting.get(id)
		if (previous !== undefined) {
			return previous
		}
		fence.markCancelled(id)
		const cancellation = active.get(id)?.cancellation
		cancellation?.controller.abort()
		const stopping = (async () => {
			// A submission whose acknowledgement failed may still have been admitted.
			await cancellation?.submission?.catch(() => undefined)
			const pending = request(id)
			if (pending !== undefined) {
				await (await getDriver(pending)).abort(id)
			}
			finalize(id, interruptedTurn)
			return true
		})().finally(() => aborting.delete(id))
		aborting.set(id, stopping)
		return stopping
	}
	const cancelledOutcome = async (id: string): Promise<PiTurnOutcome> => {
		await abort(id)
		return interruptedTurn
	}
	const run = async (input: PiTurnRequest): Promise<PiTurnOutcome> => {
		const id = input.operationId
		const existing = receipt(id)
		if (existing !== undefined) {
			return existing
		}
		if (fence.isCancelled(id)) {
			return cancelledOutcome(id)
		}
		if (!admits(input)) {
			return mismatch()
		}
		const previous = active.get(id)
		if (previous !== undefined) {
			return previous.outcome
		}
		const stored = storedRequest(id)
		const pending = stored === undefined ? input : stored
		if (!isTurnRequest(pending) || !admits(pending) || pending.harness !== input.harness) {
			return mismatch()
		}
		storage.transactionSync(() => {
			storage.kv.put(HARNESS, input.harness)
			storage.kv.put(requestKey(id), pending)
			storage.kv.put("harness-last-operation", id)
		})
		const cancellation: TurnCancellation = { controller: new AbortController() }
		const { signal } = cancellation.controller
		const work = (async () => {
			try {
				const entered = await enterWorkspace(pending.turn)
				signal.throwIfAborted()
				if (!entered) {
					return finalize(id, interruptedTurn)
				}
				const engine = await getDriver(pending)
				signal.throwIfAborted()
				cancellation.submission = Promise.resolve().then(() => engine.submit(pending, signal))
				await cancellation.submission
				signal.throwIfAborted()
				const outcome = await engine.settle(pending, signal)
				signal.throwIfAborted()
				return finalize(
					id,
					outcome ??
						failedHarnessTurn("missing_operation", "The harness lost the submitted operation."),
				)
			} catch (error) {
				if (fence.isCancelled(id)) {
					return await cancelledOutcome(id)
				}
				throw error
			} finally {
				active.delete(id)
			}
		})()
		active.set(id, { outcome: work, cancellation })
		return work
	}
	return {
		harness,
		request,
		history,
		run,
		closeUnsubmitted: (id: string) => {
			if (storedRequest(id) !== undefined) {
				return false
			}
			fence.markCancelled(id)
			return true
		},
		recover: (id: string) => {
			const existing = receipt(id)
			if (existing !== undefined) {
				return Promise.resolve(existing)
			}
			if (fence.isCancelled(id)) {
				return cancelledOutcome(id)
			}
			const pending = request(id)
			return pending === undefined ? Promise.resolve(null) : run(pending)
		},
		abort,
		alarm: async () => {
			const id = storage.kv.get<string>("harness-last-operation")
			const pending = id === undefined ? undefined : request(id)
			if (pending !== undefined) {
				if (pending.harness === "opencode") {
					if (fence.isCancelled(pending.operationId)) {
						await abort(pending.operationId)
					}
					await (await getDriver(pending)).alarm()
				} else {
					await run(pending)
				}
			}
		},
	}
}
