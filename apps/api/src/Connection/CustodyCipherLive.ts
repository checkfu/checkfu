import * as Cloudflare from "@alchemy.run/cloudflare"
import { Random } from "alchemy/Random"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { optionalSecret } from "../Secrets.ts"
import {
	CustodyCipher,
	VAULT_ENCRYPTION_KEYS_ENV,
	canSealCustody,
	makeAesGcmCustodyCipher,
	parseVaultEncryptionKeys,
	unconfiguredCustodyCipher,
	withCustodySealCapability,
} from "./CustodyCipher.ts"
import type { CustodyCipherService } from "./CustodyCipher.ts"

export const VaultEncryptionSecret = Random("VaultEncryptionSecret")

export const vaultEncryptionEnv = Effect.map(optionalSecret(VAULT_ENCRYPTION_KEYS_ENV), (custom) =>
	custom === null ? {} : { [VAULT_ENCRYPTION_KEYS_ENV]: custom },
).pipe(Effect.orDie)

export const CustodyCipherLive = Layer.effect(
	CustodyCipher,
	Effect.gen(function* () {
		const secret = yield* (yield* VaultEncryptionSecret).text
		const runtime = yield* Cloudflare.Worker
		const custom = yield* optionalSecret(VAULT_ENCRYPTION_KEYS_ENV).pipe(Effect.orDie)
		const services = yield* Effect.context<never>()
		const runSync = Effect.runSyncWith(services)
		let resolved: CustodyCipherService | undefined
		const current = (): CustodyCipherService => {
			if (resolved !== undefined) {
				return resolved
			}
			const rawDefault: unknown = runSync(
				secret.pipe(Effect.provideService(RuntimeContext, runtime), Effect.orDie),
			)
			const unwrappedDefault = Redacted.isRedacted(rawDefault)
				? Redacted.value(rawDefault)
				: rawDefault
			const defaultSecret = typeof unwrappedDefault === "string" ? unwrappedDefault : null
			const customKeys = custom === null ? [] : parseVaultEncryptionKeys(Redacted.value(custom))
			const defaultKeys = parseVaultEncryptionKeys(defaultSecret)
			const keys = [...customKeys, ...defaultKeys]
			resolved = keys.length === 0 ? unconfiguredCustodyCipher : makeAesGcmCustodyCipher({ keys })
			return resolved
		}
		return withCustodySealCapability(
			{
				seal: (plaintext, aad) => current().seal(plaintext, aad),
				open: (stored, aad) => current().open(stored, aad),
				isSealed: (stored) => current().isSealed(stored),
				activeKeyId: () => current().activeKeyId?.() ?? "none",
			},
			() => canSealCustody(current()),
		)
	}),
)

export const CustodyCipherTest = Layer.succeed(
	CustodyCipher,
	makeAesGcmCustodyCipher({ keys: ["test-vault-encryption-key"] }),
)
