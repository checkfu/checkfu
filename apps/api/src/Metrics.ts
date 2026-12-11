import * as Cloudflare from "@alchemy.run/cloudflare"
import type { DataPoint } from "@alchemy.run/cloudflare/AnalyticsEngine"
import { ApiKeys } from "@checkfu/domain/ApiKeys.model"
import { Audit } from "@checkfu/domain/Audit.model"
import { Budgets } from "@checkfu/domain/Budgets.model"
import { Checkfu } from "@checkfu/domain/Checkfu.model"
import { Erasure } from "@checkfu/domain/Erasure.model"
import { toolCallsOf } from "@checkfu/domain/Session"
import type { ToolCall, ToolEvent } from "@checkfu/domain/Session"
import { SiteAccess } from "@checkfu/domain/SiteAccess.model"
import { Vaults } from "@checkfu/domain/Vaults.model"
import { Webhooks } from "@checkfu/domain/Webhooks.model"
import { Workspaces } from "@checkfu/domain/Workspaces.model"
import type { HarnessTurnOutcome } from "@checkfu/harnesses/session-protocol"
import { BUILTIN_TOOL_SERVER, BuiltinToolName } from "@checkfu/sdk/Schemas"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Stage } from "alchemy/Stage"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"

export type TurnOutcomeKind = "completed" | "paused" | "failed" | "interrupted" | "unreachable"

export type ToolMetricName = BuiltinToolName | "custom" | "mcp"

export type ToolFailureReason = NonNullable<ToolCall["rejected"]> | "unconfirmed" | "error"

const API_MODELS = [
	Checkfu,
	Vaults,
	Webhooks,
	Workspaces,
	ApiKeys,
	Budgets,
	Erasure,
	Audit,
	SiteAccess,
]

type ApiModel = (typeof API_MODELS)[number]

export type RejectionAggregate = ApiModel["aggregates"][number]["aggregateName"] | "decision"

export type RejectionName = ApiModel["commands"][number]["rejects"][number]["tag"]

export type DoCounterKind = "recovery_strike" | "alarm_job_failure"

export interface MetricsService {
	readonly turnFinished: (turn: {
		readonly harness: AgentHarness
		readonly outcome: TurnOutcomeKind
		readonly durationMs: number
	}) => Effect.Effect<void>
	readonly toolCallFailed: (failure: {
		readonly tool: ToolMetricName
		readonly reason: ToolFailureReason
	}) => Effect.Effect<void>
	readonly commandRejected: (rejected: {
		readonly aggregate: RejectionAggregate
		readonly rejection: RejectionName
	}) => Effect.Effect<void>
	readonly phaseTiming: (timing: {
		readonly phase: string
		readonly scope: string
		readonly durationMs: number
	}) => Effect.Effect<void>
	readonly doCounter: (event: {
		readonly kind: DoCounterKind
		readonly object: string
	}) => Effect.Effect<void>
}

export const makeMetrics = <E>(write: (point: DataPoint) => Effect.Effect<void, E>) => {
	const record = (name: string, tags: ReadonlyArray<string>, value: number) =>
		write({ indexes: [name], blobs: [name, ...tags], doubles: [value] }).pipe(
			Effect.catchCause((cause) =>
				Cause.hasInterruptsOnly(cause)
					? Effect.interrupt
					: Effect.logWarning("Metric was not written", name, cause),
			),
		)
	return {
		turnFinished: ({ harness, outcome, durationMs }) =>
			record("turn_finished", [harness, outcome], durationMs),
		toolCallFailed: ({ tool, reason }) => record("tool_call_failed", [tool, reason], 1),
		commandRejected: ({ aggregate, rejection }) =>
			record("command_rejected", [aggregate, rejection], 1),
		phaseTiming: ({ phase, scope, durationMs }) =>
			record("phase_timing", [phase, scope], durationMs),
		doCounter: ({ kind, object }) => record(kind, [object], 1),
	} satisfies MetricsService
}

export const Metrics = Context.Reference<MetricsService>("@checkfu/api/Metrics", {
	defaultValue: () => makeMetrics(() => Effect.void),
})

export const MetricsDataset = Effect.gen(function* () {
	const stage = Option.getOrElse(yield* Effect.serviceOption(Stage), () => "local")
	return yield* Cloudflare.AnalyticsEngine.Dataset("Metrics", {
		dataset: `checkfu_${stage.replaceAll(/[^A-Za-z0-9_]/g, "_")}_metrics`,
	})
})

export const MetricsLive = Layer.effect(
	Metrics,
	Effect.gen(function* () {
		const dataset = yield* Cloudflare.AnalyticsEngine.WriteDataset(yield* MetricsDataset)
		const runtime = yield* Cloudflare.Worker
		return makeMetrics((point) =>
			dataset.writeDataPoint(point).pipe(Effect.provideService(RuntimeContext, runtime)),
		)
	}),
).pipe(Layer.provide(Cloudflare.AnalyticsEngine.WriteDatasetBinding))

export const turnOutcomeKind = (outcome: HarnessTurnOutcome): TurnOutcomeKind =>
	outcome.ok === true
		? "completed"
		: outcome.ok === "paused"
			? "paused"
			: outcome.error._tag === "TurnInterrupted"
				? "interrupted"
				: "failed"

const isBuiltinToolName = Schema.is(BuiltinToolName)

const toolMetricName = (call: ToolCall): ToolMetricName => {
	const server = call.mcp_server_name ?? ""
	if (server === "" || server === BUILTIN_TOOL_SERVER) {
		return isBuiltinToolName(call.name) ? call.name : "custom"
	}
	return "mcp"
}

const toolFailureReason = (call: ToolCall): ToolFailureReason =>
	call.rejected ?? (call.unconfirmed === true ? "unconfirmed" : "error")

export const toolFailuresOf = (
	events: ReadonlyArray<ToolEvent>,
): Array<{ readonly tool: ToolMetricName; readonly reason: ToolFailureReason }> =>
	toolCallsOf(events).flatMap((call) =>
		call.is_error ? [{ tool: toolMetricName(call), reason: toolFailureReason(call) }] : [],
	)

type CommandRejection = {
	readonly aggregate: RejectionAggregate
	readonly rejection: RejectionName
}

const rejectionOwners = (() => {
	const owners = new Map<string, CommandRejection>()
	for (const model of API_MODELS) {
		for (const aggregate of model.aggregates) {
			for (const command of aggregate.definition.commands) {
				for (const { tag } of command.rejects) {
					if (!owners.has(tag)) {
						owners.set(tag, { aggregate: aggregate.aggregateName, rejection: tag })
					}
				}
			}
		}
		for (const command of model.commands) {
			for (const { tag } of command.rejects) {
				if (!owners.has(tag)) {
					owners.set(tag, { aggregate: "decision", rejection: tag })
				}
			}
		}
	}
	return owners
})()

export const commandRejectionOf = (error: unknown): CommandRejection | undefined =>
	Predicate.hasProperty(error, "_tag") && typeof error._tag === "string"
		? rejectionOwners.get(error._tag)
		: undefined
