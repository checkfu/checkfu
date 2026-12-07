import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { OAuthGrant } from "./OAuthGrant.aggregate.ts"

const rules = [
	"EpochNeverDecreases",
	"ErasureIsTerminal",
	"LateRepliesCannotChangeTheGrant",
	"OnlyTheCurrentCodeExchangeCanComplete",
	"OnlyTheCurrentRefreshCanComplete",
	"AuthorizationAdvancesTheFence",
	"RefreshRequiresTheCurrentReadyGrant",
	"ReplacementInvalidatesTheGrant",
	"EraseAlwaysEndsTheGrant",
	"SettlingARefreshKeepsTheGrant",
	"OnlyARefusalEndsARefresh",
	"ReconnectAdvancesTheFence",
]

it(
	"proves private OAuth lifecycle fences against stale exchanges and refreshes",
	{ tags: ["acceptance"], timeout: 120_000 },
	async () =>
		Effect.runPromise(
			Effect.gen(function* () {
				const report = yield* Verify.aggregate(OAuthGrant, {
					lock: "./OAuthGrant.verify.lock.json",
					require: { proved: rules },
				})
				yield* Effect.logInfo(Verify.render(report))
				expect(report.rules.map((rule) => [rule.name, rule.standing])).toEqual(
					rules.map((rule) => [rule, "proved"]),
				)
				expect(report.undone).toEqual([])
				expect(report.explored.truncated).toBe(false)
				expect(report.explored.complete).toBeGreaterThanOrEqual(3)
				expect(report.explored.outcomes.every((outcome) => outcome.story !== undefined)).toBe(true)
			}).pipe(Effect.provide(NodeServices.layer)),
		),
)
