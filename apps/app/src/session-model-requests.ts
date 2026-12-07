import type { JsonSessionEvent } from "@checkfu/sdk/client"

export interface ModelRequestRow {
	readonly id: string
	readonly start: Extract<JsonSessionEvent, { readonly type: "span.model_request_start" }>
	readonly end: Extract<JsonSessionEvent, { readonly type: "span.model_request_end" }> | null
	readonly started: string | null
	readonly finished: string | null
	readonly completed: boolean
	readonly elapsed_ms: number | null
	readonly failed: boolean | null
}

export function modelRequestsOf(
	events: ReadonlyArray<JsonSessionEvent>,
): ReadonlyArray<ModelRequestRow> {
	const finished = new Map(
		events.flatMap((event) =>
			event.type === "span.model_request_end"
				? [[event.model_request_start_id, event] as const]
				: [],
		),
	)
	return events.flatMap((event) => {
		if (event.type !== "span.model_request_start") {
			return []
		}
		const end = finished.get(event.model_request_start_id)
		const elapsed =
			end === undefined || end.processed_at === null || event.processed_at === null
				? null
				: Date.parse(end.processed_at) - Date.parse(event.processed_at)
		return [
			{
				id: event.model_request_start_id,
				start: event,
				end: end ?? null,
				started: event.processed_at,
				finished: end?.processed_at ?? null,
				completed: end !== undefined,
				elapsed_ms: elapsed !== null && Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null,
				failed: end?.is_error ?? null,
			},
		]
	})
}
