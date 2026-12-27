import { expect, it } from "vitest"
import { logFieldViolations } from "../src/CheckLogFields.ts"

it("flags inconsistent identity keys on log messages, annotations and object defaults", () => {
	expect(
		logFieldViolations(
			"example.ts",
			[
				'Effect.logWarning("failed", { sessionId, "run-ID": value })',
				'Effect.annotateLogs("requestId", requestId)',
				'Effect.annotateLogs(task, "traceID", trace)',
				"Effect.annotateLogs(task, { workspaceId: id })",
				"withObjectLogs(() => ({ automationRun_id: name }))",
			].join("\n"),
		),
	).toEqual([
		"example.ts:1 sessionId",
		"example.ts:1 run-ID",
		"example.ts:2 requestId",
		"example.ts:3 traceID",
		"example.ts:4 workspaceId",
		"example.ts:5 automationRun_id",
	])
})

it("ignores values, payloads and keys outside logs", () => {
	expect(
		logFieldViolations(
			"example.ts",
			`
		Effect.logWarning("sessionId", { session_id: sessionId, valid, payload: { runId } })
		Effect.annotateLogs("run_id", "sessionId")
		Effect.annotateLogs(task, "run_id", { sessionId })
		Effect.annotateLogs({ ...fields, trace_id })
		client.send({ workspaceId })
	`,
		),
	).toEqual([])
})
