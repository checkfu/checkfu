import {
	historicalAgentSkills,
	appendSkillHistory,
	decodeAgentSkills,
} from "../src/Agent/AgentSkills.ts"
import { decodeAgentSubagents } from "../src/Agent/AgentSubagents.ts"
import { AUTOMATION_CAPACITY } from "../src/Automation/AutomationCapacity.id.ts"
import { AutomationArchived } from "../src/Automation/ArchiveAutomation.command.ts"
import { AutomationSlotReleased } from "../src/Automation/ReleaseAutomationSlot.command.ts"
import * as Explore from "@alchemy.run/domain/Explore"
import * as Layer from "effect/Layer"
import { SessionInputsUnresolved } from "../src/Automation/SessionInputs.external.ts"
import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { AutomationId, sessionIdOfNextRun } from "../src/Automation/Automation.id.ts"
import { isUsableAutomationSchedule, upcomingOccurrences } from "../src/Automation/Schedule.ts"
import { isUsableGraphText } from "../src/Automation/Graph.ts"
import {
	AutomationRuns,
	AutomationRunsApi,
	AutomationRunsHandlersLive,
} from "../src/AutomationRuns.model.ts"
import {
	decodeAgentTools,
	decodeMcpServerCredentials,
	decodeMcpServers,
} from "../src/Mcp/McpServers.ts"
import {
	decodeToolResult,
	isToolResultJson,
	toolResultImages,
	toolResultText,
} from "../src/Session/ReturnCustomToolResult.command.ts"
import { decodeSystemMessage } from "../src/Session/SendSystemMessage.command.ts"
import { addToolUseId, removeToolUseId } from "../src/Session/SessionTypes.ts"
import {
	RUNTIME_OWNERSHIP_STANDING,
	SESSION_SPEND_LIMIT_STANDING,
	SESSION_UPDATE_STANDING,
} from "./Sessions.verify.standing.ts"
import { PROOF_INSTANCES } from "./proof-instances.ts"

const story = Story.make(AutomationRuns, {
	layer: AutomationRunsHandlersLive.pipe(Layer.provide(SessionInputsUnresolved)),
})

it("recognizes a release witness only for the archived Automation's capacity owner", () => {
	const witness = AutomationRuns.sometimes["AnArchivedAutomationFreesItsSlot"]
	if (witness === undefined) {
		throw new Error("Missing slot release witness.")
	}
	const archived = AutomationId.make("auto_archived")
	const live = AutomationId.make("auto_live")
	const owner = "partition:owner"
	const other = "partition:other"
	const owned = {
		id: archived,
		state: { status: "archived", capacity_id: owner },
		events: [new AutomationArchived({ capacity_id: owner })],
	}
	const cotenant = {
		id: live,
		state: { status: "active", capacity_id: owner },
		events: [],
	}
	const capacity = (id: string, reserved: number, ...events: Array<AutomationSlotReleased>) => ({
		id,
		state: { reserved },
		events,
	})
	const released = new AutomationSlotReleased({ automation_id: archived })
	const wrongAutomation = new AutomationSlotReleased({ automation_id: live })
	const run = (...owners: Array<ReturnType<typeof capacity>>) =>
		witness({ Automation: [owned, cotenant], AutomationCapacity: owners } as never)

	expect(run(capacity(owner, 2), capacity(other, 0))).toBe(false)
	expect(run(capacity(owner, 1, wrongAutomation), capacity(other, 0))).toBe(false)
	expect(run(capacity(owner, 2), capacity(other, 0, released))).toBe(false)
	expect(run(capacity(owner, 1, released), capacity(other, 0))).toBe(true)

	const defaultOwner = {
		...owned,
		state: { status: "archived" },
		events: [new AutomationArchived()],
	}
	expect(
		witness({
			Automation: [defaultOwner],
			AutomationCapacity: [capacity(AUTOMATION_CAPACITY, 0, released)],
		} as never),
	).toBe(true)
})

