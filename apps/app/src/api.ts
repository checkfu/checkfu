import { CheckfuFetchError, createFetchClient, operationUrl } from "@checkfu/sdk/fetch"
import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import * as Schema from "effect/Schema"
import type { AutomationRunStatus, SessionStatus } from "@checkfu/sdk/Schemas"
import type { FetchInput, FetchResult, JsonOperationId } from "@checkfu/sdk/fetch"
import type {
	CreateAgentBody,
	CreateAutomationBody,
	CreateEnvironmentBody,
	CreateMemoryStoreBody,
	SendSessionEventsBody,
	UpdateAgentBody,
	UpdateAutomationBody,
	UpdateEnvironmentBody,
} from "@checkfu/sdk/Api"
import type {
	JsonAgent,
	JsonArtifact,
	JsonAutomation,
	JsonEnvironment,
	JsonMemoryStore,
	JsonSession,
} from "@checkfu/sdk/client"

export { CheckfuFetchError as ApiError }

type RunPage = FetchResult<"automations.runs.list">
export type JsonAutomationRun = RunPage["data"][number]
export type JsonAutomationTest = FetchResult<"automations.test">
export type EventPage = FetchResult<"sessions.events.list">
export type { JsonSessionOutputs } from "./session-details-api.ts"
export type { JsonWebhook, JsonWebhookDelivery } from "./webhooks-api.ts"

interface Pending {
	readonly id: string
	readonly pending: true
}

const request = createFetchClient()
export { request as apiRequest }

const isPending = <T>(value: T | Pending): value is Pending =>
	typeof value === "object" && value !== null && "pending" in value && value.pending === true

const pause = () =>
	new Promise((resolve) => {
		setTimeout(resolve, 250)
	})

export class AcceptedReceipt extends Error {
	readonly _tag = "AcceptedReceipt"
	readonly id: string
	readonly check: () => Promise<boolean>

	constructor(id: string, check: () => Promise<boolean>, cause?: unknown) {
		super(`Change accepted for ${id}. It is not visible yet.`, { cause })
		this.id = id
		this.check = check
	}
}

export const isAcceptedReceipt = (error: unknown): error is AcceptedReceipt =>
	typeof error === "object" && error !== null && "_tag" in error && error._tag === "AcceptedReceipt"

export const settled = async <T>(
	retrieve: (id: string) => Promise<T>,
	result: NoInfer<T> | Pending,
	done: (resource: T) => boolean = () => true,
	onAccepted?: () => void,
	onReceiptVisible?: (resource: T) => void,
): Promise<T> => {
	onAccepted?.()
	if (!isPending(result)) {
		return result
	}
	const check = () =>
		retrieve(result.id).then((resource) => {
			const visible = done(resource)
			if (visible) {
				onReceiptVisible?.(resource)
			}
			return visible
		})
	let cause: unknown
	for (let attempt = 0; attempt <= 40; attempt++) {
		try {
			const resource = await retrieve(result.id)
			cause = undefined
			if (done(resource)) {
				return resource
			}
		} catch (error) {
			cause = error
			if (!(error instanceof CheckfuFetchError) || ![404, 503].includes(error.status)) {
				break
			}
		}
		if (attempt < 40) {
			await pause()
		}
	}
	throw new AcceptedReceipt(result.id, check, cause)
}

export const requireAutomationRevision = (revision: number): number => {
	if (!Number.isSafeInteger(revision) || revision < 1) {
		throw new Error(
			"The API did not return a usable automation revision. Your edits are still here.",
		)
	}
	return revision
}

const requireArchiveVersion = (version: number): number => {
	if (!Number.isInteger(version) || version < 1 || version > MAX_QUERY_INTEGER) {
		throw new Error("The API did not return a usable version. Reload before archiving.")
	}
	return version
}

const isArchived = (value: unknown): boolean =>
	typeof value === "object" &&
	value !== null &&
	"archived_at" in value &&
	value.archived_at !== null

