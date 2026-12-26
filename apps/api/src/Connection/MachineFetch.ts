import type * as Schema from "effect/Schema"
import {
	credentialBinding,
	sendAddress,
	sendHeaders,
	sentSecrets,
} from "@checkfu/sdk/CredentialTarget"
import { matchesRepositoryBinding } from "@checkfu/sdk/CredentialTargetUrl"
import { CREDENTIAL_HEADER } from "../Workspace/MachineCredentials.ts"
import { CREDENTIAL_LOCKED_MESSAGE } from "./CustodyCipher.ts"
import { scrubValue, secretForms } from "./Scrub.ts"
import { scrubStream } from "./ScrubStream.ts"
import type { SecretCustody } from "./SecretCustody.ts"
import { APPROVAL_AUTHORIZATION_CHANGED } from "./CredentialResolver.ts"
import type { CredentialResolver } from "./CredentialResolver.ts"
import type { FixedRequestHeaders } from "./FixedRequestHeaders.ts"
import { signedTokenRequest } from "./JwtBearer.ts"
import { mintedBearer, mintRule } from "./MintedBearer.ts"

const DROPPED_HEADERS = [
	CREDENTIAL_HEADER,
	"authorization",
	"proxy-authorization",
	"host",
	"forwarded",
	"x-forwarded-host",
	"x-forwarded-for",
	"x-forwarded-proto",
	"x-real-ip",
	"range",
	"if-range",
]

const COMPRESSED =
	"The service answered with a compressed body, which can't be checked for the credential."

export interface Refused {
	readonly refused: string
	readonly status: 403 | 502
	readonly outcome_unconfirmed?: true
	readonly fixed_header_refused?: true
	readonly reconnect?: true
}

const fixedHeaderConflict: Refused = {
	refused: "The required OpenAPI headers cannot be sent with this credential.",
	status: 403,
	fixed_header_refused: true,
}

interface CredentialedResponse {
	readonly response: Response
	readonly contentType: string | null
	readonly contentLength: string | null
	readonly redact: (value: Schema.Json) => Schema.Json
}

