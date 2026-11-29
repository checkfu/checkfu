import type { DurableObjectState } from "@alchemy.run/cloudflare"
import { nativeCommand, nativeHarness, translateCliResult } from "./NativeCli.ts"
import { failedHarnessTurn, interruptedTurn } from "./HarnessTurn.ts"
import type { PiTurnOutcome, PiTurnRequest } from "../Pi/PiTurn.ts"
import type { ExecOptions, ExecResult } from "../Sandbox/Sandboxes.ts"
import type { NativeModelGrant } from "./NativeModelEgress.ts"

type Storage = DurableObjectState["Service"]["raw"]["storage"]

export const nativeWorkspaceTurns = (
	storage: Storage,
	inMachine: (
		command: ReadonlyArray<string>,
		options: ExecOptions,
		signal: AbortSignal,
		turn: number,
	) => Promise<ExecResult>,
) => {
	const pending = new Map<string, Promise<PiTurnOutcome>>()
	const grantKey = "native-model-grant"
	const sessionKey = "native-cli-session"
	const run = (request: PiTurnRequest, signal: AbortSignal): Promise<PiTurnOutcome> => {
		const id = request.operationId
		const existing = pending.get(id)
		if (existing !== undefined) {
			return existing
		}
		const resultKey = `native-cli-operation:${id}`
		const stored = storage.kv.get<PiTurnOutcome | "started">(resultKey)
		if (stored === "started") {
			return Promise.resolve(
				failedHarnessTurn(
					"native_container_lost",
					"The native harness stopped before its result was recorded.",
				),
			)
		}
		if (stored !== undefined) {
			return Promise.resolve(stored)
		}
		if (signal.aborted) {
			return Promise.resolve(interruptedTurn)
		}
		if (!nativeHarness(request.harness)) {
			return Promise.resolve(
				failedHarnessTurn("unknown_harness", "A native harness is required.", true),
			)
		}
		const harness = request.harness
		const { command, options } = nativeCommand(request, storage.kv.get<string>(sessionKey))
		storage.transactionSync(() => {
			storage.kv.put(resultKey, "started")
			storage.kv.put<NativeModelGrant>(grantKey, {
				harness,
				model: request.modelId,
				turn: request.turn,
			})
		})
		const work = inMachine(command, { ...options, timeout: 540_000 }, signal, request.turn)
			.then(({ stdout, exitCode }) => {
				const { sessionId, outcome } = translateCliResult(stdout, exitCode)
				storage.transactionSync(() => {
					if (sessionId !== undefined) {
						storage.kv.put(sessionKey, sessionId)
					}
					storage.kv.put(resultKey, signal.aborted ? interruptedTurn : outcome)
				})
				return signal.aborted ? interruptedTurn : outcome
			})
			.catch(() => {
				const outcome = signal.aborted
					? interruptedTurn
					: failedHarnessTurn(
							"native_container_failed",
							"The native harness could not complete in the workspace container.",
						)
				storage.kv.put(resultKey, outcome)
				return outcome
			})
			.finally(() => {
				storage.kv.delete(grantKey)
				pending.delete(id)
			})
		pending.set(id, work)
		return work
	}
	return {
		// In-memory ownership disappears on eviction, so a stale grant cannot reach a provider.
		grant: () => (pending.size === 0 ? undefined : storage.kv.get<NativeModelGrant>(grantKey)),
		run,
	}
}
