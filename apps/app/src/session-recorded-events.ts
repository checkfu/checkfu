import type { JsonSessionEvent } from "@checkfu/sdk/client"

const EVENTS_PER_PAGE = 20

export const recordedEventsPage = (
	events: ReadonlyArray<JsonSessionEvent>,
	filter: string,
	page: number,
) => {
	const types = [...new Set(events.map((event) => event.type))].sort()
	const filtered = filter === "" ? events : events.filter((event) => event.type === filter)
	const pageCount = Math.max(1, Math.ceil(filtered.length / EVENTS_PER_PAGE))
	const currentPage = Math.min(page, pageCount - 1)
	const rows = filtered.slice(currentPage * EVENTS_PER_PAGE, (currentPage + 1) * EVENTS_PER_PAGE)
	return { types, pageCount, currentPage, rows }
}
