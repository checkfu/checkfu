import {
	pinnedAgentSkills,
	appendSkillHistory,
	decodeAgentSkills,
} from "../src/Agent/AgentSkills.ts"
import { decodeAgentSubagents } from "../src/Agent/AgentSubagents.ts"
import { Story } from "@alchemy.run/domain/Story"
import {
	decodeAgentTools,
	decodeMcpServerCredentials,
	decodeMcpServers,
} from "../src/Mcp/McpServers.ts"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { Agents, AgentsApi } from "../src/Agents.model.ts"

const story = Story.make(Agents)

const STANDING = {
	"Agent.StatusIsKnown": "proved",
	"Agent.HarnessIsNamed": "proved",
	"Agent.StoredSkillsFitInSession": "proved",
	"Agent.VersionChangesUseAnAvailableHarness": "proved",
	"Agent.CreatedExactlyWhenVersioned": "proved",
	"Agent.ConfigurationIsStableWithinAVersion": "proved",
	"Agent.CreatedAgentNeverReturnsToUninitialized": "proved",
	"Agent.ArchivedAgentStaysArchived": "proved",
	"Agent.VersionGrowsByOneOrNotAtAll": "proved",
	"Agent.WorkspaceImmutable": "proved",
	"CreateAgent.NewAgentKeepsItsDeclaredServers": "proved",
	"CreateAgent.NewAgentKeepsItsMetadata": "proved",
	"CreateAgent.NewAgentKeepsItsDeclaredTools": "proved",
	"CreateAgent.NewAgentKeepsItsDeclaredSkills": "proved",
	"CreateAgent.NewAgentStartsAtVersionOne": "proved",
	"UpdateAgent.AnExpectedVersionIsTheHeadVersion": "proved",
	"UpdateAgent.ChangeMintsNextVersionOrNoOps": "proved",
	"UpdateAgent.UnchangedConfigMintsNothing": "proved",
	"Agents.AgentViewMatchesAgent": "checked",
	"Agents.EveryVersionIsRecordedByNumber": "checked",
	"Agents.EveryRecordedVersionBelongsToItsAgent": "checked",
	"Agents.AnAgentIsUpdated": "reached",
	"Agents.AnAgentIsArchived": "reached",
} as const

const PROVED = Object.entries(STANDING)
	.filter(([, standing]) => standing === "proved")
	.map(([name]) => name)

describe("Agents Z3 formal verification", () => {
	it.live(
		"proves every Agent invariant, transition, decision, and relation in Z3",
		() =>
			Effect.gen(function* () {
				const report = yield* Verify.model(Agents, {
					apis: [AgentsApi],
					story,
					walks: { count: 50 },
					opaque: [
						decodeMcpServers,
						decodeMcpServerCredentials,
						decodeAgentTools,
						decodeAgentSkills,
						decodeAgentSubagents,
						appendSkillHistory,
						pinnedAgentSkills,
					],
					lock: "./Agents.verify.lock.json",
					require: { proved: PROVED },
				})
				expect(Object.fromEntries(report.rules.map((rule) => [rule.name, rule.standing]))).toEqual(
					STANDING,
				)
				expect(report.undone).toEqual([])
				yield* Effect.logInfo(Verify.render(report))
				expect(report.explored.followed).toEqual([])
				expect(report.explored.idle).toEqual([])
				expect(report.explored.sagas).toEqual([])
				expect(report.explored.unstarted).toEqual([])
				expect(report.explored.skipped.map((skipped) => skipped.policy)).toEqual([])
				expect(report.explored.aside).toEqual([])
				expect(report.explored.disagreements).toEqual([])
				expect(report.explored.agreement.compared).toBeGreaterThan(0)
			}).pipe(Effect.provide(NodeServices.layer)),
		600_000,
	)
})
