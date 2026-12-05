import {
	pinnedAgentSkills,
	appendSkillHistory,
	decodeAgentSkills,
} from "../src/Agent/AgentSkills.ts"
import { removeRunFromPendingEntries } from "../src/Automation/AutomationRunLedger.ts"
import * as Domain from "@alchemy.run/domain"
import {
	decodeAgentTools,
	decodeMcpServerCredentials,
	decodeMcpServers,
} from "../src/Mcp/McpServers.ts"
import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { ArmAutomation, EnsureAutomationAlarm } from "../src/Automation/ArmAutomation.policy.ts"
import { sessionIdOfNextRun } from "../src/Automation/Automation.id.ts"
import { onceTime, upcomingOccurrences } from "../src/Automation/Schedule.ts"
import { Automations } from "../src/Automations.model.ts"

class AutomationsLifecycleApi extends Domain.Api("AutomationsLifecycleApi", {
	model: Automations,
	commands: [
		"CreateAutomation",
		"PauseAutomation",
		"ResumeAutomation",
		"ArchiveAutomation",
		"RunAutomation",
		"FireAutomation",
		"SuspendAutomation",
		"RouteAutomationRun",
		"RecordAutomationRunStarted",
		"RecordAutomationRunFailed",
	],
	views: ["AutomationView", "AutomationRunView"],
}) {}

const story = Story.make(Automations, {
	layer: Layer.merge(
		ArmAutomation.toLayer(Effect.succeed(() => Effect.void)),
		EnsureAutomationAlarm.toLayer(Effect.succeed(() => Effect.void)),
	),
})

const STANDING = {
	"Automation.StatusIsKnown": "proved",
	"Automation.NothingRunsBeforeCreation": "proved",
	"Automation.ReportedNeverExceedsRuns": "proved",
	"Automation.RoutedNeverExceedsRuns": "proved",
	"Automation.ARunIsRoutedOnceAndBeforeItIsReported": "proved",
	"Automation.ARoutedFailurePausesOnlyWhenUnrecoverableAtTheCurrentRevision": "proved",
	"Automation.RevisedExactlyWhenCreated": "proved",
	"Automation.CreatedAutomationNeverReturnsToUninitialized": "proved",
	"Automation.ArchivedAutomationStaysArchived": "proved",
	"Automation.ArchivedAutomationNeverFires": "proved",
	"Automation.OnlyUnpauseResumesAPausedAutomation": "proved",
	"Automation.RunsGrowByOneOrNotAtAll": "proved",
	"Automation.OnlyRunAndFireStartRuns": "proved",
	"Automation.ScheduledFiringNeedsAnActiveAutomationAndALaterInstant": "proved",
	"Automation.StaleAlarmSuspensionLeavesStatus": "proved",
	"Automation.OnlyAResumeOrAnUpdateStartsANewActivation": "proved",
	"Automation.EveryResumeStartsANewActivation": "proved",
	"Automation.ScheduledInstantNeverGoesBack": "proved",
	"Automation.FiredCarriesTheNewRun": "proved",
	"Automation.AtMostOneRunIsReportedPerCommand": "proved",
	"Automation.AFailedRunPausesOnlyAnActiveAutomation": "proved",
	"Automation.AFailedRunPausesOnlyWhenUnrecoverableAtTheCurrentRevision": "proved",
	"Automation.OnlyCreationOrAnUpdateRevisesIt": "proved",
	"Automation.AnUpdateLeavesRunsAlone": "proved",
	"Automations.AutomationViewMatchesAutomation": "checked",
	"Automations.RunLedgerHoldsEveryReportedRun": "checked",
	"Automations.AutomationViewRevisionMatchesAutomation": "checked",
	"Automations.AnAutomationFiresOnSchedule": "reached",
	"Automations.AnAutomationIsPaused": "reached",
	"Automations.AnAutomationIsArchived": "reached",
} as const

const lastUtcInstant = Date.parse("9999-12-31T23:59:59.999Z")

const onceWitness = {
	call: onceTime,
	integerRange: [0, lastUtcInstant],
	candidates: (observations: ReadonlyArray<number | bigint | boolean | string>) => {
		const instant = observations.find(
			(value) =>
				typeof value === "number" &&
				Number.isSafeInteger(value) &&
				value >= 0 &&
				value <= lastUtcInstant,
		)
		if (typeof instant !== "number") {
			return ["", "1970-01-01T00:00:00.001Z", "2030-01-01T00:00:00Z"]
		}
		if (instant === 0) {
			return ["", "1970-01-01T00:00:00Z"]
		}
		const canonical = new Date(instant).toISOString()
		const fraction = canonical.slice(20, 23).replace(/0+$/u, "")
		const shortest = canonical.slice(0, 19) + (fraction === "" ? "" : "." + fraction) + "Z"
		return shortest === canonical ? [canonical] : [canonical, shortest]
	},
} as const

const PROVED = Object.entries(STANDING)
	.filter(([, standing]) => standing === "proved")
	.map(([name]) => name)

describe("Automations Z3 formal verification", () => {
	it.live(
		"proves every Automation invariant and transition in Z3 against firings at any instant",
		() =>
			Effect.gen(function* () {
				const report = yield* Verify.model(Automations, {
					apis: [AutomationsLifecycleApi],
					story,
					instances: 1,
					walks: { count: 50 },
					allow: { skipped: ["ArmAutomation", "EnsureAutomationAlarm"] },
					opaque: [
						removeRunFromPendingEntries,
						sessionIdOfNextRun,
						onceTime,
						upcomingOccurrences,
						decodeMcpServers,
						decodeMcpServerCredentials,
						decodeAgentTools,
						decodeAgentSkills,
						appendSkillHistory,
						pinnedAgentSkills,
					],
					opaqueWitnesses: [onceWitness],
					lock: "./Automations.verify.lock.json",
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
				expect(report.explored.aside).toEqual([])
				expect(report.explored.skipped.map((skipped) => skipped.policy).toSorted()).toEqual([
					"ArmAutomation",
					"EnsureAutomationAlarm",
				])
				expect(report.explored.disagreements).toEqual([])
				expect(report.explored.agreement.compared).toBeGreaterThan(0)
			}).pipe(Effect.provide(NodeServices.layer)),
		600_000,
	)
})