const STANDING = {
	...RUNTIME_OWNERSHIP_STANDING,
	...SESSION_SPEND_LIMIT_STANDING,
	...SESSION_UPDATE_STANDING,
	"AdmitAutomation.AdmissionLeavesAgentAndEnvironmentUnchanged": "proved",
	"AdmitAutomation.AdmissionTakesOneSlotWithinTheLimit": "proved",
	"AdmitAutomation.AutomationDefaultsAreActiveAndBelongToItsWorkspace": "proved",
	"AdmitAutomation.PinnedVersionWithinAgentHead": "proved",
	"AdmitAutomation.AnAdmittedAutomationHasAUsableSchedule": "proved",
	"AdmitAutomation.AnAdmittedAutomationHasAUsableGraph": "proved",
	"Agent.ArchivedAgentStaysArchived": "proved",
	"Agent.ConfigurationIsStableWithinAVersion": "proved",
	"Agent.CreatedAgentNeverReturnsToUninitialized": "proved",
	"Agent.CreatedExactlyWhenVersioned": "proved",
	"Agent.StatusIsKnown": "proved",
	"Agent.HarnessIsNamed": "proved",
	"Agent.StoredSkillsFitInSession": "proved",
	"Agent.VersionChangesUseAnAvailableHarness": "proved",
	"Agent.VersionGrowsByOneOrNotAtAll": "proved",
	"Agent.WorkspaceImmutable": "proved",
	"Automation.AnUpdateLeavesRunsAlone": "proved",
	"Automation.ArchivedAutomationNeverFires": "proved",
	"Automation.ArchivedAutomationStaysArchived": "proved",
	"Automation.CreatedAutomationNeverReturnsToUninitialized": "proved",
	"Automation.EveryResumeStartsANewActivation": "proved",
	"Automation.FiredCarriesTheNewRun": "proved",
	"Automation.NothingRunsBeforeCreation": "proved",
	"Automation.OnlyAResumeOrAnUpdateStartsANewActivation": "proved",
	"Automation.OnlyCreationOrAnUpdateRevisesIt": "proved",
	"Automation.OnlyRunAndFireStartRuns": "proved",
	"Automation.OnlyUnpauseResumesAPausedAutomation": "proved",
	"Automation.ADefaultAgentIsAlwaysPinnedToAVersion": "proved",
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
	"Automation.AtMostOneRunIsReportedPerCommand": "proved",
	"Automation.RunsGrowByOneOrNotAtAll": "proved",
	"Automation.ScheduledFiringNeedsAnActiveAutomationAndALaterInstant": "proved",
	"Automation.StaleAlarmSuspensionLeavesStatus": "proved",
	"Automation.ScheduledInstantNeverGoesBack": "proved",
	"Automation.StatusIsKnown": "proved",
	"Automation.WorkspaceImmutable": "proved",
	"AutomationCapacity.ReservedSlotsStayWithinTheLimit": "proved",
	"AutomationCapacity.SlotsChangeOneAtATime": "proved",
	"CreateAgent.NewAgentKeepsItsDeclaredServers": "proved",
	"CreateAgent.NewAgentKeepsItsDeclaredTools": "proved",
	"CreateAgent.NewAgentKeepsItsDeclaredSkills": "proved",
	"CreateAgent.NewAgentKeepsItsMetadata": "proved",
	"CreateAgent.NewAgentStartsAtVersionOne": "proved",
	"Environment.ArchivedNeverReactivates": "proved",
	"Environment.ConfiguredExactlyWhenCreated": "proved",
	"Environment.RunnerKeyOnlyOnSelfHosted": "proved",
	"Environment.CreatedEnvironmentNeverReturnsToUninitialized": "proved",
	"Environment.CreatedExactlyWhenVersioned": "proved",
	"Environment.DeletedStaysDeleted": "proved",
	"Environment.StatusIsKnown": "proved",
	"Environment.UpdateKeepsWhatItDoesNotName": "proved",
	"Environment.AnUpdateAppliesOnlyAtTheExpectedVersion": "proved",
	"Environment.VersionGrowsByOneOrNotAtAll": "proved",
	"Environment.WorkspaceImmutable": "proved",
	"OpenAutomationSession.AnAutomationSessionOpensOnItsFirstTurnWithNothingQueued": "proved",
	"OpenAutomationSession.AnAutomationSessionPinsAVersionWithinTheAgentHead": "proved",
	"OpenAutomationSession.AnAutomationSessionRecordsItsAutomation": "proved",
	"OpenAutomationSession.FirstTurnAdmissionKeepsGivenCredentials": "proved",
	"OpenAutomationSession.OnlyActiveAgentAndEnvironmentOpenAnAutomationSession": "proved",
	"OpenAutomationSession.OpeningAnAutomationSessionLeavesAgentAndEnvironmentUnchanged": "proved",
	"Session.AContinuationKeepsTheTurn": "proved",
	"Session.ADeadlineAbandonsOnlyItsOwnSegment": "proved",
	"Session.AWorkerCommandRecordsOnlyForTheRunningTurn": "proved",
	"Session.AUserMessageWaitsForTheInitialMessages": "proved",
	"Session.APauseKeepsTheTurn": "proved",
	"Session.APausedTurnAskedWhatItWaitsOn": "proved",
	"Session.APausedTurnGoesOnOnceAnswered": "proved",
	"Session.APausedTurnHoldsNoModelRequest": "proved",
	"Session.APausedTurnIsNotAbandoned": "proved",
	"Session.APausedTurnTakesNoUserMessage": "proved",
	"Session.APausedTurnWaitsOnACall": "proved",
	"Session.AStopNamesTheUnansweredCalls": "proved",
	"Session.AbandonedTurnEnds": "proved",
	"Session.ATruncatedReplyKeepsItsStopReasonAndFlag": "proved",
	"Session.AgentMessageEndsTheTurn": "proved",
	"Session.AnEndedTurnStartsTheQueuedOne": "proved",
	"Session.AnInterruptEndsAPausedTurn": "proved",
	"Session.AUserInterruptMarksItsSettledTurn": "proved",
	"Session.AnInterruptedTurnIsNotPaused": "proved",
	"Session.AnInterruptedTurnNeitherWaitsNorGoesOn": "proved",
	"Session.AnInterruptedTurnStaysInterrupted": "proved",
	"Session.ArchivedSessionStaysArchived": "proved",
	"Session.AdmittedSessionStaysAdmitted": "proved",
	"Session.FencedAdmissionStaysClosed": "proved",
	"Session.FencingClosesAnUninitializedSessionBeforeItCanAdmit": "proved",
	"Session.IdleSessionStartsTheNextTurn": "proved",
	"Session.IdleTurnIsNonNegative": "proved",
	"Session.InitialMessagesAreBoundedAndOnlyBeforeTheFirstTurn": "proved",
	"Session.ModelRequestsStartedGrowsByAtMostOneWithinTurn": "proved",
	"Session.ModelRequestsStartedNeverDecreasesWithinTurn": "proved",
	"Session.ModelRequestsStartedNonNegative": "proved",
	"Session.OnlyAPauseMakesATurnWait": "proved",
	"Session.OnlyArchiveSessionSetsArchivedFlag": "proved",
	"Session.OnlySendUserMessageAddsPendingMessages": "proved",
	"Session.OnlyTheLastInitialMessageStartsTheTurn": "proved",
	"Session.OnlyTheNextInitialMessageCanAdvanceAdmission": "proved",
	"Session.OpenModelRequestClosedBeforeLeavingRunning": "proved",
	"Session.OpenModelRequestRequiresStartedCount": "proved",
	"Session.PendingUserMessagesGrowsByAtMostOneWithinTurn": "proved",
	"Session.PendingUserMessagesWithinBounds": "proved",
	"Session.RunningTurnIsPositive": "proved",
	"Session.StatusIdleCarriesEndedTurn": "proved",
	"Session.StatusRunningCarriesStartedTurn": "proved",
	"Session.TerminatedSessionStaysTerminated": "proved",
	"Session.TurnAdvancesByAtMostOne": "proved",
	"Session.TurnNeverDecreases": "proved",
	"Session.WorkspaceImmutable": "proved",
	"AutomationRuns.ReservedSlotsCoverLiveAutomations": "checked",
	"AutomationRuns.EveryRunReportMatchesItsFiring": "checked",
	"AutomationRuns.EveryFiredRunIsReported": "checked",
	"AutomationRuns.ReservedSlotsEqualLiveAutomations": "checked",
	"AutomationRuns.AStartedRunIsReported": "reached",
	"AutomationRuns.AFailedRunPausesTheAutomation": "reached",
	"AutomationRuns.AnArchivedAutomationFreesItsSlot": "reached",
} as const

