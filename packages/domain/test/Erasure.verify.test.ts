import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Erasure, ErasureDomainApi, ErasureHandlersLive } from "../src/Erasure.model.ts"
import { ListingStore } from "../src/Listing/ListingStore.ts"
import { PROOF_INSTANCES } from "./proof-instances.ts"

const story = Story.make(Erasure, {
	layer: ErasureHandlersLive.pipe(Layer.provide(ListingStore.memory)),
})

const STANDING = {
	"ErasureJob.StatusIsKnown": "proved",
	"ErasureJob.UncreatedIsEmpty": "proved",
	"ErasureJob.CreatedHasValidScope": "proved",
	"ErasureJob.BlockedCarriesReason": "proved",
	"ErasureJob.OnlyCompletedHasCompletedAt": "proved",
	"ErasureJob.WorkspaceImmutable": "proved",
	"ErasureJob.CompletedNeverReverts": "proved",
	"ErasureJob.CountsNeverDecrease": "proved",
	"Erasure.ASessionErasureCompletes": "reached",
	"Erasure.AWorkspaceErasureCompletes": "reached",
	"Erasure.ABlockedJobIsRetried": "reached",
} as const

const PROVED = Object.entries(STANDING)
	.filter(([, standing]) => standing === "proved")
	.map(([name]) => name)

describe("Erasure model Z3 formal verification", () => {
	it.live(
		"proves every ErasureJob invariant and transition and explores the lifecycle clean",
		() =>
			Effect.gen(function* () {
				const report = yield* Verify.model(Erasure, {
					apis: [ErasureDomainApi],
					story,
					instances: PROOF_INSTANCES,
					depth: 3,
					walks: { count: 50 },
					lock: "./Erasure.verify.lock.json",
					require: { proved: PROVED },
				})
				expect(Object.fromEntries(report.rules.map((rule) => [rule.name, rule.standing]))).toEqual(
					STANDING,
				)
				expect(report.undone).toEqual([])
				yield* Effect.logInfo(Verify.render(report))
				expect(report.explored.truncated).toBe(false)
				expect(report.explored.complete).toBe(3)
				expect(report.explored.disagreements).toEqual([])
				expect(report.explored.agreement.compared).toBeGreaterThan(0)
			}).pipe(Effect.provide(NodeServices.layer)),
		300_000,
	)
})
