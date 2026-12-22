import { LIST_PAGE_MAX, containsListingTime, listingCursor } from "@checkfu/domain/Listing"
import type { ListingOrder } from "@checkfu/domain/Listing"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import type { Session } from "./Api.ts"
import { creationTimeRange, listPage } from "./Listing.ts"
import type { ListQuery } from "./Listing.ts"

const sessionPageMarker = /^(\d{1,15}):~(asc|desc)-(next|prev)~([^/\\]+)$/u

const sessionPageToken = (
	cursor: string | null,
	order: ListingOrder,
	direction: "next" | "prev",
) => {
	if (cursor === null) {
		return null
	}
	const separator = cursor.indexOf(":")
	return `${cursor.slice(0, separator)}:~${order}-${direction}~${cursor.slice(separator + 1)}`
}

const sessionPagePosition = (
	session: { readonly id: string; readonly created_at: DateTime.Utc } | undefined,
) =>
	session === undefined
		? null
		: listingCursor({ id: session.id, created_at: DateTime.toEpochMillis(session.created_at) })

interface SessionPage {
	readonly dates: ReturnType<typeof creationTimeRange>
	readonly order: ListingOrder
	readonly previous: boolean
	readonly cursor: string | undefined
	readonly limit: number
	readonly filterMetadata: boolean
}

export const parseSessionPage = (
	query: Pick<ListQuery, "limit" | "order" | "page"> &
		Parameters<typeof creationTimeRange>[0] & { readonly metadata?: ReadonlyArray<string> },
): Result.Result<SessionPage, string> => {
	const dates = creationTimeRange(query)
	const marker = query.page === undefined ? null : sessionPageMarker.exec(query.page)
	if (query.page !== undefined && marker === null) {
		return Result.fail("Invalid Session page cursor.")
	}
	if (marker !== null && query.order !== undefined && marker[2] !== query.order) {
		return Result.fail("The page cursor was issued for a different order.")
	}
	if (marker !== null && !containsListingTime(Number(marker[1]), dates)) {
		return Result.fail("The page cursor is outside the requested creation time range.")
	}
	return Result.succeed({
		dates,
		order: query.order ?? (marker?.[2] === "asc" ? "asc" : "desc"),
		previous: marker?.[3] === "prev",
		cursor: marker === null ? undefined : `${marker[1]}:${marker[4]}`,
		limit: query.limit ?? 50,
		filterMetadata: (query.metadata?.length ?? 0) > 0,
	})
}

type Batch = {
	readonly page: { readonly data: ReadonlyArray<Session>; readonly next_page: string | null }
	readonly lastScanned: string | undefined
}

export const readSessionPage = <E, R>(
	{ order, previous, cursor, limit, filterMetadata }: SessionPage,
	scan: (window: {
		readonly order: ListingOrder
		readonly page?: string
		readonly limit: number
	}) => Effect.Effect<Batch, E, R>,
) =>
	Effect.gen(function* () {
		const reverse = order === "asc" ? "desc" : "asc"
		// Metadata is only available after hydration. Bound each direction independently.
		const read = (direction: ListingOrder, start: string | undefined, want: number) =>
			Effect.gen(function* () {
				const data: Array<Session> = []
				let after = start
				let lastScanned: string | undefined
				let remaining = filterMetadata ? 4 : 1
				while (true) {
					remaining--
					const { page, lastScanned: last } = yield* scan({
						order: direction,
						limit: filterMetadata ? LIST_PAGE_MAX : want,
						...(after === undefined ? {} : { page: after }),
					})
					lastScanned = last ?? lastScanned
					const room = want - data.length
					if (page.data.length > room) {
						data.push(...page.data.slice(0, room))
						const position = sessionPagePosition(data.at(-1))
						return { page: listPage(data, position), lastScanned: position ?? undefined }
					}
					data.push(...page.data)
					if (page.next_page === null || data.length === want || remaining === 0) {
						return { page: listPage(data, page.next_page), lastScanned }
					}
					after = page.next_page
				}
			})
		const { page, lastScanned } = yield* read(previous ? reverse : order, cursor, limit)
		const data = previous ? page.data.toReversed() : page.data
		const edge = sessionPagePosition(previous ? data.at(-1) : data[0]) ?? lastScanned ?? cursor
		let opposite: string | null = null
		if (cursor !== undefined && edge !== undefined) {
			const { page: probe } = yield* read(previous ? order : reverse, edge, 1)
			if (probe.data.length > 0 || probe.next_page !== null) {
				opposite = edge
			}
		}
		return {
			data,
			next_page: sessionPageToken(previous ? opposite : page.next_page, order, "next"),
			prev_page: sessionPageToken(previous ? page.next_page : opposite, order, "prev"),
		}
	})