const PROVED = Object.entries(STANDING)
	.filter(([, standing]) => standing === "proved")
	.map(([name]) => name)

describe("Automation runs Z3 formal verification", () => {
	it.live(
		"checks run reporting and capacity reclamation under delivery faults",
		() =>
			Effect.gen(function* () {
				const report = yield* Verify.model(AutomationRuns, {
					apis: [AutomationRunsApi],
					story,
					instances: PROOF_INSTANCES,
					depth: 3,
					faults: { redeliver: true, reorder: true, rerun: true },
					walks: { count: 200, length: 12 },
					opaque: [
						sessionIdOfNextRun,
						isUsableAutomationSchedule,
						isUsableGraphText,
						upcomingOccurrences,
						decodeMcpServers,
						decodeMcpServerCredentials,
						decodeAgentTools,
						decodeAgentSkills,
						decodeAgentSubagents,
						appendSkillHistory,
						historicalAgentSkills,
						addToolUseId,
						removeToolUseId,
						decodeSystemMessage,
						decodeToolResult,
						isToolResultJson,
						toolResultImages,
						toolResultText,
					],
					allow: { skipped: ["EnsureAutomationRunStarted"] },
					lock: "./AutomationRuns.verify.lock.json",
					require: { proved: PROVED },
				})
				yield* Effect.logInfo(Verify.render(report))
				expect(Object.fromEntries(report.rules.map((rule) => [rule.name, rule.standing]))).toEqual(
					STANDING,
				)
				expect(report.undone).toEqual([])
				expect(report.explored.followed.toSorted()).toEqual([
					"FreeAutomationSlot",
					"PrepareAutomationRunFixture",
					"StartAutomationRun",
				])
				expect(report.explored.skipped.map((skipped) => skipped.policy)).toEqual([
					"EnsureAutomationRunStarted",
				])
				expect(report.explored.complete).toBe(3)
				expect(report.explored.disagreements).toEqual([])
				expect(report.explored.agreement.compared).toBeGreaterThan(0)
				expect(report.explored.faults).toEqual({ redeliver: true, reorder: true, rerun: true })
				expect(report.unrun).toBeGreaterThan(0)
				// The explorer reaches failure under delivery faults. The Checkfu Automations
				// story separately replays the failed firing through the real policies.
				expect(
					report.explored.outcomes.some(
						(outcome) =>
							outcome.kind === "records" &&
							outcome.command === "RecordAutomationRunFailed" &&
							outcome.tag === "automation.run_failed" &&
							outcome.story !== undefined,
					),
				).toBe(true)
				const replayedScripts = new Set(
					report.runs
						.filter((run) => run.failure === undefined)
						.map((run) => Explore.script(run.story)),
				)
				const replayedOutcomes = report.explored.outcomes
					.filter(
						(outcome) =>
							outcome.kind === "records" &&
							outcome.story !== undefined &&
							replayedScripts.has(Explore.script(outcome.story)),
					)
					.map((outcome) => `${outcome.command} → ${outcome.tag}`)
				expect(replayedOutcomes).toContain("RecordAutomationRunStarted → automation.run_started")
			}).pipe(Effect.provide(NodeServices.layer)),
		1_200_000,
	)
})
