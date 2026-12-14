import {
	operationUrl,
	sessionsArchive,
	sessionsEventsList,
	sessionsEventsSend,
	sessionsEventsStream,
	sessionsOutputsHistory,
	sessionsOutputsRetrieve,
	sessionsResourcesUpdate,
	sessionsRetrieve,
	sessionsSelectRuntime,
	sessionsUpdate,
	sessionsUsageRequestsList,
	sessionsUsageRetrieve,
} from "@checkfu/sdk/fetch"
import type { SendSessionEventsBody } from "@checkfu/sdk/Api"
import type { FetchResult } from "@checkfu/sdk/fetch"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import { apiRequest as request, withSignal } from "./api.ts"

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

const probeSession = async (session_id: string, signal: AbortSignal) => {
	const response = await fetch(operationUrl(sessionsRetrieve, { path: { session_id } }), {
		mode: "same-origin",
		signal,
	})
	void response.body?.cancel().catch(() => undefined)
	return response.status === 401 ? "signed-out" : "retry"
}

export const sessionDetails = {
	probe: probeSession,
	rename: (session_id: string, title: string | null) =>
		request(sessionsUpdate, { path: { session_id }, body: { title } }),
	archive: (session_id: string) => request(sessionsArchive, { path: { session_id } }),
	send: (session_id: string, body: SendSessionEventsBody, idempotencyKey: string) =>
		request(sessionsEventsSend, { path: { session_id }, body, idempotencyKey }),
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
	selectRuntime: (
		session_id: string,
		body: { readonly harness: AgentHarness; readonly model: string },
	) => request(sessionsSelectRuntime, { path: { session_id }, body }),
	rotateToken: (session_id: string, resource_id: string, token: string) =>
		request(sessionsResourcesUpdate, {
			path: { session_id, resource_id },
			body: { authorization_token: token },
		}),
	usage: (session_id: string, signal?: AbortSignal) =>
		request(sessionsUsageRetrieve, {
			path: { session_id },
			...withSignal(signal),
		}),
	usageRequests: (session_id: string, page?: string, signal?: AbortSignal) =>
		request(sessionsUsageRequestsList, {
			path: { session_id },
			query: { limit: 10, ...(page === undefined ? {} : { page }) },
			...withSignal(signal),
		}),
	outputHistory: (session_id: string, page?: string, signal?: AbortSignal) =>
		request(sessionsOutputsHistory, {
			path: { session_id },
			query: { order: "desc", limit: 10, ...(page === undefined ? {} : { page }) },
			...withSignal(signal),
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