const isStored = (credential: FetchResult<"vaults.credentials.retrieve">): boolean =>
	credential.custody !== "storing"

export const newIdempotencyKey = (): string => crypto.randomUUID()

const newestFirst = (page: string | undefined) => ({
	limit: 100,
	order: "desc" as const,
	...(page === undefined ? {} : { page }),
})

export const withSignal = (signal: AbortSignal | undefined) =>
	signal === undefined ? {} : { signal }

const retrieveAgent = (
	agent_id: string,
	options?: { readonly version?: number | undefined; readonly signal?: AbortSignal },
): Promise<JsonAgent> =>
	request("agents.retrieve", {
		path: { agent_id },
		...(options?.version === undefined ? {} : { query: { version: options.version } }),
		...withSignal(options?.signal),
	})
const retrieveEnvironment = (
	environment_id: string,
	signal?: AbortSignal,
): Promise<JsonEnvironment> =>
	request("environments.retrieve", {
		path: { environment_id },
		...withSignal(signal),
	})
const retrieveAutomation = (automation_id: string, signal?: AbortSignal): Promise<JsonAutomation> =>
	request("automations.retrieve", {
		path: { automation_id },
		...withSignal(signal),
	})
const retrieveSession = (session_id: string, signal?: AbortSignal): Promise<JsonSession> =>
	request("sessions.retrieve", {
		path: { session_id },
		...withSignal(signal),
	})

export type JsonMemoryEntry = FetchResult<"memoryStores.memories.list">["data"][number]

const retrieveMemoryStore = (
	memory_store_id: string,
	signal?: AbortSignal,
): Promise<JsonMemoryStore> =>
	request("memoryStores.retrieve", { path: { memory_store_id }, ...withSignal(signal) })
type BodyOf<Op extends JsonOperationId> =
	FetchInput<Op> extends { readonly body: infer Body } ? Body : never

const retrieveVault = (vault_id: string, signal?: AbortSignal) =>
	request("vaults.retrieve", { path: { vault_id }, ...withSignal(signal) })
const retrieveCredential = (vault_id: string, credential_id: string, signal?: AbortSignal) =>
	request("vaults.credentials.retrieve", {
		path: { vault_id, credential_id },
		...withSignal(signal),
	})
const credentialOf = (vault_id: string) => (credential_id: string) =>
	retrieveCredential(vault_id, credential_id)

const vaults = {
	list: (token?: string, signal?: AbortSignal, includeArchived = false) =>
		request("vaults.list", {
			query: { ...newestFirst(token), ...(includeArchived ? { include_archived: true } : {}) },
			...withSignal(signal),
		}),
	retrieve: retrieveVault,
	create: async (body: BodyOf<"vaults.create">, idempotencyKey: string) =>
		settled(retrieveVault, await request("vaults.create", { body, idempotencyKey })),
	archive: async (vault_id: string) =>
		settled(retrieveVault, await request("vaults.archive", { path: { vault_id } }), isArchived),
	delete: (vault_id: string) => request("vaults.delete", { path: { vault_id } }),
	credentials: {
		list: (vault_id: string, includeArchived: boolean, token?: string, signal?: AbortSignal) =>
			request("vaults.credentials.list", {
				path: { vault_id },
				query: { ...newestFirst(token), ...(includeArchived ? { include_archived: true } : {}) },
				...withSignal(signal),
			}),
		retrieve: retrieveCredential,
		create: async (
			vault_id: string,
			body: BodyOf<"vaults.credentials.create">,
			idempotencyKey: string,
			onAccepted?: () => void,
		) =>
			settled(
				credentialOf(vault_id),
				await request("vaults.credentials.create", { path: { vault_id }, body, idempotencyKey }),
				isStored,
				onAccepted,
			),
		update: async (
			vault_id: string,
			credential_id: string,
			body: BodyOf<"vaults.credentials.update">,
			since: { readonly updated_at: string },
			onAccepted?: () => void,
		) => {
			const requiresStoredToken = typeof body === "object" && body !== null && "auth" in body
			const updatedAt = Date.parse(since.updated_at)
			return settled(
				credentialOf(vault_id),
				await request("vaults.credentials.update", { path: { vault_id, credential_id }, body }),
				(credential) =>
					Date.parse(credential.updated_at) > updatedAt &&
					(!requiresStoredToken || isStored(credential)),
				onAccepted,
			)
		},
		archive: async (vault_id: string, credential_id: string) =>
			settled(
				credentialOf(vault_id),
				await request("vaults.credentials.archive", { path: { vault_id, credential_id } }),
				isArchived,
			),
		delete: (vault_id: string, credential_id: string) =>
			request("vaults.credentials.delete", { path: { vault_id, credential_id } }),
	},
}

