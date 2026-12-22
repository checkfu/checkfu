import { readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import type { DataPoint } from "@alchemy.run/cloudflare/AnalyticsEngine"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { statusOf } from "../src/Http/Api.ts"
import { handled } from "../src/Http/HttpHelpers.ts"
import {
	Metrics,
	deliveryObservations,
	commandRejectionOf,
	makeMetrics,
	toolFailuresOf,
} from "../src/Metrics.ts"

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
			yield* metrics.turnFinished({ harness: "pi", outcome: "completed", durationMs: 1250 })
			yield* metrics.turnFirstToken({ harness: "pi", outcome: "completed", ms: 300 })
			yield* metrics.turnFirstTool({ harness: "pi", outcome: "paused", ms: 900 })
			yield* metrics.toolCallFailed({ tool: "bash", reason: "error" })
			yield* metrics.commandRejected({ aggregate: "Session", rejection: "SessionTerminated" })
		}).pipe(Effect.provide(recordingSink(points)))
		expect(points).toEqual([
			{
				indexes: ["turn_finished"],
				blobs: ["turn_finished", "pi", "completed"],
				doubles: [1250],
			},
			{
				indexes: ["turn_first_token"],
				blobs: ["turn_first_token", "pi", "completed"],
				doubles: [300],
			},
			{
				indexes: ["turn_first_tool"],
				blobs: ["turn_first_tool", "pi", "paused"],
				doubles: [900],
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

it("names a rejection by its tag for tagged errors and ignores untagged errors", () => {
	expect(commandRejectionOf({ _tag: "SessionTerminated" })).toEqual({
		aggregate: "domain",
		rejection: "SessionTerminated",
	})
	expect(commandRejectionOf({ _tag: "AgentArchivedError" })).toEqual({
		aggregate: "domain",
		rejection: "AgentArchivedError",
	})
	expect(commandRejectionOf({ _tag: "CommandIdReused" })).toEqual({
		aggregate: "domain",
		rejection: "CommandIdReused",
	})
	expect(commandRejectionOf(new Error("boom"))).toBeUndefined()
	expect(commandRejectionOf("boom")).toBeUndefined()
})

it.effect("counts a rejection the HTTP layer maps to an error response", () =>
	Effect.gen(function* () {
		const points: Array<DataPoint> = []
		const error = yield* Effect.flip(
			handled(Effect.fail({ _tag: "CommandIdReused" as const })),
		).pipe(Effect.annotateLogs("request_id", "req_1"), Effect.provide(recordingSink(points)))
		expect(statusOf(error)).toBe(409)
		expect(points).toEqual([
			{
				indexes: ["command_rejected"],
				blobs: ["command_rejected", "domain", "CommandIdReused"],
				doubles: [1],
			},
		])
	}),
)

it.effect("reports bounded delivery dimensions and never retries a broken metric sink", () =>
	Effect.gen(function* () {
		const writes: Array<DataPoint> = []
		const metrics = makeMetrics((point) =>
			Effect.sync(() => {
				writes.push(point)
			}).pipe(Effect.andThen(Effect.fail("unreachable"))),
		)
		yield* metrics.deliveryObserved("webhook", {
			state: "terminal",
			failure: "recipient",
			overdueMs: 22,
			ageMs: 100,
		})
		expect(writes).toEqual([
			{
				indexes: ["delivery_observed"],
				blobs: ["delivery_observed", "webhook", "terminal", "recipient"],
				doubles: [22, 100],
			},
		])
	}),
)

it("keeps quiet, delayed, duplicated and missing samples distinct in the documented query", () => {
	const docs = readFileSync(new URL("../DeliveryMetrics.md", import.meta.url), "utf8")
	const query = docs.split("# `delivery_observed`")[1]?.split("```sql")[1]?.split("```")[0]
	if (query === undefined) {
		throw new Error("Missing outbox observation query")
	}
	using db = new DatabaseSync(":memory:")
	db.function("toStartOfMinute", (value) => Math.floor(Number(value) / 60) * 60)
	db.exec(`
 CREATE TABLE checkfu_production_metrics (timestamp INTEGER,index1 TEXT,blob2 TEXT,blob3 TEXT,blob4 TEXT,double1 REAL,double2 REAL,_sample_interval INTEGER);
 INSERT INTO checkfu_production_metrics VALUES
 (610,'delivery_observed','session','empty','none',0,0,1),
 (610,'delivery_observed','status_sync','delayed','none',0,550,1),
 (610,'delivery_observed','usage_settlement','due','none',55,99,2),
 (611,'delivery_observed','usage_settlement','due','none',55,99,2),
 (100,'delivery_observed','webhook','terminal','recipient',100,200,1)
 `)
	const rows = db.prepare(query.replace("NOW() - INTERVAL '5' MINUTE", "620 - 300")).all()
	expect(rows).toHaveLength(3)
	expect(rows[0]).toMatchObject({
		kind: "usage_settlement",
		oldest_overdue_ms: 55,
		observed: 600,
		estimated_observations: 4,
	})
	expect(rows).toContainEqual(expect.objectContaining({ kind: "session", state: "empty" }))
	expect(rows).toContainEqual(
		expect.objectContaining({ kind: "status_sync", state: "delayed", oldest_overdue_ms: 0 }),
	)
})

it.effect("bounds each drain by distinct delivery labels and retains both peaks", () =>
	Effect.gen(function* () {
		const batch = deliveryObservations()
		for (let i = 0; i < 100; i++) {
			batch.add("usage_settlement", { state: "due", failure: "none", overdueMs: i, ageMs: 300 - i })
		}
		const points: Array<DataPoint> = []
		yield* batch.write(
			makeMetrics((point) =>
				Effect.sync(() => {
					points.push(point)
				}),
			),
		)
		expect(points).toHaveLength(1)
		expect(points[0]?.doubles).toEqual([99, 300])
	}),
)
