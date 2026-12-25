import { readFile } from "node:fs/promises"
import { expect, it } from "vitest"

const read = (path: string) => readFile(new URL(`../../${path}`, import.meta.url), "utf8")

const TESTS = "apps/api/test/"

/** Every row of the failure table, with the test that proves it. */
const PROOF = {
	"Checkfu restarts during a turn": [
		"workerd/ScriptedRecoverySpend.workerd.ts",
		"seals the run after three crash recovery strikes within fifteen minutes",
	],
	"The model provider returns an error": [
		"workerd/PiSession.workerd.ts",
		"preserves a queued follow-up after a %s and recovers without duplicate replies",
	],
	"A tool call is cut off before its answer": [
		"McpTransport.test.ts",
		"tells the model an unconfirmed call to a tool marked idempotent may run again",
	],
	"The session's machine is lost": [
		"WorkspaceMachine.test.ts",
		"preserves evidence of a lost sandbox when restart cleanup succeeds after another failed open",
	],
	"A self-hosted runner stops sending heartbeats": [
		"WorkQueue.test.ts",
		"keeps a heartbeated lease and fails one whose heartbeats stop",
	],
	"Your webhook receiver is down": [
		"WebhookReceiver.test.ts",
		"sends an event six times over about five hours, always with the same id and body and a new signature",
	],
	"A new release is deployed during a turn": [
		"workerd/MixedVersions.workerd.ts",
		"recovers the same pending turn and settlement across both Worker version pairings",
	],
	"The event stream drops": [
		"workerd/PiSessionMachines.workerd.ts",
		"streams committed events over SSE as they happen, resumes from a cursor and ends on archive",
	],
	"A request's answer never arrives": [
		"Api.sessions.test.ts",
		"deduplicates retried user.message and user.interrupt events via client event id or Idempotency-Key after an unconfirmed send",
	],
} satisfies Readonly<Record<string, readonly [file: string, title: string]>>

it("backs every row of the failure page with a test that exists", async () => {
	const page = await read("apps/docs/concepts/failure-handling.mdx")
	const rows = page
		.split("\n")
		.filter((line) => line.startsWith("| "))
		.slice(2)
		.flatMap((line) => line.split("|")[1]?.trim() ?? [])
	expect(rows).toEqual(Object.keys(PROOF))
	for (const [file, title] of Object.values(PROOF)) {
		expect(await read(TESTS + file), title).toContain(title)
	}
})
