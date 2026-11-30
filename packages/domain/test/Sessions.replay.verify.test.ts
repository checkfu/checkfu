import * as Explore from "@alchemy.run/domain/Explore"
import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import {
	decodeAgentTools,
	decodeMcpServerCredentials,
	decodeMcpServers,
} from "../src/Mcp/McpServers.ts"
import { decodeMachineCredentials } from "../src/Session/MachineCredentials.ts"
import { Harness } from "../src/Session/Harness.external.ts"
import { OutputsSaver } from "../src/Session/OutputsSaver.external.ts"
import {
	decodeToolResult,
	isToolResultJson,
	toolResultText,
} from "../src/Session/ReturnCustomToolResult.command.ts"
import { decodeSystemMessage } from "../src/Session/SendSystemMessage.command.ts"
import { addToolUseId, removeToolUseId } from "../src/Session/SessionTypes.ts"
import { Sessions, SessionsApi, SessionsHandlersLive } from "../src/Sessions.model.ts"
import { merge, shardOf, standingOf, summarize, undoneOf } from "./Sessions.replay.shards.ts"
import type { Summary } from "./Sessions.replay.shards.ts"
import {
	PROVED,
	REQUIRED_REPLAY_OUTCOMES,
	REQUIRED_REPLAY_RULES,
	STANDING,
} from "./Sessions.verify.standing.ts"

const story = Story.make(Sessions, {
	layer: SessionsHandlersLive,
	stub: [Harness, OutputsSaver],
})

const options = {
	apis: [SessionsApi],
	story,
	instances: 1,
	depth: 2,
	// Complete both command levels with the retained text and explicit block paths.
	budget: 150_000,
	faults: { redeliver: true, reorder: true, rerun: false },
	walks: { count: 0 },
	opaque: [
		decodeMcpServers,
		decodeMcpServerCredentials,
		decodeMachineCredentials,
		decodeAgentTools,
		addToolUseId,
		removeToolUseId,
		decodeSystemMessage,
		decodeToolResult,
		isToolResultJson,
		toolResultText,
	],
	require: { proved: PROVED },
} satisfies Verify.Options

// CI runs the search in parts on separate runners and merges what each part found.
const shard = shardOf(process.env.CHECKFU_REPLAY_SHARD)
const merging = process.env.CHECKFU_REPLAY_MERGE === "1"
const shards = new URL("../replay-shards/", import.meta.url)

const expectReplayed = (summary: Summary, undone: ReadonlyArray<string>) => {
	expect(standingOf(summary)).toEqual(STANDING)
	expect(undone).toEqual([])
	expect(summary.failures).toEqual([])
	const { explored } = summary
	expect(explored.followed.toSorted()).toEqual([
		"EnsureTurnStopped",
		"SaveSessionOutputs",
		"StartTurn",
	])
	expect(explored.idle).toEqual([])
	expect(explored.sagas).toEqual(["RunTurn"])
	expect(explored.unstarted).toEqual([])
	expect(explored.skipped.map((skipped) => skipped.policy)).toEqual([])
	expect(explored.aside).toEqual([])
	expect(explored.truncated).toBe(false)
	expect(explored.complete).toBe(2)
	expect(summary.unrun).toBe(0)
	expect(summary.replayedRules.toSorted()).toEqual(REQUIRED_REPLAY_RULES.toSorted())
	expect(summary.replayedOutcomes.toSorted()).toEqual(REQUIRED_REPLAY_OUTCOMES.toSorted())
	expect(explored.disagreements).toEqual([])
	expect(explored.compared).toBeGreaterThan(0)
}

describe("Sessions Z3 formal verification, replayed", () => {
	if (merging) {
		it("replays representative depth-2 witnesses in every part of the search", () => {
			const parts = readdirSync(shards)
				.filter((name) => name.endsWith(".json"))
				.map((name) => JSON.parse(readFileSync(new URL(name, shards), "utf8")) as Summary)
			const merged = merge(parts)
			expectReplayed(merged, undoneOf(merged))
		})
	} else if (shard) {
		it.live(
			`runs part ${shard.index} of ${shard.count} of the depth-2 search against the real in-memory model`,
			() =>
				Effect.gen(function* () {
					const report = yield* Verify.report(Sessions, { ...options, shard })
					yield* Effect.logInfo(Verify.render(report))
					const summary = summarize(report)
					// What a part writes carries all the merge needs of its report.
					expect(standingOf(summary)).toEqual(
						Object.fromEntries(report.rules.map((rule) => [rule.name, rule.standing])),
					)
					const undone = Explore.undone(report.explored, {})
					expect(undoneOf(summary)).toEqual(undone)
					expect(report.undone.filter((reason) => !undone.includes(reason))).toEqual([])
					expect(summary.failures).toEqual([])
					expect(summary.shard).toMatchObject(shard)
					mkdirSync(shards, { recursive: true })
					writeFileSync(
						new URL(`sessions-replay-${shard.index}-of-${shard.count}.json`, shards),
						JSON.stringify(summary),
					)
				}).pipe(Effect.provide(NodeServices.layer)),
			20 * 60_000,
		)
	} else {
		it.live(
			"replays representative depth-2 witnesses against the real in-memory model",
			() =>
				Effect.gen(function* () {
					const report = yield* Verify.model(Sessions, options).pipe(
						Effect.tapErrorTag("NotVerified", ({ report }) =>
							Effect.logError("Session replay verification details", {
								unread: report.explored?.unread,
							}),
						),
					)
					yield* Effect.logInfo(Verify.render(report))
					expectReplayed(summarize(report), report.undone)
				}).pipe(Effect.provide(NodeServices.layer)),
			55 * 60_000,
		)
	}
})
