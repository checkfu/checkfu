import { hrefWith, withAnchor } from "./effect-ui/Navigation.ts"

export const sessionPath = (
	id: string,
	{
		details,
		from,
		request,
		review,
		tool,
		turn,
	}: {
		details?: string | undefined
		from?: string | undefined
		request?: number | undefined
		review?: string | undefined
		tool?: number | undefined
		turn?: number | undefined
	},
) => {
	const href = hrefWith(`/sessions/${encodeURIComponent(id)}`, {
		details: details === "true" || details === "events" ? details : undefined,
		from,
		review,
		tool,
		turn,
		request: turn === undefined ? undefined : request,
	})
	if (tool !== undefined) {
		return withAnchor(href, sessionToolAnchor(tool))
	}
	if (turn === undefined) {
		return href
	}
	return request === undefined
		? `${href}#session-turn-${turn}`
		: `${href}#${sessionRequestAnchor(request)}`
}

export const sessionToolAnchor = (seq: number) => `session-tool-${seq}`
export const sessionRequestAnchor = (seq: number) => `session-request-${seq}`
export const sessionHistoryAnchor = (id: string) => `session-history-${id}`
export const sessionRecordedEventsTriggerId = "session-events"

export const readSessionPosition = (raw: string | undefined): number | undefined => {
	const position = Number(raw)
	return raw !== undefined && /^[1-9][0-9]*$/u.test(raw) && Number.isSafeInteger(position)
		? position
		: undefined
}
