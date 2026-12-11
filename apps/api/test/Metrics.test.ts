import type { DataPoint } from "@alchemy.run/cloudflare/AnalyticsEngine"
import { SessionTerminated } from "@checkfu/domain/Session/SessionTerminated.rejection"
import { AgentArchivedError } from "@checkfu/domain/Agent/AgentArchived.rejection"
import { AgentId, SessionId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { statusOf } from "../src/Http/Api.ts"
import { handled } from "../src/Http/HttpHelpers.ts"
import { Metrics, commandRejectionOf, makeMetrics, toolFailuresOf } from "../src/Metrics.ts"

const recordingSink = (points: Array<DataPoint>) =>
	Layer.succeed(
		Metrics,
		makeMetrics((point) => Effect.sync(() => void points.push(point))),
	)

it.effect("writes each metric as one data point named by its index", () =>
	Effect.gen(function* () {
		const points: Array<DataPoint> = []
		yield* Effect.gen(function* () {
			const metrics = yield* Metrics
			yield* metrics.turnFinished({ harness: "codex", outcome: "completed", durationMs: 1250 })
			yield* metrics.toolCallFailed({ tool: "bash", reason: "error" })
			yield* metrics.commandRejected({ aggregate: "Session", rejection: "SessionTerminated" })
		}).pipe(Effect.provide(recordingSink(points)))
		expect(points).toEqual([
			{
				indexes: ["turn_finished"],
				blobs: ["turn_finished", "codex", "completed"],
				doubles: [1250],
			},
			{ indexes: ["tool_call_failed"], blobs: ["tool_call_failed", "bash", "error"], doubles: [1] },
			{
				indexes: ["command_rejected"],
				blobs: ["command_rejected", "Session", "SessionTerminated"],
				doubles: [1],
			},
		])
	}),
)

it.effect("never fails the caller when the sink cannot write", () =>
	Effect.gen(function* () {
		const metrics = makeMetrics(() => Effect.fail({ _tag: "DatasetError" as const }))
		yield* metrics.toolCallFailed({ tool: "mcp", reason: "blocked" })
		yield* makeMetrics(() => Effect.die(new Error("binding missing"))).commandRejected({
			aggregate: "decision",
			rejection: "AgentArchivedError",
		})
	}),
)

it("names failed tools only from the built-in list", () => {
	const use = (tool_use_id: string, name: string, mcp_server_name?: string) => ({
		type: "tool_use" as const,
		tool_use_id,
		name,
		input: {},
		...(mcp_server_name === undefined ? {} : { mcp_server_name }),
	})
	const result = (
		tool_use_id: string,
		is_error: boolean,
		extra: { rejected?: "blocked"; unconfirmed?: true } = {},
	) => ({
		type: "tool_result" as const,
		tool_use_id,
		content: [{ type: "text" as const, text: "customer secret" }],
		is_error,
		...extra,
	})
	expect(
		toolFailuresOf([
			use("a", "bash"),
			result("a", true),
			use("b", "lookup_customer_42"),
			result("b", true, { unconfirmed: true }),
			use("c", "search", "acme-crm"),
			result("c", true, { rejected: "blocked" }),
			use("d", "read"),
			result("d", false),
		]),
	).toEqual([
		{ tool: "bash", reason: "error" },
		{ tool: "custom", reason: "unconfirmed" },
		{ tool: "mcp", reason: "blocked" },
	])
})

it("names a rejection by its tag and the aggregate whose command declares it", () => {
	expect(
		commandRejectionOf(new SessionTerminated({ session_id: SessionId.make("ses_1") })),
	).toEqual({ aggregate: "Session", rejection: "SessionTerminated" })
	expect(commandRejectionOf(new AgentArchivedError({ agent_id: AgentId.make("agent_1") }))).toEqual(
		{
			aggregate: "decision",
			rejection: "AgentArchivedError",
		},
	)
	expect(commandRejectionOf({ _tag: "CommandIdReused" })).toBeUndefined()
	expect(commandRejectionOf(new Error("boom"))).toBeUndefined()
})

it.effect("counts a rejection the HTTP layer maps to an error response", () =>
	Effect.gen(function* () {
		const points: Array<DataPoint> = []
		const error = yield* Effect.flip(
			handled(Effect.fail(new SessionTerminated({ session_id: SessionId.make("ses_1") }))),
		).pipe(Effect.annotateLogs("request_id", "req_1"), Effect.provide(recordingSink(points)))
		expect(statusOf(error)).toBe(409)
		expect(points).toEqual([
			{
				indexes: ["command_rejected"],
				blobs: ["command_rejected", "Session", "SessionTerminated"],
				doubles: [1],
			},
		])
	}),
)
