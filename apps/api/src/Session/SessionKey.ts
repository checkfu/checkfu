import { SessionId } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import type { SessionSlot } from "./SessionStore.ts"

const utf8 = new TextEncoder()

/**
 * The ID of a session a workspace keeps under a caller's key. A key's sessions follow one another:
 * once one is archived or deleted, the next create takes the next generation's ID, so no ID is
 * used twice.
 */
export const keyedSessionId = (
	key: string,
	workspaceId: WorkspaceId,
	generation = 0,
): Effect.Effect<SessionId> =>
	Digest.Digest.use((digest) =>
		digest.digestHex(
			Digest.sha256,
			utf8.encode(
				JSON.stringify([
					"key",
					"session",
					"id",
					...(workspaceId === DEFAULT_WORKSPACE_ID ? [] : [workspaceId]),
					key,
					...(generation === 0 ? [] : [generation]),
				]),
			),
		),
	).pipe(
		Effect.map((hash) => SessionId.make(`sess_${hash}`)),
		Effect.provide(Digest.layerWebCrypto),
	)

/** The most generations one key walks; past it a key has been archived or deleted too often. */
const MAX_KEY_GENERATIONS = 1000

/**
 * The first generation from `from` on whose session is live or not opened yet, with the newest archived
 * session before it. Null when a thousand generations were archived or deleted.
 */
export const openGeneration = <E, R, E2, R2>(
	idOf: (generation: number) => Effect.Effect<SessionId, E, R>,
	slotOf: (id: SessionId) => Effect.Effect<SessionSlot, E2, R2>,
	from = 0,
): Effect.Effect<
	{
		readonly id: SessionId
		readonly slot: "free" | "live"
		readonly generation: number
		readonly archived: SessionId | null
	} | null,
	E | E2,
	R | R2
> =>
	Effect.gen(function* () {
		let archived: SessionId | null = null
		for (let generation = from; generation < MAX_KEY_GENERATIONS; generation++) {
			const id = yield* idOf(generation)
			const slot = yield* slotOf(id)
			if (slot === "free" || slot === "live") {
				return { id, slot, generation, archived }
			}
			if (slot === "archived") {
				archived = id
			}
		}
		return null
	})

/** A key whose sessions were archived or deleted more than `MAX_KEY_GENERATIONS` times. */
export class KeyGenerationsExhausted extends Data.TaggedError("KeyGenerationsExhausted")<{
	readonly key: string
}> {}

/**
 * Where a key stands: its live session, or the free ID its next session takes, with the newest
 * archived session before it.
 */
export const keyedSession = <E, R>(
	key: string,
	workspaceId: WorkspaceId,
	slotOf: (id: SessionId) => Effect.Effect<SessionSlot, E, R>,
): Effect.Effect<
	{
		readonly id: SessionId
		readonly slot: "free" | "live"
		readonly archived: SessionId | null
	},
	E | KeyGenerationsExhausted,
	R
> =>
	openGeneration((generation) => keyedSessionId(key, workspaceId, generation), slotOf).pipe(
		Effect.filterOrFail(
			(open) => open !== null,
			() => new KeyGenerationsExhausted({ key }),
		),
	)
