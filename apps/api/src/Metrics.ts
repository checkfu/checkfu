import { MetricWriter, MetricWriterLive } from "./MetricWriter.ts"
import type { DeliverySample } from "./Sqlite/Outbox.ts"
import type { SessionOutboxItem } from "./Session/SessionStore.ts"
import type { DataPoint } from "@alchemy.run/cloudflare/AnalyticsEngine"
import { toolCallsOf } from "@checkfu/domain/Session"
import type { ToolCall, ToolEvent } from "@checkfu/domain/Session"
import type { HarnessTurnOutcome } from "@checkfu/pi/session-protocol"
import { BUILTIN_TOOL_SERVER, BuiltinToolName } from "@checkfu/sdk/Schemas"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"

export type TurnOutcomeKind = "completed" | "paused" | "failed" | "interrupted" | "unreachable"

export type ToolMetricName = BuiltinToolName | "custom" | "mcp"

export type ToolFailureReason = NonNullable<ToolCall["rejected"]> | "unconfirmed" | "error"

export type RejectionAggregate = string

export type RejectionName = string

export interface MetricsService {
	readonly turnFinished: (turn: {
		readonly harness: AgentHarness
		readonly outcome: TurnOutcomeKind
		readonly durationMs: number
	}) => Effect.Effect<void>
	/** Milliseconds from a turn's start to the first text, thinking or tool-argument delta of its model. */
	readonly turnFirstToken: (turn: {
		readonly harness: AgentHarness
		readonly outcome: TurnOutcomeKind
		readonly ms: number
	}) => Effect.Effect<void>
	/** Milliseconds from a turn's start to the start of its first tool call. */
	readonly turnFirstTool: (turn: {
		readonly harness: AgentHarness
		readonly outcome: TurnOutcomeKind
		readonly ms: number
	}) => Effect.Effect<void>
	readonly toolCallFailed: (failure: {
		readonly tool: ToolMetricName
		readonly reason: ToolFailureReason
	}) => Effect.Effect<void>
	readonly commandRejected: (rejected: {
		readonly aggregate: RejectionAggregate
		readonly rejection: RejectionName
	}) => Effect.Effect<void>
	readonly deliveryObserved: (
		kind: SessionOutboxItem["kind"] | "session" | "webhook",
		sample: DeliverySample,
	) => Effect.Effect<void>
	readonly outboxDeliveryStuck: (stuck: {
		readonly object: string
		readonly item: string
	}) => Effect.Effect<void>
}

export const deliveryObservations = () => {
	type Kind = Parameters<MetricsService["deliveryObserved"]>[0]
	const groups = new Map<string, DeliverySample & { kind: Kind }>()
	return {
		add: (kind: Kind, sample: DeliverySample) => {
			const key = `${kind}/${sample.state}/${sample.failure}`
			const current = groups.get(key)
			if (current === undefined) {
				groups.set(key, { kind, ...sample })
			} else {
				groups.set(key, {
					kind,
					...sample,
					ageMs: Math.max(current.ageMs, sample.ageMs),
					overdueMs: Math.max(current.overdueMs, sample.overdueMs),
				})
			}
		},
		write: (metrics: MetricsService) =>
			Effect.forEach(groups.values(), (sample) => metrics.deliveryObserved(sample.kind, sample), {
				discard: true,
			}),
	}
}

export const makeMetrics = <E>(write: (point: DataPoint) => Effect.Effect<void, E>) => {
	const record = (name: string, tags: ReadonlyArray<string>, ...values: Array<number>) =>
		write({ indexes: [name], blobs: [name, ...tags], doubles: values }).pipe(
			Effect.catchCause((cause) =>
				Cause.hasInterruptsOnly(cause)
					? Effect.interrupt
					: Effect.logWarning("Metric was not written", name, cause),
			),
		)
	return {
		turnFinished: ({ harness, outcome, durationMs }) =>
			record("turn_finished", [harness, outcome], durationMs),
		turnFirstToken: ({ harness, outcome, ms }) =>
			record("turn_first_token", [harness, outcome], ms),
		turnFirstTool: ({ harness, outcome, ms }) => record("turn_first_tool", [harness, outcome], ms),
		toolCallFailed: ({ tool, reason }) => record("tool_call_failed", [tool, reason], 1),
		commandRejected: ({ aggregate, rejection }) =>
			record("command_rejected", [aggregate, rejection], 1),
		deliveryObserved: (kind, sample) =>
			record(
				"delivery_observed",
				[kind, sample.state, sample.failure],
				sample.overdueMs,
				sample.ageMs,
			),
		outboxDeliveryStuck: ({ object, item }) => record("outbox_delivery_stuck", [object, item], 1),
	} satisfies MetricsService
}

export const Metrics = Context.Reference<MetricsService>("@checkfu/api/Metrics", {
	defaultValue: () => makeMetrics(() => Effect.void),
})

export const MetricsLive = Layer.effect(
	Metrics,
	Effect.map(MetricWriter, (write) => makeMetrics(write)),
).pipe(Layer.provideMerge(MetricWriterLive))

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

export const commandRejectionOf = (error: unknown): CommandRejection | undefined =>
	Predicate.hasProperty(error, "_tag") && typeof error._tag === "string"
		? { aggregate: "domain", rejection: error._tag }
		: undefined
