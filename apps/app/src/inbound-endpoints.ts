import type {
	InboundBinding as ListedSchema,
	InboundBindingCreated as BindingSchema,
	InboundBindingDeleted as DeletedSchema,
	InboundBindingPage as BindingPageSchema,
	InboundSetup as SetupSchema,
} from "@checkfu/sdk/Schemas"
import { CustomWebhookVerificationKind } from "@checkfu/sdk/InboundSources"
import { Schema } from "effect"
import * as Predicate from "effect/Predicate"
import { OTHER_KEY, OTHER_KEY_STATUS } from "../session-scope.ts"
import { dashboardFetch } from "./dashboard-fetch.ts"
import { isSource } from "./incoming-setup-paths.ts"
import type { Source } from "./incoming-setup-paths.ts"

export type InboundBinding = typeof BindingSchema.Encoded
type ListedBinding = typeof ListedSchema.Encoded
type InboundBindingPage = typeof BindingPageSchema.Encoded
export type InboundSetup = typeof SetupSchema.Encoded

export const isCustomWebhookVerification = Schema.is(CustomWebhookVerificationKind)

export const verificationOf = ({
	verification_kind,
	verification_scheme,
}: Pick<InboundBinding, "verification_kind" | "verification_scheme">) =>
	verification_scheme ?? verification_kind

const bindingsPath = "/v1/inbound_bindings"
export const revealsSigningSecret = (
	source: Source,
	catalogSource?: string,
	verification?: string,
): boolean =>
	source === "github" ||
	(source === "webhook" && catalogSource === undefined && verification === undefined)

class UnconfirmedEndpointCreate extends Error {
	readonly _tag = "UnconfirmedEndpointCreate"
	readonly id: string | null

	constructor(id: string | null = null) {
		super("Endpoint creation outcome is unknown.")
		this.id = id
	}
}

export const isUnconfirmedEndpointCreate = (error: unknown): error is UnconfirmedEndpointCreate =>
	Predicate.isTagged(error, "UnconfirmedEndpointCreate") &&
	"id" in error &&
	(error.id === null || typeof error.id === "string")

interface Wire {
	readonly id?: unknown
	readonly path?: unknown
	readonly type?: unknown
	readonly automation_id?: unknown
	readonly automation_status?: unknown
	readonly signing_secret?: unknown
	readonly event?: unknown
	readonly catalog_source?: unknown
	readonly verification_kind?: unknown
	readonly verification_scheme?: unknown
	readonly source_account?: unknown
	readonly needs_signing_secret?: unknown
	readonly subscription?: unknown
	readonly subscription_cleanup?: unknown
	readonly metadata?: unknown
	readonly created_at?: unknown
	readonly updated_at?: unknown
	readonly data?: unknown
	readonly next_page?: unknown
	readonly status?: unknown
	readonly verification_token?: unknown
}

const isRecord = (value: unknown): value is Wire =>
	typeof value === "object" && value !== null && !Array.isArray(value)
const isBindingIdentity = (value: unknown): value is Omit<InboundBinding, "signing_secret"> =>
	isRecord(value) &&
	typeof value.id === "string" &&
	/^inb_[0-9a-f]{24}$/u.test(value.id) &&
	value.path === `/v1/incoming/${value.id}` &&
	typeof value.type === "string" &&
	isSource(value.type) &&
	typeof value.automation_id === "string" &&
	(value.automation_status === undefined ||
		value.automation_status === "active" ||
		value.automation_status === "paused" ||
		value.automation_status === "archived")
const isBinding = (value: unknown): value is InboundBinding =>
	isRecord(value) &&
	(value.signing_secret === undefined || typeof value.signing_secret === "string") &&
	(value.event === undefined || typeof value.event === "string") &&
	(value.catalog_source === undefined ||
		(value.type === "webhook" && typeof value.catalog_source === "string")) &&
	(value.verification_kind === undefined ||
		(value.type === "webhook" &&
			value.catalog_source === undefined &&
			value.verification_kind === "hmac_header" &&
			value.verification_scheme === undefined)) &&
	(value.verification_scheme === undefined ||
		(value.type === "webhook" &&
			value.catalog_source === undefined &&
			value.verification_scheme === "shared_token")) &&
	(value.source_account === undefined || typeof value.source_account === "string") &&
	(value.needs_signing_secret === undefined || typeof value.needs_signing_secret === "boolean") &&
	(value.subscription === undefined ||
		value.subscription === "registering" ||
		value.subscription === "registered" ||
		value.subscription === "uncertain") &&
	isRecord(value.metadata) &&
	(value.created_at === null || typeof value.created_at === "string") &&
	(value.updated_at === null || typeof value.updated_at === "string") &&
	isBindingIdentity(value)
const isSummary = (value: unknown): value is ListedBinding =>
	isRecord(value) && !("signing_secret" in value) && isBinding(value)
const isDeleted = (value: unknown): value is typeof DeletedSchema.Encoded =>
	isRecord(value) &&
	typeof value.id === "string" &&
	value.type === "inbound_binding_deleted" &&
	(value.subscription_cleanup === undefined ||
		value.subscription_cleanup === "removed" ||
		value.subscription_cleanup === "uncertain")
const isPage = (value: unknown): value is InboundBindingPage =>
	isRecord(value) &&
	Array.isArray(value.data) &&
	value.data.every(isSummary) &&
	(value.next_page === null || typeof value.next_page === "string")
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

const fetchInbound = (path: string, init?: RequestInit): Promise<Response> =>
	dashboardFetch(path, {
		...init,
		cache: "no-store",
		mode: "same-origin",
		redirect: "error",
	})

