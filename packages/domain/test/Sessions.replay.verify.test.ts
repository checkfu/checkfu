import {
	pinnedAgentSkills,
	appendSkillHistory,
	decodeAgentSkills,
} from "../src/Agent/AgentSkills.ts"
import { decodeAgentSubagents } from "../src/Agent/AgentSubagents.ts"
import { retainPublishedTurn } from "../src/Session/PublishedTurn.ts"
import * as Explore from "@alchemy.run/domain/Explore"
import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
	decodeAgentTools,
	decodeMcpServerCredentials,
	decodeMcpServers,
} from "../src/Mcp/McpServers.ts"
import { decodeMachineCredentials } from "../src/Session/MachineCredentials.ts"
import { Harness } from "../src/Session/Harness.external.ts"
import { OutputsSaver } from "../src/Session/OutputsSaver.external.ts"
import {
	decodeToolResult,
	isToolResultJson,
	toolResultImages,
	toolResultText,
} from "../src/Session/ReturnCustomToolResult.command.ts"
import { decodeSystemMessage } from "../src/Session/SendSystemMessage.command.ts"
import { addToolUseId, removeToolUseId } from "../src/Session/SessionTypes.ts"
import { Sessions, SessionsApi, SessionsHandlersLive } from "../src/Sessions.model.ts"
import {
	PROVED,
	REQUIRED_REPLAY_OUTCOMES,
	REQUIRED_REPLAY_RULES,
	STANDING,
} from "./Sessions.verify.standing.ts"

const story = Story.make(Sessions, {
	layer: SessionsHandlersLive,
	stub: [Harness, OutputsSaver],
})

describe("Sessions Z3 formal verification, replayed", () => {
	it.live(
		"replays representative depth-2 witnesses against the real in-memory model",
		() =>
			Effect.gen(function* () {
				const report = yield* Verify.model(Sessions, {
					apis: [SessionsApi],
					story,
					instances: 1,
					depth: 2,
					// Every first command, then as many two-command sequences as fit a hosted runner. The full
					// second level stopped fitting once Sessions could change their files and MCP servers: a
					// 3.5-hour run reached about 600,000 sequences without finishing it.
					budget: 400_000,
					allow: { truncated: true },
					faults: { redeliver: true, reorder: true, rerun: false },
					walks: { count: 0 },
					opaque: [
						decodeMcpServers,
						decodeMcpServerCredentials,
						decodeMachineCredentials,
						decodeAgentTools,
						decodeAgentSkills,
						decodeAgentSubagents,
						appendSkillHistory,
						pinnedAgentSkills,
						addToolUseId,
						removeToolUseId,
						decodeSystemMessage,
						decodeToolResult,
						isToolResultJson,
						toolResultImages,
						toolResultText,
						retainPublishedTurn,
					],
					require: { proved: PROVED },
				}).pipe(
					Effect.tapErrorTag("NotVerified", ({ report }) =>
						Effect.logError("Session replay verification details", {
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
				expect(report.explored.complete).toBeGreaterThanOrEqual(1)
				expect(report.unrun).toBe(0)
				const replayedScripts = new Set(
					report.runs
						.filter((run) => run.failure === undefined)
						.map((run) => Explore.script(run.story)),
				)
				const ruleWitnesses = new Map(report.rules.map((rule) => [rule.name, rule.story]))
				const outcomeWitnesses = new Map(
					report.explored.outcomes.map((outcome) => [
						`${outcome.aggregate === undefined ? "" : `${outcome.aggregate}.`}${outcome.command} ${outcome.kind === "records" ? "→" : "✗"} ${outcome.tag}`,
						outcome.story,
					]),
				)
				const missingRules = REQUIRED_REPLAY_RULES.filter((name) => {
					const witness = ruleWitnesses.get(name)
					return witness === undefined || !replayedScripts.has(Explore.script(witness))
				})
				const missingOutcomes = REQUIRED_REPLAY_OUTCOMES.filter((name) => {
					const witness = outcomeWitnesses.get(name)
					return witness === undefined || !replayedScripts.has(Explore.script(witness))
				})
				expect(missingRules).toEqual([])
				expect(missingOutcomes).toEqual([])
				expect(report.explored.disagreements).toEqual([])
				expect(report.explored.agreement.compared).toBeGreaterThan(0)
			}).pipe(Effect.provide(NodeServices.layer)),
		270 * 60_000,
	)
})
