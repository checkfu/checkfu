import { Buffer } from "node:buffer"
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import * as Context from "effect/Context"

export const VAULT_ENCRYPTION_ENVELOPE_PREFIX = "enc:v1:"
export const VAULT_ENCRYPTION_KEY_MISSING_MESSAGE =
	"Cannot store credential because no vault encryption key is configured."
export const VAULT_ENCRYPTION_KEYS_ENV = "CHECKFU_VAULT_ENCRYPTION_KEYS"

/** @public */
export type CustodyOpenResult =
	| {
			readonly ok: true
			readonly value: string
			/** False when an older key opened it; a rotation seals it again under the active key. */
			readonly primary: boolean
	  }
	| { readonly ok: false; readonly reason: "locked" }

export interface CustodyCipherService {
	readonly seal: (plaintext: string, aad: string) => string
	readonly open: (stored: string, aad: string) => CustodyOpenResult
	readonly isSealed: (stored: string) => boolean
	/** Tells keys apart without giving them away: the same for two ciphers that seal with the same key. */
	readonly activeKeyId?: () => string
}

const sealCapabilities = new WeakMap<CustodyCipherService, () => boolean>()

export const withCustodySealCapability = (
	cipher: CustodyCipherService,
	canSeal: () => boolean,
): CustodyCipherService => {
	sealCapabilities.set(cipher, canSeal)
	return cipher
}

export const plaintextCustodyCipher: CustodyCipherService = withCustodySealCapability(
	{
		seal: (plaintext) => plaintext,
		open: (stored) => ({ ok: true, value: stored, primary: true }),
		isSealed: () => false,
	},
	() => false,
)

export const unconfiguredCustodyCipher: CustodyCipherService = withCustodySealCapability(
	{
		seal: () => {
			throw new Error(VAULT_ENCRYPTION_KEY_MISSING_MESSAGE)
		},
		open: (stored) =>
			stored.startsWith("enc:")
				? { ok: false, reason: "locked" }
				: { ok: true, value: stored, primary: true },
		isSealed: (stored) => stored.startsWith("enc:"),
	},
	() => false,
)

export const canSealCustody = (cipher: CustodyCipherService): boolean => {
	const check = sealCapabilities.get(cipher)
	return check !== undefined
		? check()
		: cipher !== unconfiguredCustodyCipher && cipher !== plaintextCustodyCipher
}

export const parseVaultEncryptionKeys = (raw: string | null | undefined): ReadonlyArray<string> => {
	if (raw === null || raw === undefined) {
		return []
	}
	const seen = new Set<string>()
	const keys: Array<string> = []
	for (const part of raw.split(",")) {
		const trimmed = part.trim()
		if (trimmed.length === 0 || seen.has(trimmed)) {
			continue
		}
		seen.add(trimmed)
		keys.push(trimmed)
	}
	return keys
}

const deriveCustodyKey = (secret: string): Buffer =>
	createHash("sha256").update(`checkfu.custody.v1:${secret}`, "utf8").digest()

const cleanVaultEncryptionKeys = (keys: ReadonlyArray<string>): ReadonlyArray<string> => {
	const seen = new Set<string>()
	const cleaned: Array<string> = []
	for (const key of keys) {
		const trimmed = key.trim()
		if (trimmed.length === 0 || seen.has(trimmed)) {
			continue
		}
		seen.add(trimmed)
		cleaned.push(trimmed)
	}
	return cleaned
}

const isAesGcmSealed = (stored: string): boolean =>
	stored.startsWith(VAULT_ENCRYPTION_ENVELOPE_PREFIX)

