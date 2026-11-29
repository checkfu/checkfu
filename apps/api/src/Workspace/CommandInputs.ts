import * as Effect from "effect/Effect"
import {
	ARTIFACT_MOUNT_ROOT,
	FILE_MOUNT_ROOT,
	SKILL_MOUNT_ROOT,
} from "@checkfu/domain/Session/SessionResource"
import { packDirectories, unpackInto } from "./WorkspaceMachine.ts"
import type { StoredFiles } from "./WorkspaceMachine.ts"
import type { InSandbox } from "./SandboxMount.ts"

const roots = [FILE_MOUNT_ROOT, ARTIFACT_MOUNT_ROOT, SKILL_MOUNT_ROOT]

// Shell commands use snapshots of the admitted inputs. The authoritative mounts
// still check resource access and refuse writes; copies never change stored inputs.
export const commandInputs = (stored: StoredFiles, inMachine: InSandbox) => {
	let copied: { readonly turn: number; readonly incarnation: string } | undefined
	let copying: Promise<void> = Promise.resolve()
	return (turn: number, signal: AbortSignal): Promise<void> => {
		const next = copying.then(async () => {
			signal.throwIfAborted()
			await inMachine(
				(sandbox) =>
					Effect.gen(function* () {
						if (copied?.turn === turn && copied.incarnation === sandbox.incarnation) {
							return
						}
						const removed = yield* sandbox.exec(["rm", "-rf", "--", ...roots])
						if (removed.exitCode !== 0) {
							throw new Error("The command's input snapshots could not be refreshed.")
						}
						yield* Effect.promise(() =>
							unpackInto(sandbox, "/workspace", {
								chunks: packDirectories(stored, roots),
								compressed: false,
							}),
						)
						signal.throwIfAborted()
						copied = { turn, incarnation: sandbox.incarnation }
					}),
				signal,
				{ retainOutcome: true },
			)
			signal.throwIfAborted()
		})
		copying = next.catch(() => undefined)
		return next
	}
}
