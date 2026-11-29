import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import { BEARER_SEND } from "./CredentialTargetUrl.ts"
import type { CredentialAuth } from "./Schemas.ts"

export const CREDENTIAL_FORMAT_HEADER = "checkfu-credential-format"
export type CredentialFormat = "bearer" | "scoped"

export const bearerCredentialTarget = ({ scope, send }: CredentialAuth): string | undefined =>
	scope.match === "exact" &&
	send.type === "header" &&
	send.name.toLowerCase() === BEARER_SEND.name.toLowerCase() &&
	send.value === BEARER_SEND.value
		? scope.targets[0]
		: undefined

const credentialPath = /\/v1\/vaults\/[^/]+\/credentials(?:\/[^/]+(?:\/archive)?)?$/u

export const hasCredentialFormat = (method: string, path: string): boolean =>
	(method === "GET" || method === "POST") && credentialPath.test(path)

export const requestScopedCredentials = (request: HttpClientRequest.HttpClientRequest) => {
	const path = request.url.split(/[?#]/u, 1)[0] ?? ""
	return request.headers[CREDENTIAL_FORMAT_HEADER] === undefined &&
		hasCredentialFormat(request.method, path)
		? HttpClientRequest.setHeader(request, CREDENTIAL_FORMAT_HEADER, "scoped")
		: request
}

export const withScopedCredentialResponses = <E, R>(client: HttpClient.HttpClient.With<E, R>) =>
	HttpClient.mapRequest(client, requestScopedCredentials)
