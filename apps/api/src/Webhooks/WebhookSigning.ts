import * as Cloudflare from "@alchemy.run/cloudflare"
import { signStandardWebhook as signDelivery } from "@checkfu/integrations/webhooks"
import { Random } from "alchemy/Random"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Mac from "effect/crypto/Mac"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Base64 from "effect/encoding/Base64"
import * as Hex from "effect/encoding/Hex"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"

const WebhookSigningSecret = Random("WebhookSigningSecret")

export const WEBHOOK_SECRET_PREFIX = "whsec_"

export const STANDARD_WEBHOOK_HEADERS = {
	id: "webhook-id",
	timestamp: "webhook-timestamp",
	signature: "webhook-signature",
} as const

export interface WebhookSigningMasterKeyService {
	readonly key: Effect.Effect<Mac.Key>
	readonly resolveSecret?: WebhookSigningSecretResolver
}

export class WebhookSigningMasterKey extends Context.Service<
	WebhookSigningMasterKey,
	WebhookSigningMasterKeyService
>()("@checkfu/api/WebhookSigningMasterKey") {}

const utf8 = new TextEncoder()

export const makeWebhookMasterKey = (secret: string): Effect.Effect<Mac.Key> =>
	Mac.key(Mac.hmacSha256, utf8.encode(secret)).pipe(Effect.orDie)

/** @public */
export const webhookSigningMasterKeyFor = (secret: string) =>
	Layer.effect(
		WebhookSigningMasterKey,
		Effect.map(makeWebhookMasterKey(secret), (key) => ({ key: Effect.succeed(key) })),
	)

const TEST_WEBHOOK_SIGNING_MASTER_KEY = "test-webhook-signing-master-key"

export const WebhookSigningMasterKeyTest = webhookSigningMasterKeyFor(
	TEST_WEBHOOK_SIGNING_MASTER_KEY,
)

export const WebhookSigningMasterKeyLive = Layer.effect(
	WebhookSigningMasterKey,
	Effect.gen(function* () {
		const secret = yield* (yield* WebhookSigningSecret).text
		const runtime = yield* Cloudflare.Worker
		const resolved = yield* Effect.cached(
			Effect.gen(function* () {
				return yield* makeWebhookMasterKey(Redacted.value(yield* secret))
			}).pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie),
		)
		return { key: resolved }
	}),
)

export const newWebhookSecretSalt = (
	random: SecureRandom.SecureRandom["Service"],
): Effect.Effect<string> => Effect.map(random.randomBytes(16), (bytes) => Hex.encode(bytes))

export interface DeriveWebhookSecretInput {
	readonly webhookId: string
	readonly secretRevision: number
	readonly secretSalt: string
}

/** Return undefined for native salts. Fail if retained signing material cannot be resolved. */
export type WebhookSigningSecretResolver = (
	input: DeriveWebhookSecretInput & { readonly workspaceId: string },
) => Effect.Effect<string | undefined>

export const deriveWebhookSigningSecret = (
	mac: Mac.Mac["Service"],
	masterKey: Mac.Key,
	input: DeriveWebhookSecretInput,
): Effect.Effect<string> =>
	Effect.map(
		mac
			.sign(
				masterKey,
				utf8.encode(
					`checkfu.webhook.secret.v1:${input.webhookId}:${input.secretRevision}:${input.secretSalt}`,
				),
			)
			.pipe(Effect.orDie),
		(bytes) => `${WEBHOOK_SECRET_PREFIX}${Base64.encode(bytes)}`,
	)

export interface SignStandardWebhookInput {
	readonly secrets: ReadonlyArray<string>
	readonly webhookId: string
	readonly timestampSeconds: number
	readonly payload: string
}

export const signStandardWebhook = ({
	secrets,
	webhookId,
	timestampSeconds,
	payload,
}: SignStandardWebhookInput): Effect.Effect<string> =>
	Effect.promise(() => signDelivery({ id: webhookId, timestampSeconds, payload, secrets }))
