import type { DurableObjectState } from "@alchemy.run/cloudflare"
import * as Schema from "effect/Schema"
import { PiTurnRequest } from "../Pi/PiTurn.ts"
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
const isTurnRequest = Schema.is(PiTurnRequest)
const mismatch = () =>
	failedHarnessTurn("harness_mismatch", "The session is bound to a different harness.", true)

export const makeAlternateTurns = (
	storage: TurnStorage,
	fence: Pick<SqliteTurnFence, "isCancelled" | "markCancelled">,
	enterWorkspace: (turn: number) => Promise<boolean>,
	open: (request: AlternateTurnRequest) => Promise<HarnessTurnDriver>,
) => {
	const active = new Map<string, Promise<PiTurnOutcome>>()
	const controllers = new Map<string, AbortController>()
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
		if (value.harness !== "opencode" && value.harness !== "deepseek") {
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
	const finalize = (id: string, outcome: PiTurnOutcome) => {
		const result = receipt(id) ?? (fence.isCancelled(id) ? interruptedTurn : outcome)
		storage.kv.put(outcomeKey(id), result)
		return result
	}
	const run = async (input: PiTurnRequest): Promise<PiTurnOutcome> => {
		const id = input.operationId
		const existing = receipt(id)
		if (existing !== undefined) {
			return existing
		}
		if (fence.isCancelled(id)) {
			return finalize(id, interruptedTurn)
		}
		if (!admits(input)) {
			return mismatch()
		}
		const previous = active.get(id)
		if (previous !== undefined) {
			return previous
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
		const controller = new AbortController()
		controllers.set(id, controller)
		const work = (async () => {
			try {
				if (!(await enterWorkspace(pending.turn)) || fence.isCancelled(id)) {
					return finalize(id, interruptedTurn)
				}
				const engine = await getDriver(pending)
				if (fence.isCancelled(id)) {
					return finalize(id, interruptedTurn)
				}
				await engine.submit(pending)
				if (fence.isCancelled(id)) {
					await engine.abort(id)
					return finalize(id, interruptedTurn)
				}
				const outcome = await engine.settle(pending, controller.signal)
				return finalize(
					id,
					outcome ??
						failedHarnessTurn("missing_operation", "The harness lost the submitted operation."),
				)
			} catch (error) {
				if (fence.isCancelled(id)) {
					return finalize(id, interruptedTurn)
				}
				throw error
			} finally {
				active.delete(id)
				controllers.delete(id)
			}
		})()
		active.set(id, work)
		return work
	}
	return {
		harness,
		request,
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
				return Promise.resolve(finalize(id, interruptedTurn))
			}
			const pending = request(id)
			return pending === undefined ? Promise.resolve(null) : run(pending)
		},
		abort: async (id: string) => {
			if (receipt(id) !== undefined && !fence.isCancelled(id)) {
				return true
			}
			fence.markCancelled(id)
			controllers.get(id)?.abort()
			const pending = request(id)
			if (pending !== undefined) {
				await (await getDriver(pending)).abort(id)
			}
			finalize(id, interruptedTurn)
			return true
		},
		alarm: async () => {
			const id = storage.kv.get<string>("harness-last-operation")
			const pending = id === undefined ? undefined : request(id)
			if (pending !== undefined) {
				if (pending.harness === "deepseek") {
					await run(pending)
				} else {
					await (await getDriver(pending)).alarm()
				}
			}
		},
	}
}
