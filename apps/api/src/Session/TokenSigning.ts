import * as Cloudflare from "@alchemy.run/cloudflare"
import { Random } from "alchemy/Random"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Context from "effect/Context"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { parseVaultEncryptionKeys } from "../Connection/CustodyCipher.ts"
import { optionalSecret } from "../Secrets.ts"
import { deriveWebhookSigningSecret, WebhookSigningMasterKey } from "../Webhooks/WebhookSigning.ts"

/** The kinds of token that are signed, each with keys of its own. */
export type TokenPurpose = "session" | "download" | "connect"

/** The keys of one kind of token: the first signs, every one verifies. */
export class TokenSigning extends Context.Service<
	TokenSigning,
	(purpose: TokenPurpose) => Effect.Effect<ReadonlyArray<string>>
>()("@checkfu/api/TokenSigning") {}

const TOKEN_SIGNING_KEYS_ENV = "CHECKFU_TOKEN_SIGNING_KEYS"
const GENERATED = "generated"
const MIN_KEY_LENGTH = 32

const TokenSigningSecret = Random("TokenSigningSecret")

/** Reads the ordered key list. `generated` stands for the deployment's own secret, the only key when unset. */
export const parseTokenSigningKeys = (raw: string | null): ReadonlyArray<string> => {
	if (raw === null) {
		return [GENERATED]
	}
	const keys = parseVaultEncryptionKeys(raw)
	if (keys.length === 0) {
		throw new TypeError(
			`Invalid ${TOKEN_SIGNING_KEYS_ENV}: it holds no key. Unset it to use the deployment's own secrets.`,
		)
	}
	if (keys.some((key) => /[;\s]/u.test(key))) {
		throw new TypeError(
			`Invalid ${TOKEN_SIGNING_KEYS_ENV}: a key cannot contain a semicolon or a space. Separate keys with commas.`,
		)
	}
	if (keys.some((key) => key !== GENERATED && key.length < MIN_KEY_LENGTH)) {
		throw new TypeError(
			`Invalid ${TOKEN_SIGNING_KEYS_ENV}: each key needs at least ${MIN_KEY_LENGTH} characters, or is the word ${GENERATED}.`,
		)
	}
	return keys
}

/** The key one kind of token is signed with, made from an entry of the key list. */
export const tokenKey = (purpose: TokenPurpose, root: string) => `checkfu/${purpose}/v1:${root}`

/** The key release 0.0.9 signs these tokens with, derived from the webhook secret. */
const webhookDerivedKey = (mac: Mac.Mac["Service"], master: Mac.Key, purpose: TokenPurpose) =>
	purpose === "connect"
		? deriveWebhookSigningSecret(mac, master, {
				webhookId: "connect-session",
				secretRevision: 1,
				secretSalt: "connect-session-token",
			})
		: Effect.map(
				deriveWebhookSigningSecret(mac, master, {
					webhookId: "session-token",
					secretRevision: 1,
					secretSalt: "session-token",
				}),
				(key) => (purpose === "download" ? tokenKey("download", key) : key),
			)

/** Builds the signing keys from the configured list and the deployment's generated secret. */
export const makeTokenSigning = Effect.fnUntraced(function* (
	configured: ReadonlyArray<string>,
	generated: Effect.Effect<string>,
) {
	const mac = yield* Mac.Mac
	const { key: master } = yield* WebhookSigningMasterKey
	return Effect.fnUntraced(function* (purpose: TokenPurpose) {
		const keys: Array<string> = []
		for (const root of configured) {
			if (root === GENERATED) {
				// This release still signs with the key release 0.0.9 knows, so a copy of the Worker from before the
				// upgrade, or after a rollback, accepts the token. A later release can sign with the generated secret, which every copy accepts by then.
				keys.push(
					yield* webhookDerivedKey(mac, yield* master, purpose),
					tokenKey(purpose, yield* generated),
				)
			} else {
				keys.push(tokenKey(purpose, root))
			}
		}
		return keys
	})
})

const configuredKeys = Effect.orDie(optionalSecret(TOKEN_SIGNING_KEYS_ENV)).pipe(
	Effect.map((keys) => ({
		keys,
		roots: parseTokenSigningKeys(keys === null ? null : Redacted.value(keys)),
	})),
)

/** The key list as a Worker binding, or nothing when it is unset. */
export const tokenSigningEnv = Effect.map(configuredKeys, ({ keys }) =>
	keys === null ? {} : { [TOKEN_SIGNING_KEYS_ENV]: keys },
)

/** Token signing in the deployed Worker. */
export const TokenSigningLive = Layer.effect(
	TokenSigning,
	Effect.gen(function* () {
		const secret = yield* (yield* TokenSigningSecret).text
		const runtime = yield* Cloudflare.Worker
		const { roots } = yield* configuredKeys
		const generated = yield* Effect.cached(
			Effect.map(secret, Redacted.value).pipe(
				Effect.provideService(RuntimeContext, runtime),
				Effect.orDie,
			),
		)
		return yield* makeTokenSigning(roots, generated)
	}),
)

/** Token signing with exactly the given keys. */
export const tokenSigningFor = (...roots: ReadonlyArray<string>) =>
	Layer.succeed(TokenSigning, (purpose) =>
		Effect.succeed(roots.map((root) => tokenKey(purpose, root))),
	)

/** Token signing with one fixed key, for tests. */
export const TokenSigningTest = tokenSigningFor("test-token-signing-key")
