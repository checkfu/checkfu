import {
	anonymousCheckDenialStatuses,
	apiRequest,
	apiSetup,
	checkRequest,
	credentialSend,
	readCheck,
} from "@checkfu/integrations/api"
import type { ApiInput } from "@checkfu/integrations/api"
import { OPENAPI_USER_AGENT } from "@checkfu/pi/openapi"
import type { ServiceDefinition } from "@checkfu/integrations/validate"
import { readBoundedBodyResult } from "@checkfu/sdk/BoundedBody"
import { sendProblem, tokenProblem } from "@checkfu/sdk/CredentialTarget"
import type { CredentialAuth } from "@checkfu/sdk/Schemas"
import { MAX_CREDENTIAL_SECRET_LENGTH, MIN_CREDENTIAL_SECRET_LENGTH } from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { clientCredentialServices } from "../generated/ClientCredentialServices.ts"
import { CREDENTIAL_HEADER } from "../Workspace/MachineCredentials.ts"
import { hostSettingProblem } from "./HostSettings.ts"
import { makeCredentialedFetch } from "./MachineFetch.ts"
import { tokenAddress } from "./TokenAddress.ts"

interface CatalogCredentialRequest {
	readonly service: ApiInput
	readonly credential: string
	readonly token: string
	readonly settings?: Readonly<Record<string, string>> | undefined
}

type CatalogCredentialResult =
	| { readonly ok: true; readonly auth: CredentialAuth; readonly account: string | null }
	| {
			readonly ok: false
			readonly message: string
			/** The service itself answered that it does not take the credential. */
			readonly refused?: true
	  }

const failure = (message: string): CatalogCredentialResult => ({ ok: false, message })
const unavailable = "This catalog credential cannot be checked with a single secret."
const placeholder = /\{[a-zA-Z][a-zA-Z0-9_]*\}/gu
const replaceWithToken = (value: string) => value.replaceAll(placeholder, "{token}")

const CLIENT_AUTH: ReadonlyMap<string | undefined, "basic" | "body"> = new Map([
	[undefined, "basic"],
	["client_secret_basic", "basic"],
	["client_secret_post", "body"],
])

const own = <Value>(record: Readonly<Record<string, Value>>, key: string): Value | undefined =>
	Object.hasOwn(record, key) ? record[key] : undefined

const catalogClients: Readonly<
	Record<
		string,
		{
			readonly credentials: ReadonlyArray<string>
			readonly load: () => Promise<ServiceDefinition>
		}
	>
> = clientCredentialServices

// The definition of a client-credentials credential whose access token travels as a plain
// Bearer header, or undefined for any other credential.
async function clientGrant(service: ApiInput, credential: string) {
	if (!clientGranted(service, credential)) {
		return undefined
	}
	const definition =
		typeof service === "string" ? await own(catalogClients, service)?.load() : service
	const entry =
		definition === undefined ? undefined : own(definition.reference.credentials, credential)
	const client_auth =
		entry?.type === "client_credentials" ? CLIENT_AUTH.get(entry.client_auth) : undefined
	return entry?.type !== "client_credentials" || client_auth === undefined
		? undefined
		: { token_url: entry.token_url, scopes: entry.scopes ?? [], client_auth }
}

function clientGranted(service: ApiInput, credential: string): boolean {
	const send = credentialSend(service, credential)
	return (
		send !== undefined &&
		"header" in send &&
		send.headers === undefined &&
		send.header.toLowerCase() === "authorization" &&
		send.value === "Bearer {access_token}" &&
		(typeof service === "string"
			? own(catalogClients, service)?.credentials.includes(credential) === true
			: own(service.reference.credentials, credential)?.type === "client_credentials")
	)
}

async function clientAttachment(
	service: ApiInput,
	credential: string,
	settings: Readonly<Record<string, string>>,
): Promise<CredentialAuth["send"] | undefined> {
	const grant = await clientGrant(service, credential)
	const token_url =
		grant === undefined
			? null
			: tokenAddress(grant.token_url, apiSetup(service)?.settings ?? [], settings)
	return grant === undefined || token_url === null
		? undefined
		: {
				type: "client_credentials",
				token_url,
				...(grant.scopes.length === 0 ? {} : { scopes: grant.scopes }),
				...(grant.client_auth === "body" ? { client_auth: grant.client_auth } : {}),
			}
}

function attachment(service: ApiInput, credential: string): CredentialAuth["send"] | undefined {
	const send = credentialSend(service, credential)
	if (send === undefined) {
		return undefined
	}
	if ("path" in send) {
		return { type: "path_prefix", prefix: replaceWithToken(send.path) }
	}
	if ("basic" in send) {
		return {
			type: "basic",
			username: replaceWithToken(send.basic.username),
			password: replaceWithToken(send.basic.password),
		}
	}
	if ("query" in send) {
		return { type: "query", name: send.query }
	}
	return "header" in send && send.headers === undefined
		? { type: "header", name: send.header, value: replaceWithToken(send.value) }
		: undefined
}

const vendorBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))
const vendorObject = Schema.decodeUnknownOption(Schema.JsonObject)

