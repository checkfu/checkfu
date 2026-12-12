import { fromOpenApi } from "@checkfu/integrations/api"
import {
	canonicalCredentialTarget,
	sendProblem,
	TOKEN_PLACEHOLDER,
} from "@checkfu/sdk/CredentialTarget"
import type { CredentialSend } from "@checkfu/sdk/CredentialTarget"
import type { OpenApiSignIn } from "@checkfu/sdk/Schemas"
import { MAX_OPENAPI_SIGN_IN_CREDENTIALS } from "@checkfu/sdk/Schemas"
import type * as Schema from "effect/Schema"

type SignInCredential = OpenApiSignIn["credentials"][number]

const UNSENDABLE = "a sign-in a vault credential cannot send"

const unsaved = (type: string | undefined): string => {
	switch (type) {
		case "oauth":
			return "an OAuth authorization code flow"
		case "client_credentials":
			return "OAuth client credentials"
		case "openid_connect":
			return "OpenID Connect"
		default:
			return UNSENDABLE
	}
}

/** The sign-in a document's security schemes describe, from the importer's security excerpt. */
export const signInOf = (
	security: Schema.JsonObject,
	base_url: string,
): OpenApiSignIn | undefined => {
	const read = fromOpenApi(security)
	if (read === null) {
		return undefined
	}
	const { credentials, surfaces } = read.definition.reference
	const targets = [canonicalCredentialTarget(base_url)]
	const described = (surfaces.api?.accepts ?? []).map(({ credential, send }): SignInCredential => {
		const entry = credentials[credential]
		const label = entry?.label ?? credential
		const refuse = (reason: string) => ({ id: credential, label, supported: false, reason })
		if (send === undefined || "path" in send) {
			return refuse(unsaved(entry?.type))
		}
		const rule: CredentialSend =
			"basic" in send
				? { type: "basic", username: "", password: TOKEN_PLACEHOLDER }
				: "query" in send
					? { type: "query", name: send.query }
					: { type: "header", name: send.header, value: send.value }
		const problem = sendProblem(rule)
		return problem === undefined
			? {
					id: credential,
					label,
					credential: { type: "static_secret", scope: { match: "prefix", targets }, send: rule },
					supported: true,
				}
			: refuse(problem)
	})
	const unsupported = read.unsupported.map(({ scheme, reason }): SignInCredential => ({
		id: scheme,
		label: scheme,
		supported: false,
		reason,
	}))
	return {
		base_url,
		credentials: [...described, ...unsupported].slice(0, MAX_OPENAPI_SIGN_IN_CREDENTIALS),
	}
}