export const checkfu = {
	files: {
		list: (page?: string, signal?: AbortSignal) =>
			request("files.list", {
				query: { limit: 25, order: "desc", ...(page === undefined ? {} : { page }) },
				...withSignal(signal),
			}),
		retrieve: (file_id: string, signal?: AbortSignal) =>
			request("files.retrieve", { path: { file_id }, ...withSignal(signal) }),
	},
	agents: {
		list: (page?: string, signal?: AbortSignal) =>
			request("agents.list", { query: newestFirst(page), ...withSignal(signal) }),
		retrieve: retrieveAgent,
		create: async (
			body: CreateAgentBody,
			idempotencyKey: string,
			onReceiptVisible?: (resource: JsonAgent) => void,
		) =>
			settled(
				retrieveAgent,
				await request("agents.create", { body, idempotencyKey }),
				undefined,
				undefined,
				onReceiptVisible,
			),
		update: async (agent_id: string, body: UpdateAgentBody & { readonly version: number }) => {
			const result = await request("agents.update", { path: { agent_id }, body })
			return settled(retrieveAgent, result, (saved) => saved.version >= result.version)
		},
		archive: async (agent_id: string, version: number) =>
			settled(
				retrieveAgent,
				await request("agents.archive", {
					path: { agent_id },
					query: { version: requireArchiveVersion(version) },
				}),
				isArchived,
			),
	},
	environments: {
		list: (page?: string, signal?: AbortSignal) =>
			request("environments.list", { query: newestFirst(page), ...withSignal(signal) }),
		retrieve: retrieveEnvironment,
		create: async (
			body: CreateEnvironmentBody,
			idempotencyKey: string,
			onReceiptVisible?: (resource: JsonEnvironment) => void,
		) =>
			settled(
				retrieveEnvironment,
				await request("environments.create", { body, idempotencyKey }),
				undefined,
				undefined,
				onReceiptVisible,
			),
		update: async (environment_id: string, body: UpdateEnvironmentBody) =>
			settled(
				retrieveEnvironment,
				await request("environments.update", { path: { environment_id }, body }),
				(saved) => saved.version > body.version,
			),
		archive: async (environment_id: string, version: number) =>
			settled(
				retrieveEnvironment,
				await request("environments.archive", {
					path: { environment_id },
					query: { version: requireArchiveVersion(version) },
				}),
				isArchived,
			),
	},
	automations: {
		test: (body: FetchInput<"automations.test">["body"], signal?: AbortSignal) =>
			request("automations.test", { body, ...withSignal(signal) }),
		delivery: (automation_run_id: string, signal?: AbortSignal) =>
			request("automationRuns.delivery", { path: { automation_run_id }, ...withSignal(signal) }),
		list: (page?: string, signal?: AbortSignal) =>
			request("automations.list", { query: newestFirst(page), ...withSignal(signal) }),
		retrieve: retrieveAutomation,
		create: async (body: CreateAutomationBody, idempotencyKey: string) =>
			settled(retrieveAutomation, await request("automations.create", { body, idempotencyKey })),
		update: async (
			automation_id: string,
			body: typeof UpdateAutomationBody.Encoded & { readonly revision: number },
		) => {
			requireAutomationRevision(body.revision)
			const { showsChanges } = await import("./automation-receipt.ts")
			const result = await request("automations.update", { path: { automation_id }, body })
			return settled(
				retrieveAutomation,
				result,
				(saved) => saved.revision >= result.revision && showsChanges(saved, body),
			)
		},
		pause: async (automation_id: string) =>
			settled(
				retrieveAutomation,
				await request("automations.pause", { path: { automation_id } }),
				(automation) => automation.status !== "active",
			),
		unpause: async (automation_id: string) =>
			settled(
				retrieveAutomation,
				await request("automations.unpause", { path: { automation_id } }),
				(automation) => automation.status !== "paused",
			),
		archive: async (automation_id: string, revision: number) =>
			settled(
				retrieveAutomation,
				await request("automations.archive", {
					path: { automation_id },
					query: { revision: requireArchiveVersion(revision) },
				}),
				isArchived,
			),
		run: async (
			automation_id: string,
			idempotencyKey: string,
		): Promise<{ readonly run: number; readonly listed: JsonAutomationRun | null }> => {
			const queued = await request("automations.run", { path: { automation_id }, idempotencyKey })
			const listed = await settled(
				(run) =>
					request("automations.runs.retrieve", { path: { automation_id, run: Number(run) } }),
				{ id: String(queued.run), pending: true },
			).catch(() => null)
			return { run: queued.run, listed }
		},
		rerun: async (automation_run_id: string, idempotencyKey: string, start?: string) => {
			const queued = await request("automationRuns.rerun", {
				path: { automation_run_id },
				...(start === undefined ? {} : { query: { start } }),
				idempotencyKey,
			})
			const listed = await settled(
				(id) => request("automationRuns.retrieve", { path: { automation_run_id: id } }),
				{ id: queued.id, pending: true },
			).catch(() => null)
			return { run: queued.run, listed }
		},
		resolveApproval: (
			automation_run_id: string,
			node: string,
			resolution: "approved" | "declined",
			visit?: number,
		) =>
			request("automationRuns.resolveApproval", {
				path: { automation_run_id },
				body: { node, resolution, ...(visit === undefined ? {} : { visit }) },
			}),
		cancelRun: (automation_run_id: string, node?: string, visit?: number) =>
			request("automationRuns.cancel", { path: { automation_run_id }, query: { node, visit } }),
		approvals: (page?: string, signal?: AbortSignal) =>
			request("automationRuns.list", {
				query: { page, wait_kind: "approval" },
				...withSignal(signal),
			}),
		runs: (
			automation_id: string,
			page?: string,
			signal?: AbortSignal,
			status?: AutomationRunStatus,
		) =>
			request("automations.runs.list", {
				path: { automation_id },
				query: {
					order: "desc",
					limit: 20,
					...(page === undefined ? {} : { page }),
					...(status === undefined ? {} : { status }),
				},
				...withSignal(signal),
			}),
	},
	vaults,
	sessions: {
		list: (page?: string, status?: SessionStatus, signal?: AbortSignal) =>
			request("sessions.list", {
				query: { ...newestFirst(page), ...(status === undefined ? {} : { statuses: [status] }) },
				...withSignal(signal),
			}),
		retrieve: retrieveSession,
		create: async (body: BodyOf<"sessions.create">, idempotencyKey: string) =>
			settled(retrieveSession, await request("sessions.create", { body, idempotencyKey })),
		archive: async (session_id: string) =>
			settled(
				retrieveSession,
				await request("sessions.archive", { path: { session_id } }),
				isArchived,
			),
		send: (session_id: string, body: SendSessionEventsBody, idempotencyKey: string) =>
			request("sessions.events.send", { path: { session_id }, body, idempotencyKey }),
		events: (session_id: string, page?: string, signal?: AbortSignal) =>
			request("sessions.events.list", {
				path: { session_id },
				query: { order: "desc", limit: 100, ...(page === undefined ? {} : { page }) },
				...withSignal(signal),
			}),
		startingEvents: async (session_id: string, signal?: AbortSignal) => {
			let page: string | undefined
			const seen = new Set<string>()
			for (;;) {
				const result = await request("sessions.events.list", {
					path: { session_id },
					query: {
						order: "asc",
						limit: 1,
						types: ["user.message"],
						...(page === undefined ? {} : { page }),
					},
					...withSignal(signal),
				})
				const task = result.data.find((event) => event.type === "user.message")
				if (task !== undefined) {
					return [{ type: "user.message" as const, content: task.content }]
				}
				if (result.next_page === null) {
					return []
				}
				if (seen.has(result.next_page)) {
					throw new Error(
						"Could not load the session's first message: the history cursor repeated.",
					)
				}
				seen.add(result.next_page)
				page = result.next_page
			}
		},
		streamUrl: (session_id: string, after: number) =>
			operationUrl("sessions.events.stream", {
				path: { session_id },
				query: { after, "event_deltas[]": ["agent.message"] },
			}),
	},
	memoryStores: {
		list: (page?: string, signal?: AbortSignal) =>
			request("memoryStores.list", {
				query: { order: "desc", limit: 100, ...(page === undefined ? {} : { page }) },
				...withSignal(signal),
			}),
		retrieve: retrieveMemoryStore,
		create: async (body: typeof CreateMemoryStoreBody.Type, idempotencyKey: string) =>
			settled(retrieveMemoryStore, await request("memoryStores.create", { body, idempotencyKey })),
		archive: async (memory_store_id: string) =>
			settled(
				retrieveMemoryStore,
				await request("memoryStores.archive", { path: { memory_store_id } }),
				isArchived,
			),
	},
	artifacts: {
		list: (page?: string, signal?: AbortSignal) =>
			request("artifacts.list", { query: newestFirst(page), ...withSignal(signal) }),
		retrieve: (artifact_id: string, signal?: AbortSignal): Promise<JsonArtifact> =>
			request("artifacts.retrieve", { path: { artifact_id }, ...withSignal(signal) }),
		version: (artifact_id: string, version: number, signal?: AbortSignal) =>
			request("artifacts.versions.retrieve", {
				path: { artifact_id, version },
				...withSignal(signal),
			}),
		file: (artifact_id: string, version: number, path: string, signal?: AbortSignal) =>
			request("artifacts.versions.file", {
				path: { artifact_id, version },
				query: { file: path },
				...withSignal(signal),
			}),
	},
}

