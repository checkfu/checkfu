import type { DeliverPlatformPage } from "./PlatformDispatch.ts"
import type {
	AutomationDelivery,
	AutomationId,
	PlatformAutomationOrigin,
} from "@checkfu/domain/Automation"
import type { AutomationRunStep, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import type { PollRearm, PollTickInput } from "./AutomationPolling.ts"
import type {
	BatchDoneItems,
	StoredRunRecoverySource,
	StoredRunTrigger,
} from "./AutomationRunRecords.ts"
import type { AutomationRunMeta, AutomationRunSettlement } from "./AutomationStore.ts"
import * as Effect from "effect/Effect"

export const AUTOMATION_AT_CAPACITY = "This automation has too many unfinished runs."

export interface StartAutomationRunInput {
	readonly automation_id: AutomationId
	readonly workspace_id: WorkspaceId
	readonly trigger_type: "manual" | "schedule" | "webhook" | "poll" | "mcp" | "platform" | "replay"
	readonly trigger_payload?: unknown
	readonly delivery?: AutomationDelivery
	readonly run_id?: string
	readonly slot_id?: string | null
	/**
	 * The schedule slot a scheduled run is for. A slot starts at most one run: a second start for
	 * the same slot returns `duplicate`.
	 */
	readonly scheduled_at?: number
	/** The published revision that supplied the trigger or validated run inputs. */
	readonly expectedRevision?: number
	readonly resume_from_run_id?: string
	readonly start_node?: string
	readonly done_items?: BatchDoneItems
	readonly platformAttempt?: string
	readonly platform_origin?: PlatformAutomationOrigin
}

/** What a run started by another run, or in place of one, carries beside its input. */
export interface StartRunInternalExtra {
	readonly rerun_of?: number
	readonly parent_run_id?: string
	readonly parent_wait_id?: string
	readonly parent_fork_node?: string
	readonly parent_branch_name?: string
	readonly parent_join_kind?: "child" | "parallel" | "each_child"
	readonly ancestors?: ReadonlyArray<string>
	readonly parent_budget_run_id?: string
	readonly recovery?: StoredRunRecoverySource
	readonly priorSteps?: ReadonlyArray<AutomationRunStep>
	/** The run whose settings and steps this one takes instead of the Automation's current ones. */
	readonly source?: { readonly trigger: StoredRunTrigger; readonly graphJson: string }
	readonly scheduled_at?: number | null
}

/** Named by the published type of `makeAutomationRunExecutor`. @public */
export interface PlatformEventInput {
	readonly workspaceId: WorkspaceId
	readonly eventId: string
	readonly eventType: string
	readonly resourceId: string
	readonly resourceType: string
	readonly occurredAt: number
	readonly originSessionId?: string
	readonly originTurn?: number
	readonly originRunId?: string
	readonly automationId?: string
}

export interface RecoverableStepCandidate {
	readonly node: string
	readonly position: number
	readonly branch?: {
		readonly branch_id: string
		readonly node: string
		readonly position: number
	}
}

export type StartAutomationRunResult =
	| { readonly status: "started"; readonly run_id: string; readonly run_number: number }
	| { readonly status: "not_found" }
	| { readonly status: "archived" }
	| { readonly status: "paused" }
	/** `deleting` tells a workspace that never starts new work again from one that can be resumed. */
	| { readonly status: "workspace_paused"; readonly deleting: boolean }
	| { readonly status: "at_capacity"; readonly retry_at_ms: number }
	/** The slot needs another attempt after a concurrent admission or revision change. */
	| { readonly status: "starting"; readonly retry_at_ms: number; readonly revisionChanged?: true }
	| { readonly status: "duplicate"; readonly run_id: string }

/**
 * Starts the run of an incoming event. A copy that overlaps the first delivery asks again, for up to
 * five seconds, until that one has made the run. The event's source may be revoked while a copy
 * waits, so each further try first asks whether it is still bound.
 */
export const startEventRun = <E, R>(
	start: Effect.Effect<StartAutomationRunResult, E, R>,
	bound: Effect.Effect<boolean, E, R>,
): Effect.Effect<StartAutomationRunResult, E, R> => {
	const again = Effect.flatMap(bound, (isBound) =>
		isBound ? start : Effect.succeed({ status: "not_found" as const }),
	)
	return Effect.filterOrElse(
		start,
		({ status }) => status !== "starting",
		() =>
			Effect.repeat(Effect.delay(again, "250 millis"), {
				while: ({ status }) => status === "starting",
				times: 19,
			}),
	)
}

export interface AutomationRunExecutorService {
	readonly startRun: (input: StartAutomationRunInput) => Effect.Effect<StartAutomationRunResult>
	readonly fireMcpEvent: (input: {
		readonly receipt_id: string
		readonly subscription_id: string
		readonly automation_id: AutomationId
		readonly workspace_id: WorkspaceId
		readonly delivery_digest: string
		readonly delivery: AutomationDelivery
	}) => Effect.Effect<
		| { readonly status: "fired"; readonly run_id: string | null }
		| { readonly status: "not_found" }
		| { readonly status: "conflict" }
		| { readonly status: "at_capacity"; readonly retry_at_ms: number }
		| { readonly status: "starting"; readonly retry_at_ms: number }
	>
	readonly resolveWait: (input: {
		readonly run_id: string
		readonly wait_id?: string
		readonly payload: unknown
	}) => Effect.Effect<{ readonly resolved: boolean }>
	readonly resumeAfterWait: (input: {
		readonly runId: string
		readonly waitId: string
		readonly resolution: string
		readonly timedOut: boolean
	}) => Effect.Effect<void>
	readonly resumeInterruptedRun: (input: { readonly runId: string }) => Effect.Effect<void>
	/** Settles a run its recovery strikes failed: its slot, listing, event and parent. */
	readonly settleExhaustedRun: (input: { readonly runId: string }) => Effect.Effect<void>
	/** Tells the others that a run waits, if it still does; safe to repeat. */
	readonly announceWait: (input: { readonly runId: string }) => Effect.Effect<void>
	/** Tells the others what an ended run still owes them; each part is safe to repeat. */
	readonly settleRun: (input: {
		readonly runId: string
		readonly settlement: AutomationRunSettlement
	}) => Effect.Effect<void>
	/**
	 * Drives one piece of a run inside its run object's alarm, from the run as the object read it.
	 * A piece the recovery tick drives takes up an action a cut drive left in flight.
	 */
	readonly drivePiece: (input: {
		readonly runId: string
		readonly meta: AutomationRunMeta
		readonly recovering: boolean
	}) => Effect.Effect<void>
	/** Whether the run stands cancelled, by this request or by whatever ended it before. */
	readonly requestCancel: (runId: string) => Effect.Effect<{ readonly cancelled: boolean }>
	/** Erases an automation's record and every step output its runs stored, and refuses a later output. */
	readonly eraseAutomation: (automationId: string, workspaceId: WorkspaceId) => Effect.Effect<void>
	/** Erases a run's record, and that of every branch it opened. */
	readonly eraseRun: (runId: string) => Effect.Effect<void>
	readonly recoverRun: (input: {
		readonly automation_id: AutomationId
		readonly workspace_id: WorkspaceId
		readonly run_id: string
		readonly branch_id?: string
	}) => Effect.Effect<StartAutomationRunResult>
	readonly findRecoverableStep: (input: {
		readonly run_id: string
	}) => Effect.Effect<RecoverableStepCandidate | undefined>
	readonly dispatchPlatformPage: DeliverPlatformPage
	readonly dispatchPlatformEvent: (event: PlatformEventInput) => Effect.Effect<void>
	/** Polls an Automation's source for its poll alarm, starting a run for new items. */
	readonly pollAutomation: (input: PollTickInput) => Effect.Effect<PollRearm>
}

export class AutomationRunExecutor extends Context.Service<
	AutomationRunExecutor,
	AutomationRunExecutorService
>()("@checkfu/api/Workflow/AutomationRunExecutor") {}
