import {
	pinnedAgentSkills,
	appendSkillHistory,
	decodeAgentSkills,
} from "../src/Agent/AgentSkills.ts"
import { decodeAgentSubagents } from "../src/Agent/AgentSubagents.ts"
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
import { upcomingOccurrences } from "../src/Automation/Schedule.ts"
import { Automations } from "../src/Automations.model.ts"
import { PROOF_INSTANCES, proofTimeout } from "./proof-instances.ts"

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
	"Automation.AFollowUpAwaitingItsReceiptHasNotFired": "proved",
	"RouteAutomationRun.ARunIsRoutedOnceAndBeforeItIsReported": "proved",
	"RouteAutomationRun.ARoutedRunIsSettledOrClaimed": "proved",
	"RouteAutomationRun.ARoutedFailurePausesOnlyWhenUnrecoverableAtTheCurrentRevision": "proved",
	"RecordAutomationRunStarted.OnlyAPendingRunStarts": "proved",
	"RecordAutomationRunStarted.AStartedRunIsSettled": "proved",
	"RecordAutomationRunFailed.OnlyAPendingRunFails": "proved",
	"RecordAutomationRunFailed.AFailedRunIsSettled": "proved",
	"RecordAutomationRunFailed.AFailedRunPausesOnlyAnActiveAutomation": "proved",
	"RecordAutomationRunFailed.AFailedRunPausesOnlyWhenUnrecoverableAtTheCurrentRevision": "proved",
	"PrepareFailedBranchRecovery.OnlyAnUnsealedOwnedDeliveryCanPrepareItsFailedBranch": "proved",
	"PrepareFailedBranchRecovery.ThePreparationRecordsTheSelectedReceipt": "proved",
	"RecoverFailedAutomationRun.OnlyTheWorkspaceCanRecoverItsSettledRun": "proved",
	"RecoverFailedAutomationRun.AFiringAndItsSourceRecoveryClaimCommitTogether": "proved",
	"RecoverFailedAutomationBranch.OnlyTheWorkspaceCanRecoverItsUnsealedPreparedBranch": "proved",
	"RecoverFailedAutomationBranch.ARecoveryUsesExactlyThePreparedBranch": "proved",
	"RecoverFailedAutomationBranch.TheBranchFiringAndItsSourceRecoveryClaimCommitTogether": "proved",
	"WorkflowForkBranch.ASettledBranchKeepsItsExit": "proved",
	"AutomationRunControl.ResolutionNamesAnOpenedWait": "proved",
	"AutomationRunControl.ClosedRunsHaveNoActiveWait": "proved",
	"AutomationRunControl.AcceptedCancellationClosesAsCancelled": "proved",
	"AutomationRunControl.OnlyAnOpenWaitCanBeResolved": "proved",
	"AutomationRunControl.AnOpenWaitCannotBeReplaced": "proved",
	"AutomationRunControl.ASettledReportStaysSettled": "proved",
	"AutomationRunDelivery.AQueuedRecoveryStaysLinked": "proved",
	"AutomationRunDelivery.APreparedBranchStaysPrepared": "proved",
	"AutomationRunDelivery.SealedRunDeliveryStaysSealed": "proved",
	"AutomationRunDelivery.OnlyAnUnchangedRecoveryAllowsDeliverySealing": "proved",
	"AutomationRunDelivery.OnlyAnUnsealedDeliveryCanGainARecovery": "proved",
	"AutomationRunControl.AClosedRunRemainsClosed": "proved",
	"AutomationRunControl.AcceptedCancellationRemainsRequested": "proved",
	"AutomationRunControl.StepsOnlyAppend": "proved",
	"AutomationRunControl.ClosedRunsKeepTheirRecordedStepCount": "proved",
	"AutomationRunControl.ClosedRunsKeepTheirDelegation": "proved",
	"AutomationRunControl.AChildReleaseMatchesTheActiveDelegation": "proved",
	"Automation.RevisedExactlyWhenCreated": "proved",
	"Automation.CreatedAutomationNeverReturnsToUninitialized": "proved",
	"Automation.ArchivedAutomationStaysArchived": "proved",
	"Automation.ArchivedAutomationNeverFires": "proved",
	"Automation.OnlyUnpauseResumesAPausedAutomation": "proved",
	"Automation.ADefaultAgentIsAlwaysPinnedToAVersion": "proved",
	"Automation.RunsGrowByOneOrNotAtAll": "proved",
	"Automation.OnlyRunAndFireStartRuns": "proved",
	"Automation.ScheduledFiringNeedsAnActiveAutomationAndALaterInstant": "proved",
	"Automation.StaleAlarmSuspensionLeavesStatus": "proved",
	"Automation.OnlyAResumeOrAnUpdateStartsANewActivation": "proved",
	"Automation.EveryResumeStartsANewActivation": "proved",
	"Automation.ScheduledInstantNeverGoesBack": "proved",
	"Automation.FiredCarriesTheNewRun": "proved",
	"Automation.AtMostOneRunIsReportedPerCommand": "proved",
	"Automation.OnlyCreationOrAnUpdateRevisesIt": "proved",
	"Automation.AnUpdateLeavesRunsAlone": "proved",
	"Automation.WorkspaceImmutable": "proved",
	"Automations.AutomationViewMatchesAutomation": "checked",
	"Automations.RunLedgerHoldsEveryReportedRun": "checked",
	"Automations.AutomationViewRevisionMatchesAutomation": "checked",
	"Automations.AnAutomationFiresOnSchedule": "reached",
	"Automations.AnAutomationIsPaused": "reached",
	"Automations.AnAutomationIsArchived": "reached",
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
					instances: PROOF_INSTANCES,
					walks: { count: 50 },
					allow: { skipped: ["ArmAutomation", "EnsureAutomationAlarm"] },
					opaque: [
						sessionIdOfNextRun,
						upcomingOccurrences,
						decodeMcpServers,
						decodeMcpServerCredentials,
						decodeAgentTools,
						decodeAgentSkills,
						decodeAgentSubagents,
						appendSkillHistory,
						pinnedAgentSkills,
					],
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
		proofTimeout(600_000),
	)
})
