import { Story } from "@alchemy.run/domain/Story"
import * as Verify from "@alchemy.run/domain/Verify"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { ListingStore } from "../src/Listing/ListingStore.ts"
import { ExpirePreviousWebhookSecrets } from "../src/Webhook/ExpirePreviousWebhookSecrets.policy.ts"
import { ListWebhooksLive } from "../src/Webhook/ListWebhooks.query.ts"
import { WebhookListingLive } from "../src/Webhook/WebhookListing.projection.ts"
import { Webhooks, WebhooksDomainApi } from "../src/Webhooks.model.ts"
import { PROOF_INSTANCES } from "./proof-instances.ts"

const story = Story.make(Webhooks, {
	layer: Layer.mergeAll(
		ExpirePreviousWebhookSecrets.toLayer(Effect.succeed(() => Effect.void)),
		WebhookListingLive,
		ListWebhooksLive,
	).pipe(Layer.provide(ListingStore.memory)),
})

const STANDING = {
	"WebhookEndpoint.StatusIsKnown": "proved",
	"WebhookEndpoint.CreatedExactlyWhenRevised": "proved",
	"WebhookEndpoint.LiveEndpointHoldsSecretSalt": "proved",
	"WebhookEndpoint.LiveEndpointUsesHttps": "proved",
	"WebhookEndpoint.DeletedHoldsNoSecrets": "proved",
	"WebhookEndpoint.PreviousSecretConsistency": "proved",
	"WebhookEndpoint.FailureWindowOrdered": "proved",
	"WebhookEndpoint.NoWindowImpliesZeroConsecutiveFailures": "proved",
	"WebhookEndpoint.CreatedNeverReturnsToUninitialized": "proved",
	"WebhookEndpoint.DeletedStaysDeleted": "proved",
	"WebhookEndpoint.SecretRevisionMonotonic": "proved",
	"WebhookEndpoint.OnlyCreateOrRotateChangesSecretRevision": "proved",
	"WebhookEndpoint.DefinitionRevisionMonotonic": "proved",
	"WebhookEndpoint.StaleOrInactiveOutcomeIgnored": "proved",
	"WebhookEndpoint.RedirectImmediatelyDisablesActiveEndpoint": "proved",
	"WebhookEndpoint.SustainedFailureDisablesActiveEndpoint": "proved",
	"WebhookEndpoint.OnlyAFullFailureWindowDisablesForFailure": "proved",
	"WebhookEndpoint.ADeliveryAfterTheLastFailureClearsHealth": "proved",
	"WebhookEndpoint.ARotationKeepsTheOldSecretForTheGracePeriod": "proved",
	"WebhookEndpoint.AResumeStartsANewDefinitionRevision": "proved",
	"WebhookEndpoint.OnlyResumeOrReactivationActivates": "proved",
	"WebhookEndpoint.StaleSecretExpiryLeavesPreviousSecretUntouched": "proved",
	"WebhookEndpoint.ClaimingKeyChangesNoState": "proved",
	"WebhookEndpoint.UpdateReactivationRecordsTheStatusChange": "proved",
	"WebhookEndpoint.UpdateKeepsWhatItDoesNotName": "proved",
	"WebhookEndpoint.UnchangedUpdateKeepsDeliveryHealth": "proved",
	"WebhookEndpoint.PredatingSuccessLeavesFailureWindowUntouched": "proved",
	"WebhookEndpoint.ActiveGracePeriodNotOverwritten": "proved",
	"WebhookEndpoint.WorkspaceImmutable": "proved",
	"Webhooks.SubscriptionHistoryMatchesEndpoint": "checked",
	"Webhooks.AnEndpointIsCreated": "reached",
	"Webhooks.AnEndpointRotatesItsSecret": "reached",
	"Webhooks.AnEndpointExpiresItsPreviousSecret": "reached",
	"Webhooks.AnEndpointIsPaused": "reached",
	"Webhooks.AnEndpointIsDisabledByRedirect": "reached",
	"Webhooks.AnEndpointIsDisabledBySustainedFailure": "reached",
	"Webhooks.AnEndpointIsDeleted": "reached",
} as const

const PROVED = Object.entries(STANDING)
	.filter(([, standing]) => standing === "proved")
	.map(([name]) => name)

describe("Webhooks model Z3 formal verification", () => {
	it.live(
		"proves WebhookEndpoint transitions and checks subscription history",
		() =>
			Effect.gen(function* () {
				const report = yield* Verify.model(Webhooks, {
					apis: [WebhooksDomainApi],
					story,
					instances: PROOF_INSTANCES,
					depth: 3,
					walks: { count: 50 },
					allow: { skipped: ["ExpirePreviousWebhookSecrets"] },
					lock: "./Webhooks.verify.lock.json",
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
				expect(report.explored.skipped.map((skipped) => skipped.policy)).toEqual([
					"ExpirePreviousWebhookSecrets",
				])
				expect(report.explored.truncated).toBe(false)
				expect(report.explored.complete).toBe(3)
				expect(report.explored.disagreements).toEqual([])
				expect(report.explored.agreement.compared).toBeGreaterThan(0)
			}).pipe(Effect.provide(NodeServices.layer)),
		300_000,
	)
})
