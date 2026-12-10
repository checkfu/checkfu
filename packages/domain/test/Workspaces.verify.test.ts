import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { ListingStore } from "../src/Listing/ListingStore.ts"
import { Workspaces, WorkspacesDomainApi, WorkspacesHandlersLive } from "../src/Workspaces.model.ts"
import { PROOF_INSTANCES } from "./proof-instances.ts"

const story = Story.make(Workspaces, {
	layer: WorkspacesHandlersLive.pipe(Layer.provide(ListingStore.memory)),
})

const STANDING = {
	"Workspace.StatusIsKnown": "proved",
	"Workspace.CreatedExactlyWhenRevised": "proved",
	"Workspace.UncreatedIsEmpty": "proved",
	"Workspace.LiveWorkspaceHasName": "proved",
	"Workspace.ActiveHasNoArchivedAt": "proved",
	"Workspace.ErasedHoldsNoProfile": "proved",
	"Workspace.DefaultWorkspaceNeverArchived": "proved",
	"Workspace.CreatedNeverReturnsToUninitialized": "proved",
	"Workspace.RevisionMonotonic": "proved",
	"Workspace.CreatedAtImmutableOnceCreated": "proved",
	"Workspace.DefaultFlagImmutableOnceCreated": "proved",
	"Workspace.ErasingOnlyMovesToErased": "proved",
	"Workspace.ErasedStaysErased": "proved",
	"Workspace.UpdateKeepsWhatItDoesNotName": "proved",
	"Workspace.CompleteErasureRequiresErasing": "proved",
	"Workspaces.AWorkspaceIsCreated": "reached",
	"Workspaces.AWorkspaceIsUpdated": "reached",
	"Workspaces.AWorkspaceIsArchived": "reached",
	"Workspaces.AWorkspaceIsRestored": "reached",
	"Workspaces.AWorkspaceBeginsErasure": "reached",
	"Workspaces.AWorkspaceIsErased": "reached",
} as const

const PROVED = Object.entries(STANDING)
	.filter(([, standing]) => standing === "proved")
	.map(([name]) => name)

describe("Workspaces model Z3 formal verification", () => {
	it.live(
		"proves every Workspace invariant and transition and explores the lifecycle clean",
		() =>
			Effect.gen(function* () {
				const report = yield* Verify.model(Workspaces, {
					apis: [WorkspacesDomainApi],
					story,
					instances: PROOF_INSTANCES,
					depth: 3,
					walks: { count: 50 },
					lock: "./Workspaces.verify.lock.json",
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