export const makeCredentialedFetch =
	(
		custody: Pick<SecretCustody, "read" | "ended"> & {
			readonly locked?: (credentialId: string) => boolean
		},
		fetchFn: typeof fetch = fetch,
		resolve?: CredentialResolver,
	) =>
	async (
		request: Request,
		format: "binary" | "text",
		expectedAuthorization?: string,
		fixedHeaders: FixedRequestHeaders = [],
	): Promise<CredentialedResponse | Refused> => {
		const credentialId = request.headers.get(CREDENTIAL_HEADER)
		if (credentialId === null || credentialId === "") {
			return { refused: "The request names no credential.", status: 403 }
		}
		if (expectedAuthorization !== undefined && resolve === undefined) {
			return { refused: APPROVAL_AUTHORIZATION_CHANGED, status: 403 }
		}
		const lease = await resolve?.(credentialId, request.url, request.signal, expectedAuthorization)
		if (lease !== undefined && "refused" in lease) {
			return {
				refused: lease.refused,
				status: 403,
				...(lease.reconnect === true ? { reconnect: true as const } : {}),
			}
		}
		const held = lease?.held ?? custody.read(credentialId)
		if (held === null) {
			return {
				refused: custody.ended(credentialId)
					? `The credential ${credentialId} can't be used right now: it or its vault was archived or deleted.`
					: custody.locked?.(credentialId) === true
						? CREDENTIAL_LOCKED_MESSAGE
						: `The credential ${credentialId} can't be used right now: it holds no token. Send its token again with an update to the credential.`,
				status: 403,
			}
		}
		const binding = credentialBinding(held.auth)
		if (!matchesRepositoryBinding(binding, request.url)) {
			return {
				refused: `The credential ${credentialId} is not for ${new URL(request.url).origin}.`,
				status: 403,
			}
		}
		const rule = mintRule(binding.send)
		const signed =
			binding.send.type === "jwt_bearer" && rule === undefined
				? await signedTokenRequest(request, held.token, Date.now())
				: undefined
		if (signed === null) {
			return {
				refused:
					"This credential only signs token requests: a form POST with the jwt-bearer grant_type and an optional scope.",
				status: 403,
			}
		}
		const address = sendAddress(binding.send, held.token, request.url)
		if (address === null) {
			return { refused: "The credential cannot be attached to this request.", status: 403 }
		}
		const noToken: Refused = {
			refused: `The credential ${credentialId} could not get an access token from ${new URL(rule?.token_url ?? request.url).origin}. Check its ${rule?.type === "client_credentials" ? "client ID and secret" : "key"}, token_url and scopes.`,
			status: 403,
		}
		const bearer = rule === undefined ? undefined : await mintedBearer(rule, held.token, fetchFn)
		if (bearer === null) {
			return noToken
		}
		const added: ReadonlyArray<readonly [string, string]> =
			bearer === undefined
				? sendHeaders(binding.send, held.token)
				: [["Authorization", `Bearer ${bearer.token}`]]
		const replaced = [...DROPPED_HEADERS, ...added.map(([name]) => name)]
		if (
			fixedHeaders.some(([name]) => {
				const key = name.toLowerCase()
				return (
					key === "accept-encoding" || replaced.some((candidate) => candidate.toLowerCase() === key)
				)
			})
		) {
			return fixedHeaderConflict
		}
		const headers = new Headers((signed?.request ?? request).headers)
		for (const name of replaced) {
			headers.delete(name)
		}
		for (const [name, value] of added) {
			headers.set(name, value)
		}
		headers.set("accept-encoding", "identity")
		if (lease?.valid() === false || request.signal.aborted) {
			return { refused: "The connection changed before this request.", status: 403 }
		}
		const requestWithCredential = new Request(signed?.request ?? request, {
			headers,
			redirect: "manual",
		})
		const outbound =
			address === request.url ? requestWithCredential : new Request(address, requestWithCredential)
		if (fixedHeaders.some(([name, value]) => outbound.headers.get(name) !== value)) {
			return fixedHeaderConflict
		}
		// A held access token the API refuses is replaced once, so only that case keeps a copy to resend.
		const again = rule !== undefined && bearer?.held === true ? outbound.clone() : undefined
		let response = await fetchFn(outbound).catch(() => null)
		const bearers = bearer === undefined ? [] : [bearer.token]
		const retried =
			response?.status === 401 &&
			rule !== undefined &&
			again !== undefined &&
			lease?.valid() !== false &&
			!request.signal.aborted
		if (!retried) {
			void again?.body?.cancel().catch(() => undefined)
		}
		if (response?.status === 401) {
			lease?.rejected?.()
			bearer?.rejected()
			if (retried) {
				void response.body?.cancel().catch(() => undefined)
				const fresh = await mintedBearer(rule, held.token, fetchFn)
				if (fresh === null) {
					void again.body?.cancel().catch(() => undefined)
					return noToken
				}
				bearers.push(fresh.token)
				const resent = new Headers(again.headers)
				resent.set("Authorization", `Bearer ${fresh.token}`)
				response = await fetchFn(new Request(again, { headers: resent })).catch(() => null)
				if (response?.status === 401) {
					fresh.rejected()
				}
			}
		}
		if (response === null) {
			return {
				refused: `The credential ${credentialId} was added, but ${new URL(request.url).origin} could not be reached.`,
				status: 502,
				outcome_unconfirmed: true,
			}
		}
		const encoding = response.headers.get("content-encoding")?.trim().toLowerCase() ?? ""
		if (encoding !== "" && encoding !== "identity") {
			void response.body?.cancel().catch(() => undefined)
			return { refused: COMPRESSED, status: 502 }
		}
		const secrets = [
			...sentSecrets(binding.send, held.token),
			...(signed === undefined ? [] : [signed.assertion]),
			...bearers.flatMap((earned) => [earned, `Bearer ${earned}`]),
		]
		const scrub = scrubValue(secrets)
		const headerNameSecrets = secrets.flatMap(secretForms).map((form) => form.toLowerCase())
		const clean = (value: string): string => {
			const scrubbed = scrub(value)
			return typeof scrubbed === "string" ? scrubbed : ""
		}
		const answered = new Headers()
		for (const [name, value] of response.headers) {
			if (
				name !== "content-length" &&
				name !== "content-encoding" &&
				!headerNameSecrets.some((form) => name.toLowerCase().includes(form))
			) {
				answered.append(name, clean(value))
			}
		}
		const scrubber = format === "binary" ? scrubStream(secrets) : null
		const body =
			response.body === null || scrubber === null
				? response.body
				: response.body.pipeThrough(scrubber)
		return {
			response: new Response(body, { status: response.status, headers: answered }),
			contentType: response.headers.get("content-type"),
			contentLength: response.headers.get("content-length"),
			redact: scrub,
		}
	}

export const makeMachineFetch = (
	custody: Pick<SecretCustody, "read" | "ended"> & {
		readonly locked?: (credentialId: string) => boolean
	},
	fetchFn: typeof fetch = fetch,
	resolve?: CredentialResolver,
) => {
	const credentialed = makeCredentialedFetch(custody, fetchFn, resolve)
	return async (request: Request): Promise<Response> => {
		const answer = await credentialed(request, "binary")
		return "refused" in answer
			? new Response(answer.refused, { status: answer.status })
			: answer.response
	}
}
