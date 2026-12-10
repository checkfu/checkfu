import { retainPublishedTurn } from "../src/Session/PublishedTurn.ts"
import {
	decodeToolResult,
	isToolResultJson,
	toolResultImages,
	toolResultText,
} from "../src/Session/ReturnCustomToolResult.command.ts"
import { decodeSystemMessage } from "../src/Session/SendSystemMessage.command.ts"
import * as Domain from "@alchemy.run/domain"
import * as Verify from "@alchemy.run/domain/Verify"
import {
	decodeAgentTools,
	decodeMcpServerCredentials,
	decodeMcpServers,
} from "../src/Mcp/McpServers.ts"
import { decodeMachineCredentials } from "../src/Session/MachineCredentials.ts"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { addToolUseId, removeToolUseId } from "../src/Session/SessionTypes.ts"
import { Sessions, SessionsApi } from "../src/Sessions.model.ts"
import { PROVED, SESSIONS_PROOF_DEADLINE_MS, STANDING } from "./Sessions.verify.standing.ts"
import { PROOF_INSTANCES } from "./proof-instances.ts"

const RERUN_WALKS = 100

// The spend stop the model-request path sends, explored beside the caller commands.
class SessionSpendStopApi extends Domain.Api("SessionSpendStopApi", {
	model: Sessions,
	commands: ["MarkSessionModelSpendBlocked"],
}) {}

describe("Sessions Z3 formal verification", () => {
	it.live(
		"proves every Session invariant and transition in Z3 and checks step reruns in seeded turn sequences",
		() =>
			Effect.gen(function* () {
				const report = yield* Verify.model(Sessions, {
					apis: [SessionsApi, SessionSpendStopApi],
					instances: PROOF_INSTANCES,
					// Replay exhausts depth two without step reruns. The longer walks exercise reruns.
					depth: 1,
					budget: 30_000,
					faults: { redeliver: true, reorder: true, rerun: true },
					walks: { count: RERUN_WALKS, seed: 1 },
					opaque: [
						decodeMcpServers,
						decodeMcpServerCredentials,
						decodeMachineCredentials,
						decodeAgentTools,
						addToolUseId,
						removeToolUseId,
						decodeSystemMessage,
						decodeToolResult,
						isToolResultJson,
						toolResultImages,
						toolResultText,
						retainPublishedTurn,
					],
					lock: "./Sessions.verify.lock.json",
					require: { proved: PROVED },
				}).pipe(
					Effect.tapErrorTag("NotVerified", ({ report }) =>
						Effect.logError("Session verification paths", {
							skipped: report.explored?.skipped,
							unread: report.explored?.unread,
						}),
					),
				)
				expect(Object.fromEntries(report.rules.map((rule) => [rule.name, rule.standing]))).toEqual(
					STANDING,
				)
				expect(report.undone).toEqual([])
				yield* Effect.logInfo(Verify.render(report))
				expect(report.explored.followed.toSorted()).toEqual([
					"EnsureTurnStopped",
					"SaveSessionOutputs",
					"StartTurn",
				])
				expect(report.explored.idle).toEqual([])
				expect(report.explored.sagas).toEqual(["RunTurn"])
				expect(report.explored.unstarted).toEqual([])
				expect(report.explored.skipped.map((skipped) => skipped.policy)).toEqual([])
				expect(report.explored.aside).toEqual([])
				expect(report.explored.truncated).toBe(false)
				expect(report.explored.complete).toBe(1)
				expect(report.explored.walks.count).toBe(RERUN_WALKS)
				expect(report.explored.walks.longest).toBeGreaterThanOrEqual(3)
				expect(report.explored.repeated).toContain(
					"Harness.runTurn, by RunTurn in its step run-harness-turn",
				)
				expect(report.explored.disagreements).toEqual([])
				expect(report.explored.agreement.compared).toBeGreaterThan(0)
			}).pipe(Effect.provide(NodeServices.layer)),
		SESSIONS_PROOF_DEADLINE_MS,
	)
})
