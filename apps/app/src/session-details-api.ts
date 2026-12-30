import {
	operationUrl,
	sessionsEventsList,
	sessionsEventsStream,
	sessionsOutputsRetrieve,
} from "@checkfu/sdk/fetch"
import type { FetchResult } from "@checkfu/sdk/fetch"
import { apiRequest as request, withSignal } from "./api.ts"
import { dashboardFetch } from "./dashboard-fetch.ts"

export type JsonSessionOutputs = FetchResult<"sessions.outputs.retrieve">

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null

const isSavedFile = (file: unknown): boolean =>
	isObject(file) &&
	"id" in file &&
	typeof file.id === "string" &&
	"filename" in file &&
	typeof file.filename === "string" &&
	"size" in file &&
	Number.isSafeInteger(file.size) &&
	"origin" in file &&
	isObject(file.origin) &&
	"type" in file.origin &&
	(file.origin.type === "upload" ||
		(file.origin.type === "session" &&
			"turn" in file.origin &&
			Number.isSafeInteger(file.origin.turn) &&
			"path" in file.origin &&
			typeof file.origin.path === "string"))

const isSkippedFile = (file: unknown): boolean =>
	isObject(file) &&
	"path" in file &&
	typeof file.path === "string" &&
	"reason" in file &&
	typeof file.reason === "string"

const probeSession = async (session_id: string, signal: AbortSignal, after: number) => {
	const response = await dashboardFetch(sessionDetails.streamUrl(session_id, after, false), {
		method: "HEAD",
		mode: "same-origin",
		signal,
	})
	void response.body?.cancel().catch(() => undefined)
	return response.status === 204 ? "complete" : response.status === 401 ? "signed-out" : "retry"
}

export const sessionDetails = {
	probe: probeSession,
	events: (session_id: string, page?: string, signal?: AbortSignal) =>
		request(sessionsEventsList, {
			path: { session_id },
			query: { order: "desc", limit: 100, ...(page === undefined ? {} : { page }) },
			...withSignal(signal),
		}),
	streamUrl: (session_id: string, after: number, preview = true) =>
		operationUrl(sessionsEventsStream, {
			path: { session_id },
			query: { after, ...(preview ? { "event_deltas[]": ["agent.message"] } : {}) },
		}),
	outputs: async (session_id: string, signal?: AbortSignal): Promise<JsonSessionOutputs> => {
		const output = await request(sessionsOutputsRetrieve, {
			path: { session_id },
			...withSignal(signal),
		})
		if (
			output?.type !== "session_outputs" ||
			output.session_id !== session_id ||
			!["none", "saved", "skipped"].includes(output.status) ||
			!Number.isSafeInteger(output.turn) ||
			(output.reason !== null && typeof output.reason !== "string") ||
			(output.recorded_at !== null && typeof output.recorded_at !== "string") ||
			!Array.isArray(output.files) ||
			!output.files.every(isSavedFile) ||
			!Array.isArray(output.skipped) ||
			!output.skipped.every(isSkippedFile)
		) {
			throw new Error("The server returned an invalid saved files result.")
		}
		return output
	},
}
