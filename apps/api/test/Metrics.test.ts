import { readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import type { DataPoint } from "@alchemy.run/cloudflare/AnalyticsEngine"
import { MAX_SESSION_BODY_BYTES } from "@checkfu/sdk/Limits"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { makeApiHandler } from "../src/Http/Router.ts"
import { Metrics, deliveryObservations, makeMetrics, toolFailuresOf } from "../src/Metrics.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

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
			yield* metrics.commandRejected({ type: "conflict_error", code: "session_awaiting_action" })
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
				blobs: ["command_rejected", "conflict_error", "session_awaiting_action"],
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
			type: "conflict_error",
			code: "resource_archived",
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

it("counts every 4xx answer of the API once, by its error's type and code", async () => {
	const points: Array<DataPoint> = []
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "ok", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler.pipe(Effect.provide(recordingSink(points)))
				const { id } = yield* createIdleSession(fetch)
				const answers: Array<readonly [number, unknown]> = []
				const call = (method: string, path: string, body?: unknown, headers = AUTH_HEADERS) =>
					Effect.gen(function* () {
						const before = points.length
						const response = yield* sendRequest(fetch, { method, path, headers, body })
						answers.push([
							response.status,
							points.slice(before).map(({ indexes, blobs }) => [indexes?.[0], ...(blobs ?? [])]),
						])
					})
				yield* call("GET", `/v1/sessions/${id}`)
				yield* call("POST", `/v1/sessions/${id}/archive`)
				yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [{ type: "user.message", content: [{ type: "text", text: "Hello" }] }],
				})
				yield* call("GET", "/v1/sessions/sess_missing")
				yield* call("GET", "/v1/nothing")
				yield* call("POST", "/v1/environments", { name: 1 })
				yield* call("POST", "/v1/environments", { name: "x".repeat(MAX_SESSION_BODY_BYTES) })
				yield* call("GET", `/v1/sessions/${id}`, undefined, { authorization: "Bearer wrong" })
				const counted = (type: string, code = "none") => [
					["command_rejected", "command_rejected", type, code],
				]
				expect(answers).toEqual([
					[200, []],
					[200, []],
					[409, counted("conflict_error", "resource_archived")],
					[404, counted("not_found_error", "resource_not_found")],
					[404, counted("not_found_error", "route_not_found")],
					[400, counted("invalid_request_error")],
					[413, counted("payload_too_large")],
					[401, counted("authentication_error")],
				])
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}, 20_000)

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

it("counts edit mismatches by model family without recording paths, model IDs or tool text", async () => {
	const points: Array<DataPoint> = []
	const metrics = makeMetrics((point) => Effect.sync(() => void points.push(point)))
	const record = async (message: string, modelId?: string, server?: string) => {
		const failures = toolFailuresOf(
			[
				{
					type: "tool_use",
					tool_use_id: "a",
					name: "edit",
					input: {},
					...(server === undefined ? {} : { mcp_server_name: server }),
				},
				{
					type: "tool_result",
					tool_use_id: "a",
					is_error: true,
					content: [{ type: "text", text: message }],
				},
			],
			modelId,
		)
		await Effect.runPromise(Effect.forEach(failures, metrics.toolCallFailed))
	}
	const missing =
		"Could not find the exact text in /workspace/private.txt. The old text must match exactly including all whitespace and newlines."
	await record(missing, "openai/gpt-5.4")
	await record(
		"Found 2 occurrences of edits[1] in /workspace/private.txt. Each oldText must be unique. Please provide more context to make it unique.",
		"claude-sonnet-4-6",
	)
	await record(missing, "tenant-private-model")
	await record(missing)
	await record(missing, "gpt-5.4", "external")
	await record("File not found", "gpt-5.4")
	expect(points.map((point) => point.blobs)).toEqual([
		["tool_call_failed", "edit", "error", "missing", "gpt"],
		["tool_call_failed", "edit", "error", "ambiguous", "claude"],
		["tool_call_failed", "edit", "error", "missing", "other"],
		["tool_call_failed", "edit", "error", "missing", "unknown"],
		["tool_call_failed", "mcp", "error"],
		["tool_call_failed", "edit", "error"],
	])
})
