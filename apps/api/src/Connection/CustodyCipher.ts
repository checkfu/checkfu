import * as Context from "effect/Context"

export type CustodyOpenResult =
	| { readonly ok: true; readonly value: string }
	| { readonly ok: false; readonly reason: "locked" }

export interface CustodyCipherService {
	readonly seal: (plaintext: string, aad: string) => string
	readonly open: (stored: string, aad: string) => CustodyOpenResult
	readonly isSealed: (stored: string) => boolean
}

export const plaintextCustodyCipher: CustodyCipherService = {
	seal: (plaintext) => plaintext,
	open: (stored) => ({ ok: true, value: stored }),
	isSealed: () => false,
}

export const CustodyCipher = Context.Reference<CustodyCipherService>("@checkfu/api/CustodyCipher", {
	defaultValue: () => plaintextCustodyCipher,
})

export interface CustodyEncryption {
	readonly cipher: CustodyCipherService
	readonly scope: string
}

export const defaultCustodyEncryption: CustodyEncryption = {
	cipher: plaintextCustodyCipher,
	scope: "",
}

export type CustodyRewrapDirection = "seal" | "rotate" | "open"

export interface CustodyRewrapResult {
	readonly updated: number
	readonly skipped: number
	readonly locked: number
}

export const CREDENTIAL_LOCKED_MESSAGE =
	"This credential is locked because its encryption key is unavailable."

export const rewrapCustodyValue = (
	cipher: CustodyCipherService,
	stored: string,
	aad: string,
	direction: CustodyRewrapDirection,
):
	| { readonly status: "updated"; readonly value: string }
	| { readonly status: "skipped" }
	| { readonly status: "locked" } => {
	const opened = cipher.open(stored, aad)
	if (!opened.ok) {
		return { status: "locked" }
	}
	if (direction === "open") {
		return cipher.isSealed(stored)
			? { status: "updated", value: opened.value }
			: { status: "skipped" }
	}
	if (direction === "seal" && cipher.isSealed(stored)) {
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
