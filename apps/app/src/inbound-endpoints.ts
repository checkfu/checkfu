import { webhooks } from "@checkfu/integrations/webhooks"
import type {
	InboundBinding as BindingSchema,
	InboundBindingPage as BindingPageSchema,
	InboundSetup as SetupSchema,
} from "@checkfu/sdk/Schemas"

export type InboundBinding = typeof BindingSchema.Encoded
type InboundBindingPage = typeof BindingPageSchema.Encoded
export type InboundSetup = typeof SetupSchema.Encoded

const bindingsPath = "/v1/inbound_bindings"
export const sources = {
	webhook: "Signed webhook",
	discord: "Discord",
	github: webhooks.github.name,
	linear: webhooks.linear.name,
	notion: webhooks.notion.name,
} as const satisfies Record<InboundBinding["type"], string>
export type Source = InboundBinding["type"]
export const isSource = (source: string): source is Source => Object.hasOwn(sources, source)
export const providerEvents = (source: Source): ReadonlyArray<string> =>
	source === "webhook" || source === "discord" ? [] : webhooks[source].events

interface Wire {
	readonly id?: unknown
	readonly path?: unknown
	readonly type?: unknown
	readonly deployment_id?: unknown
	readonly signing_secret?: unknown
	readonly event?: unknown
	readonly source_account?: unknown
	readonly needs_signing_secret?: unknown
	readonly data?: unknown
	readonly next_cursor?: unknown
	readonly status?: unknown
	readonly verification_token?: unknown
}

const isRecord = (value: unknown): value is Wire =>
	typeof value === "object" && value !== null && !Array.isArray(value)
const isBinding = (value: unknown): value is InboundBinding =>
	isRecord(value) &&
	typeof value.id === "string" &&
	/^inb_[0-9a-f]{24}$/u.test(value.id) &&
	value.path === `/v1/incoming/${value.id}` &&
	typeof value.type === "string" &&
	isSource(value.type) &&
	typeof value.deployment_id === "string" &&
	(value.signing_secret === undefined || typeof value.signing_secret === "string")
const isSummary = (value: unknown): value is InboundBindingPage["data"][number] =>
	isRecord(value) &&
	!("signing_secret" in value) &&
	(value.event === undefined || typeof value.event === "string") &&
	(value.source_account === undefined || typeof value.source_account === "string") &&
	(value.needs_signing_secret === undefined || typeof value.needs_signing_secret === "boolean") &&
	isBinding(value)
const isPage = (value: unknown): value is InboundBindingPage =>
	isRecord(value) &&
	Array.isArray(value.data) &&
	value.data.every(isSummary) &&
	(value.next_cursor === null || typeof value.next_cursor === "string")
const isSetup = (value: unknown): value is InboundSetup => {
	if (!isRecord(value)) {
		return false
	}
	if (value.status === "awaiting_confirmation") {
		return typeof value.verification_token === "string"
	}
	return (
		value.verification_token === undefined &&
		(value.status === "awaiting_challenge" ||
			value.status === "expired" ||
			value.status === "ready")
	)
}

async function inboundRequest(path: string, init?: RequestInit): Promise<Response> {
	const response = await fetch(path, {
		...init,
		cache: "no-store",
		mode: "same-origin",
		redirect: "error",
	})
	if (!response.ok) {
		throw new Error(`The integration request failed (${response.status}).`)
	}
	return response
}

async function checked<A>(response: Response, check: (body: unknown) => body is A): Promise<A> {
	const body: unknown = await response.json().catch(() => null)
	if (check(body)) {
		return body
	}
	throw new Error("The server returned an invalid integration response.")
}

const json = (
	value: Readonly<Record<string, FormDataEntryValue>>,
	method = "POST",
): RequestInit => ({
	method,
	headers: { "content-type": "application/json" },
	body: JSON.stringify(value),
})

const bindingPath = (id: string) => `${bindingsPath}/${encodeURIComponent(id)}`

export const pageBindings = async (cursor: string | null, signal?: AbortSignal) =>
	checked(
		await inboundRequest(
			cursor === null ? bindingsPath : `${bindingsPath}?cursor=${encodeURIComponent(cursor)}`,
			signal === undefined ? undefined : { signal },
		),
		isPage,
	)
export const createBinding = async (
	fields: Readonly<Record<string, FormDataEntryValue>>,
	signal?: AbortSignal,
) =>
	checked(
		await inboundRequest(bindingsPath, {
			...json(fields),
			...(signal === undefined ? {} : { signal }),
		}),
		isBinding,
	)
export const revokeBinding = (id: string, signal?: AbortSignal) =>
	inboundRequest(bindingPath(id), { method: "DELETE", ...(signal === undefined ? {} : { signal }) })
export const setBindingSecret = (id: string, secret: string, signal?: AbortSignal) =>
	inboundRequest(bindingPath(id) + "/signing_secret", {
		...json({ signing_secret: secret }, "PUT"),
		...(signal === undefined ? {} : { signal }),
	})
export const readBindingSetup = async (id: string, signal?: AbortSignal) =>
	checked(
		await inboundRequest(bindingPath(id) + "/setup", signal === undefined ? undefined : { signal }),
		isSetup,
	)
export const confirmBinding = (id: string, token: string, signal?: AbortSignal) =>
	inboundRequest(bindingPath(id) + "/confirm", {
		...json({ verification_token: token }),
		...(signal === undefined ? {} : { signal }),
	})
