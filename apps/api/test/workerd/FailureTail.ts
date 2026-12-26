import { makeRequestNotes } from "./RequestNotes.ts"

export const FAILURE_TAIL_BYTES = 64 * 1024
const TAIL_LINES = 500

export interface WorkerOutput {
	readonly stage: string
	readonly logs: ReadonlyArray<string>
	running: boolean
	url?: string
}

// A test that fails prints the output of every stack it used: see FailureOutput.ts.
export const stackOutputs = new Set<WorkerOutput>()
export const requestNotes = makeRequestNotes(stackOutputs)

const displayedTail = (logs: ReadonlyArray<string>) => {
	let total = 1
	for (const chunk of logs) {
		for (
			let newline = chunk.indexOf("\n");
			newline !== -1;
			newline = chunk.indexOf("\n", newline + 1)
		) {
			total += 1
		}
	}
	const chunks: Array<string> = []
	let remaining = FAILURE_TAIL_BYTES
	let hasEarlierText = false
	for (let index = logs.length - 1; index >= 0; index -= 1) {
		const chunk = logs[index] ?? ""
		if (chunk.length === 0) {
			continue
		}
		if (chunk.length > remaining) {
			if (remaining > 0) {
				chunks.push(chunk.slice(-remaining))
			}
			hasEarlierText = true
			break
		}
		chunks.push(chunk)
		remaining -= chunk.length
	}
	let sample = chunks.reverse().join("")
	if (hasEarlierText && /^[\uDC00-\uDFFF]/u.test(sample)) {
		sample = sample.slice(1)
	}
	const lines = sample.split(/\r?\n/u).slice(-TAIL_LINES)
	const bytes = new TextEncoder().encode(lines.join("\n"))
	let start = Math.max(0, bytes.length - FAILURE_TAIL_BYTES)
	while (((bytes[start] ?? 0) & 0xc0) === 0x80) {
		start += 1
	}
	const truncated = start > 0 || hasEarlierText
	const tail = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(start))
	return {
		text: tail,
		shown: tail.split("\n").length,
		total,
		truncated,
	}
}

export const reportWorkerOutput = (
	outputs: Set<WorkerOutput>,
	failedTest: string | undefined,
	write: (message: string) => void,
) => {
	for (const output of outputs) {
		const { stage, logs, running } = output
		if (failedTest !== undefined) {
			const { text, shown, total, truncated } = displayedTail(logs)
			write(
				`\n--- Worker output of stage ${stage} for failed test "${failedTest}" (last ${shown} of ${total} lines) ---\n${truncated ? "[output truncated]\n" : ""}${text}\n--- end of stage ${stage} ---\n`,
			)
		}
		if (!running) {
			outputs.delete(output)
		}
	}
}
