import { afterEach } from "vitest"
import { stackOutputs } from "./WorkerdStack.ts"
import { reportWorkerOutput } from "./FailureTail.ts"

afterEach(({ task }) => {
	reportWorkerOutput(
		stackOutputs,
		task.result?.state === "fail" ? task.name : undefined,
		(message) => {
			process.stderr.write(message)
		},
	)
})
