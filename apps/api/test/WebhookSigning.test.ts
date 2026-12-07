import { generateWebhookSecret, verifyStandardWebhook } from "@checkfu/integrations/webhooks"
import { verifyWebhookSignature } from "@checkfu/sdk"
import { describe, expect, it } from "@effect/vitest"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import {
	WEBHOOK_SECRET_PREFIX,
	deriveWebhookSigningSecret,
	makeWebhookMasterKey,
	newWebhookSecretSalt,
	signStandardWebhook,
} from "../src/Webhooks/WebhookSigning.ts"

const CryptoLive = Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto))

describe("WebhookSigning (Standard Webhooks HMAC-SHA256)", () => {
	it.effect(
		"derives deterministic whsec_ secrets isolated by webhook id, revision, salt, and master key",
		() =>
			Effect.gen(function* () {
				const mac = yield* Mac.Mac
				const random = yield* SecureRandom.SecureRandom
				const masterA = yield* makeWebhookMasterKey("master-secret-a")
				const masterB = yield* makeWebhookMasterKey("master-secret-b")
				const salt1 = yield* newWebhookSecretSalt(random)
				const salt2 = yield* newWebhookSecretSalt(random)

				expect(salt1).toMatch(/^[0-9a-f]{32}$/)
				expect(salt1).not.toBe(salt2)

				const s1 = yield* deriveWebhookSigningSecret(mac, masterA, {
					webhookId: "whe_001",
					secretRevision: 1,
					secretSalt: salt1,
				})
				const s1Again = yield* deriveWebhookSigningSecret(mac, masterA, {
					webhookId: "whe_001",
					secretRevision: 1,
					secretSalt: salt1,
				})
				const sRev2 = yield* deriveWebhookSigningSecret(mac, masterA, {
					webhookId: "whe_001",
					secretRevision: 2,
					secretSalt: salt1,
				})
				const sOtherSalt = yield* deriveWebhookSigningSecret(mac, masterA, {
					webhookId: "whe_001",
					secretRevision: 1,
					secretSalt: salt2,
				})
				const sOtherId = yield* deriveWebhookSigningSecret(mac, masterA, {
					webhookId: "whe_002",
					secretRevision: 1,
					secretSalt: salt1,
				})
				const sOtherMaster = yield* deriveWebhookSigningSecret(mac, masterB, {
					webhookId: "whe_001",
					secretRevision: 1,
					secretSalt: salt1,
				})

				expect(s1.startsWith(WEBHOOK_SECRET_PREFIX)).toBe(true)
				expect(s1).toBe(s1Again)
				expect(new Set([s1, sRev2, sOtherSalt, sOtherId, sOtherMaster]).size).toBe(5)
			}).pipe(Effect.provide(CryptoLive)),
	)

	it.effect(
		"signs and verifies single and dual-secret rotation headers with replay tolerance",
		() =>
			Effect.gen(function* () {
				const mac = yield* Mac.Mac
				const master = yield* makeWebhookMasterKey("master-secret")
				const oldSecret = yield* deriveWebhookSigningSecret(mac, master, {
					webhookId: "whe_rot",
					secretRevision: 1,
					secretSalt: "0123456789abcdef0123456789abcdef",
				})
				const newSecret = yield* deriveWebhookSigningSecret(mac, master, {
					webhookId: "whe_rot",
					secretRevision: 2,
					secretSalt: "fedcba9876543210fedcba9876543210",
				})
				const thirdSecret = yield* deriveWebhookSigningSecret(mac, master, {
					webhookId: "whe_rot",
					secretRevision: 3,
					secretSalt: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				})

				const payload = JSON.stringify({ id: "evt_1", type: "session.status_idle", data: {} })
				const timestampSeconds = 1_767_225_600
				const nowSeconds = timestampSeconds + 10

				const dualHeader = yield* signStandardWebhook({
					secrets: [newSecret, oldSecret],
					webhookId: "wdel_1",
					timestampSeconds,
					payload,
				})
				expect(dualHeader.split(" ")).toHaveLength(2)
				expect(dualHeader.split(" ").every((part) => part.startsWith("v1,"))).toBe(true)

				const headers = new Headers({
					"webhook-id": "wdel_1",
					"webhook-timestamp": String(timestampSeconds),
					"webhook-signature": dualHeader,
				})
				const verify = yield* Effect.forEach([newSecret, oldSecret, thirdSecret], (secret) =>
					Effect.promise(() => verifyWebhookSignature(payload, headers, { secret, nowSeconds })),
				)
				expect(verify).toEqual([true, true, false])

				const wrongId = new Headers(headers)
				wrongId.set("webhook-id", "wdel_other")
				const wrongTimestamp = new Headers(headers)
				wrongTimestamp.set("webhook-timestamp", String(timestampSeconds + 1))
				const options = { secret: newSecret, nowSeconds }
				const modified = yield* Effect.forEach(
					[
						{ body: `${payload} `, headers, nowSeconds },
						{ body: payload, headers: wrongId, nowSeconds },
						{ body: payload, headers: wrongTimestamp, nowSeconds },
						{ body: payload, headers, nowSeconds: timestampSeconds + 301 },
					],
					(input) =>
						Effect.promise(() =>
							verifyWebhookSignature(input.body, input.headers, {
								...options,
								nowSeconds: input.nowSeconds,
							}),
						),
				)
				expect(modified).toEqual([false, false, false, false])
			}).pipe(Effect.provide(CryptoLive)),
	)

	it("agrees with both verifiers on exact bytes across random payloads", async () => {
		const timestampSeconds = 1_767_225_600
		const verifyOptions = { nowMs: timestampSeconds * 1000 }
		const secret = generateWebhookSecret()
		const encoder = new TextEncoder()
		for (let index = 0; index < 100; index++) {
			const random = crypto.getRandomValues(new Uint8Array((index % 64) + 1))
			const payload = JSON.stringify({ index, fixture: "café", bytes: Array.from(random) })
			const webhookId = `evt_${index}`
			const signature = await Effect.runPromise(
				signStandardWebhook({
					secrets: [secret],
					webhookId,
					timestampSeconds,
					payload,
				}),
			)
			const headers = new Headers({
				"webhook-id": webhookId,
				"webhook-timestamp": String(timestampSeconds),
				"webhook-signature": signature,
			})
			const body = encoder.encode(payload)
			const changed = body.slice()
			changed[0] = (changed[0] ?? 0) ^ 1
			expect(
				await verifyWebhookSignature(body, headers, { secret, nowSeconds: timestampSeconds }),
			).toBe(true)
			expect(await verifyStandardWebhook({ body, headers }, secret, verifyOptions)).toMatchObject({
				ok: true,
				id: webhookId,
			})
			expect(
				await verifyWebhookSignature(changed, headers, { secret, nowSeconds: timestampSeconds }),
			).toBe(false)
			expect(
				await verifyStandardWebhook({ body: changed, headers }, secret, verifyOptions),
			).toEqual({ ok: false, reason: "signature" })
		}
	})
})
