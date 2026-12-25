import type * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import { sha256Json } from "../ResourceIds.ts"
import type { TenantAgentRecord } from "../Tenant/TenantResourceStore.ts"

/** Stable across sessions for a known actor, and across retries for an anonymous session. */
export const takesCandidate = (
	digest: Digest.Digest["Service"],
	split: { readonly id: string; readonly share: number },
	traffic: { readonly id: string; readonly actor: string | undefined },
) =>
	Effect.map(
		sha256Json(digest, [
			split.id,
			traffic.actor === undefined ? "session" : "actor",
			traffic.actor ?? traffic.id,
		]),
		(hash) => Number.parseInt(hash.slice(0, 8), 16) / 2 ** 32 < split.share / 100,
	)

/** The version for work that names none and is no part of an experiment: a candidate waits for its decision. */
export const settledVersion = (head: Pick<TenantAgentRecord, "version" | "experiment">) =>
	head.experiment?.baseline ?? head.version

/**
 * The version a new session takes when it names none. A running experiment splits the traffic, and a session
 * outside the traffic takes the settled version. `experimentId` names the experiment the session counts in.
 */
export const unpinnedVersion = Effect.fnUntraced(function* (
	digest: Digest.Digest["Service"],
	head: Pick<TenantAgentRecord, "version" | "experiment">,
	traffic: { readonly id: string; readonly actor: string | undefined } | undefined,
) {
	const split = head.experiment
	if (split === undefined || traffic === undefined) {
		return { version: settledVersion(head) }
	}
	const version = (yield* takesCandidate(digest, split, traffic)) ? head.version : split.baseline
	return { version, experimentId: split.id }
})
