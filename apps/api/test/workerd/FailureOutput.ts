import { afterAll, afterEach } from "vitest"
import { reportWorkerOutput, requestNotes, stackOutputs } from "./FailureTail.ts"

afterAll(requestNotes.watch())

const write = (message: string) => {
	process.stderr.write(message)
}

afterEach(({ task }) => {
	const failedTest = task.result?.state === "fail" ? task.name : undefined
	requestNotes.report(failedTest, write)
	reportWorkerOutput(stackOutputs, failedTest, write)
})
