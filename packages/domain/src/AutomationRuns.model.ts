import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Agent } from "./Agent/Agent.aggregate.ts"
import { CreateAgentDecision } from "./Agent/CreateAgent.decision.ts"
import { AdmitAutomationDecision } from "./Automation/AdmitAutomation.decision.ts"
import { Automation } from "./Automation/Automation.aggregate.ts"
import { AutomationCapacity } from "./Automation/AutomationCapacity.aggregate.ts"
import { capacityOf } from "./Automation/AutomationCapacity.id.ts"
import { makeAutomationRunExecution } from "./Automation/AutomationRunExecution.ts"
import { JudgmentUnresolved } from "./Automation/Judgment.external.ts"
import { AutomationRunView } from "./Automation/AutomationRunView.view.ts"
import { AutomationView } from "./Automation/AutomationView.view.ts"
import {
	FreeAutomationSlot,
	FreeAutomationSlotLive,
} from "./Automation/FreeAutomationSlot.policy.ts"
import { OpenAutomationSessionDecision } from "./Automation/OpenAutomationSession.decision.ts"
import { AutomationRunControl } from "./Automation/AutomationRunControl.aggregate.ts"
import { AutomationRunDelivery } from "./Automation/AutomationRunDelivery.aggregate.ts"
import { RecordAutomationRunFailedDecision } from "./Automation/RecordAutomationRunFailed.decision.ts"
import { PrepareFailedBranchRecoveryDecision } from "./Automation/PrepareFailedBranchRecovery.decision.ts"
import { RecoverFailedAutomationBranchDecision } from "./Automation/RecoverFailedAutomationBranch.decision.ts"
import { RecoverFailedAutomationRunDecision } from "./Automation/RecoverFailedAutomationRun.decision.ts"
import { RecordAutomationRunStartedDecision } from "./Automation/RecordAutomationRunStarted.decision.ts"
import { RouteAutomationRunDecision } from "./Automation/RouteAutomationRun.decision.ts"
import { WorkflowForkBranch } from "./Automation/WorkflowForkBranch.aggregate.ts"
import { AutomationRunSetup } from "./AutomationRuns/AutomationRunSetup.aggregate.ts"
import {
	PrepareAutomationRunFixture,
	PrepareAutomationRunFixtureLive,
} from "./AutomationRuns/PrepareAutomationRunFixture.policy.ts"
import {
	ensureAutomationRunStarted,
	EnsureAutomationRunStarted,
	StartAutomationRun,
} from "./Automation/StartAutomationRun.ts"
import { Environment } from "./Environment/Environment.aggregate.ts"
import { Session } from "./Session/Session.aggregate.ts"

