import { afterEach } from "vitest"
import { stackOutputs } from "./WorkerdStack.ts"

const TAIL_LINES = 500

afterEach(({ task }) => {
	if (task.result?.state === "fail") {
		for (const { stage, logs } of stackOutputs) {
			const lines = logs.join("").split(/\r?\n/)
			const tail = lines.slice(-TAIL_LINES).join("\n")
			process.stderr.write(
				`\n--- Worker output of stage ${stage} for failed test "${task.name}" (last ${Math.min(lines.length, TAIL_LINES)} of ${lines.length} lines) ---\n${tail}\n--- end of stage ${stage} ---\n`,
			)
		}
	}
	for (const output of stackOutputs) {
		if (!output.running) {
			stackOutputs.delete(output)
		}
	}
})
