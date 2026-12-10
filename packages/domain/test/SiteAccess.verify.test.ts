import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { SiteAccess, SiteAccessDomainApi, SiteAccessHandlersLive } from "../src/SiteAccess.model.ts"
import { PROOF_INSTANCES } from "./proof-instances.ts"

const story = Story.make(SiteAccess, {
	layer: SiteAccessHandlersLive,
})

const STANDING = {
	"SiteVisibility.VisibilityIsKnown": "proved",
	"SiteVisibility.InitializedHoldsWorkspace": "proved",
	"SiteVisibility.WorkspaceImmutable": "proved",
	"SiteAccess.ASiteIsMadePrivate": "reached",
	"SiteAccess.ASiteIsMadePublic": "reached",
} as const

const PROVED = Object.entries(STANDING)
	.filter(([, standing]) => standing === "proved")
	.map(([name]) => name)

describe("SiteAccess model Z3 formal verification", () => {
	it.live(
		"proves every SiteVisibility invariant and transition and explores the lifecycle clean",
		() =>
			Effect.gen(function* () {
				const report = yield* Verify.model(SiteAccess, {
					apis: [SiteAccessDomainApi],
					story,
					instances: PROOF_INSTANCES,
					depth: 3,
					walks: { count: 40 },
					lock: "./SiteAccess.verify.lock.json",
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
