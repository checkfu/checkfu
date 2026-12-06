import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { ApiKeys, ApiKeysDomainApi, ApiKeysHandlersLive } from "../src/ApiKeys.model.ts"
import { ListingStore } from "../src/Listing/ListingStore.ts"

const story = Story.make(ApiKeys, {
	layer: ApiKeysHandlersLive.pipe(Layer.provide(ListingStore.memory)),
})

const STANDING = {
	"ApiKey.StatusIsKnown": "proved",
	"ApiKey.UncreatedIsEmpty": "proved",
	"ApiKey.CreatedHoldsHash": "proved",
	"ApiKey.ActiveHasNoArchivedAt": "proved",
	"ApiKey.ArchivedStaysArchived": "proved",
	"ApiKey.HashNeverChangesOnceCreated": "proved",
	"ApiKey.WorkspaceImmutable": "proved",
	"ApiKeys.AnApiKeyIsCreated": "reached",
	"ApiKeys.AnApiKeyIsArchived": "reached",
} as const

const PROVED = Object.entries(STANDING)
	.filter(([, standing]) => standing === "proved")
	.map(([name]) => name)

describe("ApiKeys model Z3 formal verification", () => {
	it.live(
		"proves every ApiKey invariant and transition and explores the lifecycle clean",
		() =>
			Effect.gen(function* () {
				const report = yield* Verify.model(ApiKeys, {
					apis: [ApiKeysDomainApi],
					story,
					instances: 1,
					depth: 3,
					faults: { redeliver: false, reorder: false, rerun: false },
					walks: { count: 50 },
					lock: "./ApiKeys.verify.lock.json",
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
