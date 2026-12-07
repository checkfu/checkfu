import * as Mac from "effect/crypto/Mac"
import * as Schema from "effect/Schema"

export {
	type BodyResult,
	type BoundedBodyFailureReason,
	type BoundedBodyInput,
	type BoundedBodyResult,
	readBoundedBodyBytes,
	readBoundedBodyResult,
} from "./BoundedBody.ts"

export type CanonicalJsonValue =
	| null
	| boolean
	| number
	| string
	| ReadonlyArray<CanonicalJsonValue>
	| { readonly [key: string]: CanonicalJsonValue }

const isJsonArray = (value: CanonicalJsonValue): value is ReadonlyArray<CanonicalJsonValue> =>
	Array.isArray(value)

type CanonicalTask =
	| { readonly kind: "text"; readonly value: string }
	| { readonly kind: "value"; readonly value: CanonicalJsonValue }

/**
 * Deterministic iterative canonical JSON serializer with lexicographically sorted object keys.
 * Builds directly from sorted key lists to avoid JS array-index key hoisting.
 */
export const canonicalJson = (value: CanonicalJsonValue): string => {
	const output: Array<string> = []
	const pending: Array<CanonicalTask> = [{ kind: "value", value }]
	while (pending.length > 0) {
		const task = pending.pop()
		if (task === undefined) {
			continue
		}
		if (task.kind === "text") {
			output.push(task.value)
			continue
		}
		const current = task.value
		if (current === null || typeof current !== "object") {
			output.push(JSON.stringify(current))
			continue
		}
		if (isJsonArray(current)) {
			pending.push({ kind: "text", value: "]" })
			for (let index = current.length - 1; index >= 0; index -= 1) {
				const child = current[index]
				if (child === undefined) {
					continue
				}
				pending.push({ kind: "value", value: child })
				if (index > 0) {
					pending.push({ kind: "text", value: "," })
				}
			}
			pending.push({ kind: "text", value: "[" })
			continue
		}
		const keys = Object.keys(current).toSorted()
		pending.push({ kind: "text", value: "}" })
		for (let index = keys.length - 1; index >= 0; index -= 1) {
			const key = keys[index]
			if (key === undefined) {
				continue
			}
			pending.push(
				{ kind: "value", value: current[key] ?? null },
				{ kind: "text", value: ":" },
				{ kind: "text", value: JSON.stringify(key) },
			)
			if (index > 0) {
				pending.push({ kind: "text", value: "," })
			}
		}
		pending.push({ kind: "text", value: "{" })
	}
	return output.join("")
}

const LegacyIpv4Label = /^(?:[0-9]+|0x[0-9a-f]+)$/u

/** Returns true when a lowercase hostname is localhost, private/local suffix, IP literal, or malformed. */
export const forbiddenHostname = (host: string): boolean =>
	host === "localhost" ||
	host.endsWith(".localhost") ||
	host.endsWith(".local") ||
	host.endsWith(".internal") ||
	host.endsWith(".lan") ||
	host.endsWith(".localdomain") ||
	host.endsWith(".home.arpa") ||
	!host.includes(".") ||
	host.split(".").every((label) => LegacyIpv4Label.test(label)) ||
	host
		.split(".")
		.some(
			(label) =>
				label.length === 0 ||
				label.length > 63 ||
				!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
		) ||
	host.includes(":")

export const PublicHostname = Schema.String.pipe(
	Schema.check(Schema.isMinLength(1)),
	Schema.check(Schema.isMaxLength(253)),
	Schema.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u)),
	Schema.check(
		Schema.makeFilter((host) => !forbiddenHostname(host), {
			identifier: "PublicHostname",
			expected: "a lower-case public DNS hostname, never localhost or an IP literal",
			description: "a lower-case public DNS hostname, never localhost or an IP literal",
		}),
	),
)

export type PublicHostname = typeof PublicHostname.Type

export const isPublicHostname = Schema.is(PublicHostname)

const utf8 = new TextEncoder()

/** Constant-time UTF-8 string equality check using WebCrypto/Effect timingSafeEqual. */
export const equalConstantTime = (left: string, right: string): boolean => {
	const a = utf8.encode(left)
	const b = utf8.encode(right)
	return a.byteLength === b.byteLength && Mac.timingSafeEqual(a, b)
}
