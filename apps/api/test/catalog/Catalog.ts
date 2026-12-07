import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as Data from "effect/Data"
import * as Predicate from "effect/Predicate"
import { parse } from "yaml"
import { prepareOAuthAuthorization } from "../../src/Connection/OAuthAuthorization.ts"

export const recordedDirectory = fileURLToPath(new URL("recorded", import.meta.url))

export interface Address {
	readonly id: string
	readonly url: string
	readonly templated: boolean
}

export const catalogAddresses = (): ReadonlyArray<Address> => {
	const services = join(
		dirname(fileURLToPath(import.meta.resolve("@checkfu/integrations/catalog"))),
		"../catalog/services",
	)
	return readdirSync(services)
		.filter((file) => file.endsWith(".yaml"))
		.toSorted()
		.flatMap((file) => {
			const service = parse(readFileSync(join(services, file), "utf8")) as {
				readonly id: string
				readonly reference?: { readonly surfaces?: { readonly mcp?: { readonly url?: string } } }
			}
			const url = service.reference?.surfaces?.mcp?.url
			return url === undefined ? [] : [{ id: service.id, url, templated: url.includes("{") }]
		})
}

export type Exchange = {
	readonly method: string
	readonly url: string
	readonly status: number
	readonly headers: Readonly<Record<string, string>>
	readonly body: string
}

export type Recording = {
	readonly id: string
	readonly url: string
	readonly skipped?: "templated"
	readonly blocked?: number
	readonly exchanges: ReadonlyArray<Exchange>
}

export const RECORDED_HEADERS = ["content-type", "www-authenticate"] as const

export class RegistrationNotSent extends Data.TaggedError("RegistrationNotSent")<{
	readonly url: string
}> {}

export const discoveryOnly = (server: string, init: RequestInit | undefined, url: string) => {
	const method = init?.method ?? "GET"
	if (method !== "GET" && !(method === "POST" && url === new URL(server).href)) {
		throw new RegistrationNotSent({ url })
	}
	return method
}

export const planOf = async (server: string, send: typeof fetch): Promise<string> => {
	try {
		const prepared = await prepareOAuthAuthorization({
			server,
			origin: "https://dashboard.example",
			scope: "",
			fetch: send,
		})
		return prepared.profile.client_id.startsWith(
			"https://dashboard.example/.well-known/oauth-client",
		)
			? `client-ID document (${prepared.profile.client_auth})`
			: `client ${prepared.profile.client_auth}`
	} catch (error) {
		const cause = Predicate.hasProperty(error, "cause") ? error.cause : null
		if (
			Predicate.isTagged(error, "RegistrationNotSent") ||
			Predicate.isTagged(cause, "RegistrationNotSent")
		) {
			return "dynamic registration"
		}
		if (Predicate.isTagged(error, "OAuthClientRequired")) {
			return "needs a pre-registered client"
		}
		return `refused: ${Predicate.hasProperty(error, "message") ? String(error.message) : String(error)}`
	}
}