function vendorMessage(body: string, status: number): string {
	const decoded = vendorBody(body)
	if (decoded._tag === "None") {
		return `The service could not confirm the credential (HTTP ${status}).`
	}
	const payload = decoded.value
	const error = payload["error"]
	const errorObject = vendorObject(error)
	const message = [
		errorObject._tag === "Some" ? errorObject.value["message"] : undefined,
		payload["message"],
		payload["error_description"],
		error,
	].find((value): value is string => typeof value === "string" && value.trim() !== "")
	return (
		message?.replaceAll(/\s+/gu, " ").trim().slice(0, 400) ??
		`The service could not confirm the credential (HTTP ${status}).`
	)
}

// A server error, a limit or a page in place of an answer says nothing about the credential.
const refusesCredential = (body: string, { ok, status }: Response): boolean =>
	ok
		? Option.isSome(vendorBody(body))
		: status >= 400 && status < 500 && status !== 408 && status !== 429

export function catalogCredentialCheckable(service: string, credential: string): boolean {
	try {
		if (clientGranted(service, credential)) {
			return true
		}
		const send = attachment(service, credential)
		return send !== undefined && sendProblem(send) === undefined
	} catch {
		return false
	}
}

export async function checkCatalogCredential(
	{ service, credential, settings, token }: CatalogCredentialRequest,
	network: typeof fetch,
): Promise<CatalogCredentialResult> {
	if (
		token.length < MIN_CREDENTIAL_SECRET_LENGTH ||
		token.length > MAX_CREDENTIAL_SECRET_LENGTH ||
		!/^[!-~]+$/u.test(token)
	) {
		return failure("Enter a valid credential token.")
	}
	const hostProblem = hostSettingProblem(apiSetup(service)?.settings ?? [], settings ?? {})
	if (hostProblem !== undefined) {
		return failure(hostProblem)
	}
	let auth: CredentialAuth
	let request: Request
	let anonymousDenials: ReadonlyArray<number> | null
	try {
		const client = clientGranted(service, credential)
		const send = client
			? await clientAttachment(service, credential, settings ?? {})
			: attachment(service, credential)
		if (send === undefined || sendProblem(send) !== undefined) {
			return failure(client ? "The service's token address needs its settings." : unavailable)
		}
		const refused = tokenProblem(send, token)
		if (refused !== undefined) {
			return failure(refused)
		}
		const target = new URL(apiRequest(service, { method: "GET", path: "/" }, settings).url)
		target.pathname = target.pathname.replace(/\/$/u, "") || "/"
		request = checkRequest(service, credential, settings)
		if (
			parsePublicHttpsWebhookUrl(target.href) === null ||
			parsePublicHttpsWebhookUrl(request.url) === null
		) {
			return failure("The service must have a public HTTPS address.")
		}
		auth = { type: "static_secret", scope: { match: "prefix", targets: [target.href] }, send }
		anonymousDenials = anonymousCheckDenialStatuses(service)
	} catch {
		return failure(unavailable)
	}
	const signal = AbortSignal.timeout(10_000)
	let anonymousStatus: number | undefined
	if (anonymousDenials !== null) {
		const probe = await network(
			new Request(request.url, {
				credentials: "omit",
				headers: { "accept-encoding": "identity", "user-agent": OPENAPI_USER_AGENT },
				redirect: "manual",
				signal,
			}),
		).catch(() => null)
		if (probe === null) {
			return failure("The service could not be reached for a credential check.")
		}
		void probe.body?.cancel().catch(() => undefined)
		if (probe.redirected || !anonymousDenials.includes(probe.status)) {
			return failure("Choose a resource that requires authentication for this credential check.")
		}
		anonymousStatus = probe.status
	}
	const previewCredential = "catalog-check"
	request = new Request(request, { signal })
	request.headers.set(CREDENTIAL_HEADER, previewCredential)
	if (!request.headers.has("user-agent")) {
		request.headers.set("user-agent", OPENAPI_USER_AGENT)
	}
	const send = makeCredentialedFetch(
		{ read: (id) => (id === previewCredential ? { auth, token } : null), ended: () => false },
		async (input, init) => {
			const response = await network(input, init)
			if (response.redirected) {
				void response.body?.cancel().catch(() => undefined)
				throw new Error("The credential check redirected.")
			}
			return response
		},
	)
	const answer = await send(request, "binary")
	if ("refused" in answer) {
		return failure("The service could not be reached for a credential check.")
	}
	const { response } = answer
	if (response.status >= 300 && response.status < 400) {
		void response.body?.cancel().catch(() => undefined)
		return failure("The service redirected the credential check.")
	}
	const body = await readBoundedBodyResult({
		body: response.body,
		contentLength: null,
		maximumBytes: 128 * 1024,
		signal,
	})
	if (!body.ok) {
		return failure(`The service could not confirm the credential (HTTP ${response.status}).`)
	}
	const clean = (value: string | null) => {
		const result = answer.redact(value)
		return typeof result === "string" ? result : null
	}
	const result = await readCheck(
		service,
		new Response(body.body, { status: response.status }),
		anonymousStatus,
	)
	if (result.ok) {
		return { ok: true, auth, account: clean(result.account) }
	}
	return {
		ok: false,
		message:
			clean(vendorMessage(body.body, response.status)) ?? "The service rejected the credential.",
		...(refusesCredential(body.body, response) ? { refused: true } : {}),
	}
}
