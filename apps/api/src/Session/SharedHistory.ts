import { HISTORY_MAX_TERMS, HISTORY_SEARCH_MATCHES } from "@checkfu/pi/session-protocol"
import * as Effect from "effect/Effect"
import type { HistoryPassage, PassageRequest } from "./SessionHistory.ts"

/** Member sessions that the workspace approved for a single read. */
export interface HistoryScope {
	readonly workspace: string
	readonly actor: string
	readonly ids: ReadonlyArray<string>
	readonly skipped: ReadonlyArray<string>
	readonly more: boolean
}

type Lookup<E, R> = (
	session: string,
	input: PassageRequest,
) => Effect.Effect<ReadonlyArray<HistoryPassage> | null, E, R>

/** Merge by position within each index. Raw relevance scores from different corpora are not comparable. */
export const searchMembers = <E, R>(scope: HistoryScope, query: string, lookup: Lookup<E, R>) =>
	Effect.gen(function* () {
		const terms = query.toLowerCase().trim().split(/\s+/u).slice(0, HISTORY_MAX_TERMS)
		const pages = yield* Effect.forEach(
			scope.ids,
			(id) =>
				lookup(id, { workspace: scope.workspace, actor: scope.actor, terms }).pipe(
					Effect.catchCause(() => Effect.succeed(null)),
					Effect.map((matches) => ({ id, matches })),
				),
			{ concurrency: 8 },
		)
		const skipped = [...scope.skipped]
		const ranked = pages.flatMap(({ id, matches }) => {
			if (matches === null) {
				skipped.push(id)
				return []
			}
			return matches.map((hit, rank) => ({ rank, hit: { session_id: id, ...hit } }))
		})
		return {
			matches: ranked
				.sort((a, b) => a.rank - b.rank)
				.slice(0, HISTORY_SEARCH_MATCHES)
				.map((entry) => entry.hit),
			skipped,
			more: scope.more,
		}
	})

/** Check the resolved grant before touching the requested object, including on a direct read. */
export const readMember = <E, R>(
	scope: HistoryScope,
	id: string,
	seq: number,
	lookup: Lookup<E, R>,
) =>
	Effect.gen(function* () {
		if (!scope.ids.includes(id)) {
			return null
		}
		const hits = yield* lookup(id, { workspace: scope.workspace, actor: scope.actor, seq })
		const hit = hits?.[0]
		return hit === undefined ? null : { session_id: id, ...hit }
	})

/** Resolve the caller's grant afresh, including when reading a previous search hit. */
export const sharedHistoryTool = <E, R>(
	scope: Effect.Effect<HistoryScope | null, E, R>,
	request: { readonly query: string } | { readonly session: string; readonly seq: number },
	lookup: Lookup<E, R>,
) =>
	Effect.gen(function* () {
		const grant = yield* scope
		if (grant === null) {
			return null
		}
		const answer =
			"query" in request
				? yield* searchMembers(grant, request.query, lookup)
				: yield* readMember(grant, request.session, request.seq, lookup)
		return answer === null ? null : JSON.stringify(answer)
	})
