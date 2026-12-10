import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { Memories, MemoriesApi } from "../src/Memories.model.ts"
import { PROOF_INSTANCES } from "./proof-instances.ts"

const story = Story.make(Memories)

const STANDING = {
	"MemoryStore.StatusIsKnown": "proved",
	"MemoryStore.NamedExactlyWhenCreated": "proved",
	"MemoryStore.HoldsNoMoreThanItsLimit": "proved",
	"MemoryStore.EveryHeldMemoryChangedTheLayout": "proved",
	"MemoryStore.CreatedStoreNeverReturnsToUninitialized": "proved",
	"MemoryStore.ArchivedStoreNeverReactivates": "proved",
	"MemoryStore.DeletedStoreStaysDeleted": "proved",
	"MemoryStore.OnlyAnActiveStoreChangesWhatItHolds": "proved",
	"MemoryStore.CountMovesByAtMostOne": "proved",
	"MemoryStore.TheLayoutChangesExactlyWhenTheCountDoes": "proved",
	"MemoryStore.UpdateKeepsWhatItDoesNotName": "proved",
	"MemoryStore.StaleConfigurationCannotChangeIt": "proved",
	"MemoryStore.OnlyAConfigurationUpdateAdvancesItsVersion": "proved",
	"MemoryStore.WorkspaceImmutable": "proved",
	"Memory.StatusIsKnown": "proved",
	"Memory.PlacedExactlyWhenWritten": "proved",
	"Memory.AMemoryNeverLeavesItsPlace": "proved",
	"Memory.VersionGrowsByOneOrNotAtAll": "proved",
	"Memory.WorkspaceImmutable": "proved",
	"WriteMemory.APresentPreconditionFindsTheMemory": "proved",
	"WriteMemory.AHashPreconditionMatchesTheStoredContent": "proved",
	"WriteMemory.OnlyAnActiveStoreIsWritten": "proved",
	"WriteMemory.AWriteLeavesTheMemoryPresentWithItsContent": "proved",
	"WriteMemory.ANewMemoryCountsOnceAndWithinTheLimit": "proved",
	"WriteMemory.ANewPathCommitsOnlyAtTheLayoutItWasCheckedAgainst": "proved",
	"WriteMemory.AnAbsentPreconditionNeverOverwrites": "proved",
	"WriteMemory.AnExclusivePreconditionNeverOverwrites": "proved",
	"DeleteMemory.AnExpectedHashIsTheStoredHash": "proved",
	"DeleteMemory.ADeleteRemovesOnePresentMemory": "proved",
	"Memories.APresentMemoryIsInAStoreThatWasCreated": "proved",
	"Memories.EveryPresentMemoryMatchesItsStoreWorkspace": "proved",
	"Memories.AStoreCountsItsPresentMemories": "checked",
	"Memories.MemoryViewsMatchMemories": "checked",
	"Memories.TheIndexListsEachStoresPresentMemories": "checked",
	"Memories.MemoryStoreViewsMatchStores": "checked",
	"Memories.AStoreHoldsAMemory": "reached",
	"Memories.AMemoryIsDeleted": "reached",
	"Memories.AStoreIsArchived": "reached",
} as const

const PROVED = Object.entries(STANDING)
	.filter(([, standing]) => standing === "proved")
	.map(([name]) => name)

describe("Memories Z3 formal verification", () => {
	it.live(
		"proves every memory store, memory and memory decision rule in Z3",
		() =>
			Effect.gen(function* () {
				const report = yield* Verify.model(Memories, {
					apis: [MemoriesApi],
					story,
					instances: PROOF_INSTANCES,
					depth: 3,
					walks: { count: 50 },
					lock: "./Memories.verify.lock.json",
					require: { proved: PROVED },
				})
				expect(Object.fromEntries(report.rules.map((rule) => [rule.name, rule.standing]))).toEqual(
					STANDING,
				)
				expect(report.undone).toEqual([])
				yield* Effect.logInfo(Verify.render(report))
				expect(report.explored.followed).toEqual([])
				expect(report.explored.idle).toEqual([])
				expect(report.explored.sagas).toEqual([])
				expect(report.explored.unstarted).toEqual([])
				expect(report.explored.skipped.map((skipped) => skipped.policy)).toEqual([])
				expect(report.explored.aside).toEqual([])
				expect(report.explored.truncated).toBe(false)
				expect(report.explored.complete).toBe(3)
				expect(report.explored.disagreements).toEqual([])
				expect(report.explored.agreement.compared).toBeGreaterThan(0)
			}).pipe(Effect.provide(NodeServices.layer)),
		900_000,
	)
})