export class AutomationRuns extends Domain.Model("AutomationRuns", {
	aggregates: [
		AutomationRunSetup,
		Agent,
		Environment,
		Session,
		Automation,
		AutomationCapacity,
		AutomationRunControl,
		AutomationRunDelivery,
		WorkflowForkBranch,
	],
	decisions: [
		CreateAgentDecision,
		AdmitAutomationDecision,
		OpenAutomationSessionDecision,
		RouteAutomationRunDecision,
		RecordAutomationRunStartedDecision,
		RecordAutomationRunFailedDecision,
		PrepareFailedBranchRecoveryDecision,
		RecoverFailedAutomationBranchDecision,
		RecoverFailedAutomationRunDecision,
	],
	views: [AutomationView, AutomationRunView],
	policies: [
		PrepareAutomationRunFixture,
		StartAutomationRun,
		EnsureAutomationRunStarted,
		FreeAutomationSlot,
	],
	invariants: {
		EveryRunReportMatchesItsFiring: (m) =>
			m.Automation.every((automation) =>
				automation.events.every((report) => {
					if (
						report._tag !== "automation.run_started" &&
						report._tag !== "automation.run_failed" &&
						report._tag !== "automation.run_skipped" &&
						report._tag !== "automation.run_completed" &&
						report._tag !== "automation.run_cancelled"
					) {
						return true
					}
					return automation.events.some(
						(fired) =>
							fired._tag === "automation.fired" &&
							fired.run === report.run &&
							fired.trigger === report.trigger &&
							fired.scheduled_at === report.scheduled_at &&
							(report._tag !== "automation.run_started" || report.session_id === fired.session_id),
					)
				}),
			),
		ReservedSlotsCoverLiveAutomations: (m) => {
			const live = m.Automation.filter((a) =>
				[a.state.status === "active", a.state.status === "paused"].some((ok) => ok),
			)
			return [
				live.every((automation) =>
					m.AutomationCapacity.some((capacity) => capacity.id === capacityOf(automation.state)),
				),
				m.AutomationCapacity.every(
					(capacity) =>
						capacity.state.reserved >=
						live.filter((automation) => capacity.id === capacityOf(automation.state)).length,
				),
			].every((ok) => ok)
		},
	},
	eventually: {
		EveryFiredRunIsReported: (m) =>
			m.Automation.every((a) => {
				const ledger = m.AutomationRunView.find((v) => v.id === a.id)
				return [
					a.state.reported === a.state.runs,
					(ledger === undefined ? 0 : ledger.state.recorded) === a.state.reported,
				].every((ok) => ok)
			}),
		ReservedSlotsEqualLiveAutomations: (m) => {
			const live = m.Automation.filter((a) =>
				[a.state.status === "active", a.state.status === "paused"].some((ok) => ok),
			)
			return [
				live.every((automation) =>
					m.AutomationCapacity.some((capacity) => capacity.id === capacityOf(automation.state)),
				),
				m.AutomationCapacity.every(
					(capacity) =>
						capacity.state.reserved ===
						live.filter((automation) => capacity.id === capacityOf(automation.state)).length,
				),
			].every((ok) => ok)
		},
	},
	sometimes: {
		AStartedRunIsReported: (m) =>
			m.Automation.some((automation) =>
				automation.events.some(
					(report) =>
						report._tag === "automation.run_started" &&
						m.Session.some(
							(session) =>
								session.id === report.session_id &&
								session.events.some(
									(created) =>
										created._tag === "session.created" && created.automation_id === automation.id,
								),
						),
				),
			),
		AFailedRunPausesTheAutomation: (m) =>
			m.Automation.some((automation) =>
				automation.events.some((report, index) => {
					const next = automation.events[index + 1]
					return (
						report._tag === "automation.run_failed" &&
						next?._tag === "automation.paused" &&
						next.reason === report.error.type
					)
				}),
			),
		AnArchivedAutomationFreesItsSlot: (m) =>
			m.Automation.some(
				(automation) =>
					automation.events.some((event) => event._tag === "automation.archived") &&
					m.AutomationCapacity.some(
						(capacity) =>
							capacity.id === capacityOf(automation.state) &&
							capacity.events.some(
								(event) =>
									event._tag === "automation_slot.released" &&
									event.automation_id === automation.id,
							),
					),
			),
	},
}) {}

export class AutomationRunsApi extends Domain.Api("AutomationRunsApi", {
	model: AutomationRuns,
	commands: ["PrepareAutomationRun", "RunAutomation", "ArchiveAgent", "ArchiveAutomation"],
	views: ["AutomationView", "AutomationRunView"],
}) {}

const startAutomationRun = Effect.map(
	makeAutomationRunExecution(JudgmentUnresolved),
	(execution) => execution.execute,
)

export const AutomationRunsHandlersLive = Layer.mergeAll(
	PrepareAutomationRunFixtureLive,
	StartAutomationRun.toLayer(startAutomationRun),
	EnsureAutomationRunStarted.toLayer(ensureAutomationRunStarted(startAutomationRun)),
	FreeAutomationSlotLive,
)
