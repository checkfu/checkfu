import { afterEach } from "vitest"
import { reportWorkerOutput, stackOutputs } from "./FailureTail.ts"

afterEach(({ task }) => {
	reportWorkerOutput(
		stackOutputs,
		task.result?.state === "fail" ? task.name : undefined,
		(message) => {
			process.stderr.write(message)
		},
	)
})
