import { CompactionTask, GenerationTask } from "@earendil-works/pi-durable"
import type { Harness } from "@earendil-works/pi-durable"
import type { Context } from "@earendil-works/chord/context"
import { logInfo } from "../Log.ts"

// Agents resumes Pi after its factory returns. A request saved at shutdown
// and a retry queued by an older release can otherwise send immediately.
/** Aborts checkpointed in-flight generation and compaction requests when opening a restored harness. */
export const interruptPiRequestsOnOpen = async (
	pi: Harness,
	context: Context,
	sessionId: string,
	beforeInterrupt: () => void,
) => {
	const { tasks } = await pi.inspect(context)
	const interrupted = new Set<Parameters<Harness["abortTask"]>[0]>()
	for (const { record } of tasks) {
		if (record.abortRequested || !("checkpoint" in record.state)) {
			continue
		}
		const checkpoint = record.state.checkpoint
		if (typeof checkpoint !== "object" || checkpoint === null || Array.isArray(checkpoint)) {
			continue
		}
		const phase = checkpoint.phase
		if (record.kind === GenerationTask.definition.name) {
			if (
				phase === "request" ||
				phase === "retry" ||
				(phase === "prepare" &&
					(checkpoint.overflow !== undefined ||
						(typeof checkpoint.attempt === "number" && checkpoint.attempt > 1)))
			) {
				interrupted.add(record.id)
			}
		}
		if (
			record.kind === CompactionTask.definition.name &&
			(phase === "summarize" || phase === "retry")
		) {
			if (record.owner !== undefined) {
				interrupted.add(record.owner)
			}
			interrupted.add(record.id)
		}
	}
	if (interrupted.size === 0) {
		return
	}
	beforeInterrupt()
	for (const taskId of interrupted) {
		await pi.abortTask(taskId, context)
	}
	logInfo("Pi stopped unfinished model requests on open", {
		session_id: sessionId,
		tasks: interrupted.size,
	})
}
