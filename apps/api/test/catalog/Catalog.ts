import { catalogByKind } from "@checkfu/integrations/catalog"
import { fileURLToPath } from "node:url"
import * as Data from "effect/Data"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import { prepareOAuthAuthorization } from "../../src/Connection/OAuthAuthorization.ts"

export const recordedDirectory = fileURLToPath(new URL("recorded", import.meta.url))

export interface Address {
	readonly id: string
	readonly url: string
	readonly templated: boolean
}

const readMcpModule = Schema.decodeUnknownSync(
	Schema.Struct({
		default: Schema.Struct({
			reference: Schema.Struct({
				surfaces: Schema.Struct({ mcp: Schema.Struct({ url: Schema.String }) }),
			}),
		}),
	}),
)

export const catalogAddresses = async (): Promise<ReadonlyArray<Address>> => {
	const ids = catalogByKind.connector
		.filter((entry) => entry.capabilities.some(({ surface }) => surface === "mcp"))
		.map(({ id }) => id)
		.toSorted()
	return Promise.all(
		ids.map(async (id) => {
			const module: unknown = await import(`@checkfu/integrations/services/${id}`)
			const { url } = readMcpModule(module).default.reference.surfaces.mcp
			return { id, url, templated: url.includes("{") }
		}),
	)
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
