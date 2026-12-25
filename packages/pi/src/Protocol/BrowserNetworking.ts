import * as Schema from "effect/Schema"
import { isLocalOrPrivateHost } from "@checkfu/sdk/WebhookUrl"
import { NonEmptyString } from "./ProtocolSchemas.ts"
import type { EnvironmentNetworking } from "./ProtocolSchemas.ts"

const BARE_HOSTNAME =
	/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u

/** Validation error when an environment enables a cloud browser under limited networking without public hosts. */
export const BROWSER_LIMITED_NETWORKING_PROBLEM =
	"An environment with a cloud browser and limited networking requires at least one public hostname in networking.allowed_hosts."

/** Tool refusal message returned when the browser fails closed under restricted or missing networking. */
export const BROWSER_NETWORKING_BLOCKED =
	"The session's environment does not allow the browser to reach any host. Add public hostnames to networking.allowed_hosts or switch networking to unrestricted."

/** Persisted browser egress guardrail policy derived from the environment's networking configuration. */
export const BrowserNetworkingPolicy = Schema.Union([
	Schema.Struct({ type: Schema.Literal("unrestricted") }),
	Schema.Struct({
		type: Schema.Literal("limited"),
		allowed_domains: Schema.Array(NonEmptyString),
	}),
	Schema.Struct({ type: Schema.Literal("blocked") }),
	Schema.Struct({ type: Schema.Literal("cdp") }),
])
export type BrowserNetworkingPolicy = typeof BrowserNetworkingPolicy.Type

/**
 * Extracts normalized, deduplicated bare public hostnames suitable for Browser Run
 * `guardrails.allowedDomains`. Rejects URLs, ports, paths, wildcards, single-label names,
 * localhost, private/reserved IP addresses, and internal/local domains.
 */
export const browserAllowedDomainsOf = (hosts: ReadonlyArray<string>): ReadonlyArray<string> => {
	const seen = new Set<string>()
	const domains: Array<string> = []
	for (const raw of hosts) {
		const trimmed = raw.trim().toLowerCase().replace(/\.+$/u, "")
		if (trimmed.length === 0 || !BARE_HOSTNAME.test(trimmed)) {
			continue
		}
		if (!URL.canParse(`https://${trimmed}`)) {
			continue
		}
		const canonical = new URL(`https://${trimmed}`).hostname
		if (canonical !== trimmed || isLocalOrPrivateHost(canonical)) {
			continue
		}
		if (!seen.has(canonical)) {
			seen.add(canonical)
			domains.push(canonical)
		}
	}
	return domains
}

/**
 * Computes the runtime browser guardrail policy for an environment's networking configuration.
 * Fails closed (`blocked`) when networking is missing/null or when `limited` networking
 * permits no valid public browser hostnames.
 */
export const browserNetworkingPolicyOf = (
	networking: EnvironmentNetworking | null | undefined,
): BrowserNetworkingPolicy => {
	if (networking === null || networking === undefined) {
		return { type: "blocked" }
	}
	if (networking.type === "unrestricted") {
		return { type: "unrestricted" }
	}
	const allowed_domains = browserAllowedDomainsOf(networking.allowed_hosts)
	return allowed_domains.length === 0 ? { type: "blocked" } : { type: "limited", allowed_domains }
}

/** Canonical comparison key for a `BrowserNetworkingPolicy`, insensitive to host ordering. */
export const browserPolicyKey = (policy: BrowserNetworkingPolicy): string =>
	policy.type === "limited"
		? `limited:${[...policy.allowed_domains].toSorted().join(",")}`
		: policy.type

/**
 * Returns a validation error when an environment enables a cloud browser under limited
 * networking with no usable public hostnames in `allowed_hosts`.
 */
export const browserNetworkingProblem = (
	browser: { readonly type: string } | undefined,
	networking: EnvironmentNetworking | null | undefined,
): string | undefined =>
	browser !== undefined &&
	networking?.type === "limited" &&
	browserAllowedDomainsOf(networking.allowed_hosts).length === 0
		? BROWSER_LIMITED_NETWORKING_PROBLEM
		: undefined