const integrationFailure = (status: number) =>
	new Error(status === OTHER_KEY_STATUS ? OTHER_KEY : `The integration request failed (${status}).`)

async function inboundRequest(path: string, init?: RequestInit): Promise<Response> {
	const response = await fetchInbound(path, init)
	if (!response.ok) {
		throw integrationFailure(response.status)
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

interface CustomWebhookVerification {
	readonly kind: typeof CustomWebhookVerificationKind.Type
	readonly options: Readonly<Record<string, string>>
}

type InboundRequestBody =
	| Readonly<Record<string, FormDataEntryValue | CustomWebhookVerification>>
	| InboundSubscriptionInput

const json = (value: InboundRequestBody, method = "POST"): RequestInit => ({
	method,
	headers: { "content-type": "application/json" },
	body: JSON.stringify(value),
})

const bindingPath = (id: string) => `${bindingsPath}/${encodeURIComponent(id)}`

export const pageBindings = async (cursor: string | null, signal?: AbortSignal) =>
	checked(
		await inboundRequest(
			cursor === null ? bindingsPath : `${bindingsPath}?page=${encodeURIComponent(cursor)}`,
			signal === undefined ? undefined : { signal },
		),
		isPage,
	)
export const customWebhookOptions = (fields: Readonly<Record<string, FormDataEntryValue>>) =>
	Object.fromEntries(
		Object.entries(fields).flatMap(([key, value]) =>
			key.startsWith("verification.") && typeof value === "string" && value !== ""
				? [[key.slice("verification.".length), value]]
				: [],
		),
	)

export const createBinding = async (
	fields: Readonly<Record<string, FormDataEntryValue>>,
	signal?: AbortSignal,
): Promise<InboundBinding> => {
	const { verification_kind, ...rest } = fields
	const custom = fields["type"] === "webhook" && isCustomWebhookVerification(verification_kind)
	const entries = Object.entries(rest)
	const bodyFields = custom
		? Object.fromEntries(
				entries.filter(
					([key, value]) => !key.startsWith("verification.") && (key !== "event" || value !== ""),
				),
			)
		: rest
	const verification: CustomWebhookVerification | undefined = custom
		? {
				kind: verification_kind,
				options: customWebhookOptions(fields),
			}
		: undefined
	const response = await fetchInbound(bindingsPath, {
		...json(verification === undefined ? bodyFields : { ...bodyFields, verification }),
		...(signal === undefined ? {} : { signal }),
	}).catch(() => {
		signal?.throwIfAborted()
		throw new UnconfirmedEndpointCreate()
	})
	if (response.status === 404) {
		throw new Error(
			"The selected automation is unavailable. Choose an active automation or enter another ID.",
		)
	}
	if ([400, 401, 403, 405, OTHER_KEY_STATUS, 413, 415, 422].includes(response.status)) {
		throw integrationFailure(response.status)
	}
	if (response.status !== 201) {
		throw new UnconfirmedEndpointCreate()
	}
	const body: unknown = await response.json().catch(() => null)
	if (
		!isBindingIdentity(body) ||
		body.type !== fields["type"] ||
		body.automation_id !== fields["automation_id"]
	) {
		throw new UnconfirmedEndpointCreate()
	}
	if (
		!isBinding(body) ||
		body.catalog_source !== fields["catalog_source"] ||
		verificationOf(body) !== verification?.kind ||
		(custom && body.event !== (fields["event"] || undefined)) ||
		(body.catalog_source !== undefined &&
			(body.event !== fields["event"] || body.source_account !== fields["source_account"])) ||
		(revealsSigningSecret(body.type, body.catalog_source, verificationOf(body))
			? !body.signing_secret
			: body.signing_secret !== undefined)
	) {
		throw new UnconfirmedEndpointCreate(body.id)
	}
	return body
}
export interface InboundSubscriptionInput {
	readonly credential: { readonly vault_id: string; readonly credential_id: string }
	readonly events: ReadonlyArray<string>
	readonly settings: Readonly<Record<string, string>>
	readonly inputs: Readonly<Record<string, string>>
}

export const registerBinding = async (
	id: string,
	input: InboundSubscriptionInput,
	signal?: AbortSignal,
) => {
	const response = await fetchInbound(bindingPath(id) + "/subscription", {
		...json(input),
		...(signal === undefined ? {} : { signal }),
	})
	if (response.status === 503) {
		throw new Error(
			"Automatic registration is unavailable on this deployment. Use the endpoint URL to set up the webhook in the vendor's settings.",
		)
	}
	if (response.status === 400) {
		throw new Error("Check the subscription fields and choose an available Vault credential.")
	}
	if (!response.ok) {
		throw integrationFailure(response.status)
	}
	return checked(response, isSummary)
}

export const revokeBinding = async (id: string, signal?: AbortSignal) =>
	checked(
		await inboundRequest(bindingPath(id), {
			method: "DELETE",
			...(signal === undefined ? {} : { signal }),
		}),
		isDeleted,
	)
export const setBindingSecret = async (id: string, secret: string, signal?: AbortSignal) =>
	checked(
		await inboundRequest(bindingPath(id) + "/signing_secret", {
			...json({ signing_secret: secret }, "PUT"),
			...(signal === undefined ? {} : { signal }),
		}),
		isSummary,
	)
export const readBindingSetup = async (id: string, signal?: AbortSignal) =>
	checked(
		await inboundRequest(bindingPath(id) + "/setup", signal === undefined ? undefined : { signal }),
		isSetup,
	)
export const confirmBinding = async (id: string, token: string, signal?: AbortSignal) =>
	checked(
		await inboundRequest(bindingPath(id) + "/confirm", {
			...json({ verification_token: token }),
			...(signal === undefined ? {} : { signal }),
		}),
		isSummary,
	)