export const makeAesGcmCustodyCipher = (options: {
	readonly keys: ReadonlyArray<string>
	readonly mode?: "encrypt" | "decrypt_only"
}): CustodyCipherService => {
	const mode = options.mode ?? "encrypt"
	const cleaned = cleanVaultEncryptionKeys(options.keys)
	if (cleaned.length === 0 && mode !== "decrypt_only") {
		return unconfiguredCustodyCipher
	}
	const keyBuffers = cleaned.map(deriveCustodyKey)
	const seal = (plaintext: string, aad: string): string => {
		if (mode === "decrypt_only") {
			return plaintext
		}
		const active = keyBuffers[0]
		if (active === undefined) {
			throw new Error(VAULT_ENCRYPTION_KEY_MISSING_MESSAGE)
		}
		const iv = randomBytes(12)
		const cipher = createCipheriv("aes-256-gcm", active, iv)
		cipher.setAAD(Buffer.from(aad, "utf8"))
		const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
		const tag = cipher.getAuthTag()
		return `${VAULT_ENCRYPTION_ENVELOPE_PREFIX}${iv.toString("base64")}:${Buffer.concat([encrypted, tag]).toString("base64")}`
	}
	const open = (stored: string, aad: string): CustodyOpenResult => {
		if (!stored.startsWith(VAULT_ENCRYPTION_ENVELOPE_PREFIX)) {
			return stored.startsWith("enc:")
				? { ok: false, reason: "locked" }
				: { ok: true, value: stored, primary: true }
		}
		const rest = stored.slice(VAULT_ENCRYPTION_ENVELOPE_PREFIX.length)
		const colon = rest.indexOf(":")
		if (colon <= 0 || rest.indexOf(":", colon + 1) !== -1) {
			return { ok: false, reason: "locked" }
		}
		const iv = Buffer.from(rest.slice(0, colon), "base64")
		const combined = Buffer.from(rest.slice(colon + 1), "base64")
		if (iv.length !== 12 || combined.length < 16) {
			return { ok: false, reason: "locked" }
		}
		const ciphertext = combined.subarray(0, combined.length - 16)
		const tag = combined.subarray(combined.length - 16)
		const aadBuffer = Buffer.from(aad, "utf8")
		for (const [index, key] of keyBuffers.entries()) {
			try {
				const decipher = createDecipheriv("aes-256-gcm", key, iv)
				decipher.setAAD(aadBuffer)
				decipher.setAuthTag(tag)
				const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
					"utf8",
				)
				return { ok: true, value: plain, primary: index === 0 }
			} catch {
				// Try the next key.
			}
		}
		return { ok: false, reason: "locked" }
	}
	return withCustodySealCapability(
		{
			seal,
			open,
			isSealed: isAesGcmSealed,
			activeKeyId: () =>
				keyBuffers[0] === undefined
					? "none"
					: createHash("sha256")
							.update("checkfu.custody.id.v1:")
							.update(keyBuffers[0])
							.digest("hex"),
		},
		() => mode !== "decrypt_only" && keyBuffers.length > 0,
	)
}

export const CustodyCipher = Context.Reference<CustodyCipherService>("@checkfu/api/CustodyCipher", {
	defaultValue: () => unconfiguredCustodyCipher,
})

export interface CustodyEncryption {
	readonly cipher: CustodyCipherService
	readonly scope: string
}

export const defaultCustodyEncryption: CustodyEncryption = {
	cipher: unconfiguredCustodyCipher,
	scope: "",
}

export type CustodyRewrapDirection = "seal" | "rotate" | "open"

export interface CustodyRewrapResult {
	readonly updated: number
	readonly skipped: number
	readonly locked: number
}

/** Raise it with every sweep step added, so a holder still on code without that step is told apart. */
const SWEEP_STEPS = 1

/** What a holder's sweep answers: its counts, and the steps and active key it ran with. */
export interface CustodyHolderSweep extends CustodyRewrapResult {
	readonly ran?: string
}

const sweepRun = (cipher: CustodyCipherService): string =>
	`${SWEEP_STEPS}:${cipher.activeKeyId?.() ?? "none"}`

export const holderSweep = (
	cipher: CustodyCipherService,
	result: CustodyRewrapResult,
): CustodyHolderSweep => ({ ...result, ran: sweepRun(cipher) })

/**
 * A holder can run the previous deploy's code and keys for a while. Its counts say nothing about the current key, so
 * all it holds, or at least one secret, counts as locked until it runs what the caller runs.
 */
export const checkedSweep = (
	cipher: CustodyCipherService,
	{ updated, skipped, locked, ran }: CustodyHolderSweep,
): CustodyRewrapResult =>
	ran === sweepRun(cipher)
		? { updated, skipped, locked }
		: { updated: 0, skipped: 0, locked: Math.max(1, updated + skipped + locked) }

export const CREDENTIAL_LOCKED_MESSAGE =
	"This credential is locked because its encryption key is unavailable."

export type CustodyValueRewrap =
	| { readonly status: "updated"; readonly value: string }
	| { readonly status: "skipped" }
	| { readonly status: "locked" }

export const rewrapCustodyValue = (
	cipher: CustodyCipherService,
	stored: string,
	aad: string,
	direction: CustodyRewrapDirection,
): CustodyValueRewrap => {
	const opened = cipher.open(stored, aad)
	if (!opened.ok) {
		return { status: "locked" }
	}
	if (direction === "open") {
		return cipher.isSealed(stored)
			? { status: "updated", value: opened.value }
			: { status: "skipped" }
	}
	if (cipher.isSealed(stored) && (direction === "seal" || opened.primary)) {
		return { status: "skipped" }
	}
	const sealed = cipher.seal(opened.value, aad)
	if (!cipher.isSealed(sealed)) {
		return { status: "skipped" }
	}
	return sealed === stored ? { status: "skipped" } : { status: "updated", value: sealed }
}

export const sumRewrapResults = (
	results: ReadonlyArray<CustodyRewrapResult>,
): CustodyRewrapResult => {
	let updated = 0
	let skipped = 0
	let locked = 0
	for (const result of results) {
		updated += result.updated
		skipped += result.skipped
		locked += result.locked
	}
	return { updated, skipped, locked }
}