export const errorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : "Something went wrong."

export const isSignedOut = (error: unknown): boolean =>
	error instanceof CheckfuFetchError && error.status === 401

export const SchedulePreviewTimes = Schema.Array(Schema.String)
const decodeSchedulePreview = Schema.decodeUnknownSync(SchedulePreviewTimes)

export const fetchSchedulePreview = async (
	schedule: { readonly expression: string; readonly timezone: string },
	signal: AbortSignal,
): Promise<typeof SchedulePreviewTimes.Type> => {
	const query = new URLSearchParams(schedule)
	const response = await fetch(`/dashboard/automation-schedule?${query}`, { signal })
	if (!response.ok) {
		throw new Error("Could not preview the schedule.")
	}
	return decodeSchedulePreview(await response.json())
}

export const signedIn = async (): Promise<boolean> => {
	const response = await fetch("/auth/session")
	if (response.status !== 401 && !response.ok) {
		throw new Error(`Could not reach the dashboard (${response.status}).`)
	}
	return response.ok
}

export const signIn = async (key: string): Promise<"ok" | "rejected" | "failed"> => {
	const response = await fetch("/auth/sign-in", {
		method: "POST",
		body: new URLSearchParams({ key }),
	})
	return response.ok ? "ok" : response.status === 401 ? "rejected" : "failed"
}

export const signOut = async (): Promise<void> => {
	const response = await fetch("/auth/sign-out", { method: "POST" })
	if (!response.ok) {
		throw new Error(`Could not sign out (${response.status}). Try again.`)
	}
}
