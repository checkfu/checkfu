import { AlchemyContext } from "alchemy/AlchemyContext"
import { Stage } from "alchemy/Stage"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import {
	WEBHOOK_LOCAL_RUNTIME_ENV,
	WEBHOOK_LOCAL_RUNTIME_VALUE,
} from "../Webhooks/WebhookEgressConfig.ts"

export const MCP_ADDRESS_REQUIRED = "The MCP server needs a public HTTPS address."

export const allowLoopbackMcp = Effect.gen(function* () {
	const local = yield* Config.option(Config.String(WEBHOOK_LOCAL_RUNTIME_ENV))
	const stage = yield* Config.option(Config.String("ALCHEMY_STAGE"))
	return (
		Option.getOrUndefined(local) === WEBHOOK_LOCAL_RUNTIME_VALUE &&
		Option.getOrUndefined(stage) !== "production"
	)
}).pipe(Effect.orDie)

export const mcpLocalRuntimeEnv = Effect.gen(function* () {
	const runtime = yield* Effect.serviceOption(AlchemyContext)
	const stage = yield* Effect.serviceOption(Stage)
	return Option.getOrUndefined(runtime)?.dev === true &&
		Option.getOrUndefined(stage) !== "production"
		? { [WEBHOOK_LOCAL_RUNTIME_ENV]: WEBHOOK_LOCAL_RUNTIME_VALUE }
		: {}
})

export const mcpAddressAllowed = (value: string, allowLoopback: boolean): boolean => {
	if (parsePublicHttpsWebhookUrl(value) !== null) {
		return true
	}
	if (!allowLoopback || value.includes("#")) {
		return false
	}
	const parsed = URL.canParse(value) ? new URL(value) : null
	return (
		parsed !== null &&
		parsed.protocol === "http:" &&
		parsed.username === "" &&
		parsed.password === "" &&
		["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
	)
}

export const MAX_MCP_REDIRECTS = 5

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const CROSS_ORIGIN_HEADERS = new Set([
	"accept",
	"content-type",
	"last-event-id",
	"mcp-protocol-version",
	"mcp-session-id",
])

const REPLAYABLE_BODIES = new Set(["[object ArrayBuffer]", "[object URLSearchParams]"])

const replayable = (body: RequestInit["body"]): boolean =>
	body === undefined ||
	body === null ||
	typeof body === "string" ||
	ArrayBuffer.isView(body) ||
	REPLAYABLE_BODIES.has(Object.prototype.toString.call(body))

export const makeMcpNetwork =
	(network: typeof fetch, allowLoopback: boolean, maxRedirects = MAX_MCP_REDIRECTS): typeof fetch =>
	async (input, init) => {
		const request = typeof input === "object" && "url" in input ? input : null
		const first = request?.url ?? String(input)
		if (!mcpAddressAllowed(first, allowLoopback)) {
			throw new Error(MCP_ADDRESS_REQUIRED)
		}
		const origin = new URL(first).origin
		const method = (init?.method ?? request?.method ?? "GET").toUpperCase()
		const headers = new Headers(init?.headers ?? request?.headers)
		const body = init?.body ?? request?.body
		let response = await network(input, { ...init, redirect: "manual" })
		let address = first
		let withheld: ReadonlyArray<string> = []
		for (let hop = 0; REDIRECT_STATUSES.has(response.status); hop++) {
			void response.body?.cancel().catch(() => undefined)
			const location = response.headers.get("location")
			const next = location === null ? null : URL.parse(location, address)
			if (next === null) {
				throw new Error("The MCP server redirected without a valid location.")
			}
			if (hop >= maxRedirects) {
				throw new Error(
					maxRedirects === 0
						? "The MCP server redirected the request."
						: `The MCP server redirected more than ${maxRedirects} times.`,
				)
			}
			if (
				method !== "GET" &&
				method !== "HEAD" &&
				response.status !== 307 &&
				response.status !== 308
			) {
				throw new Error(
					`The MCP server answered ${method} with ${response.status} to ${next.origin}${next.pathname}, which drops the request body. Set the server's URL to the new address.`,
				)
			}
			if (!replayable(body)) {
				throw new Error("The MCP server redirected a request whose body cannot be sent again.")
			}
			if (!mcpAddressAllowed(next.href, allowLoopback)) {
				throw new Error(`The MCP server redirected to ${next.origin}. ${MCP_ADDRESS_REQUIRED}`)
			}
			address = next.href
			withheld =
				next.origin === origin
					? []
					: [...headers.keys()].filter((name) => !CROSS_ORIGIN_HEADERS.has(name))
			response = await network(address, {
				...init,
				method,
				headers: new Headers([...headers].filter(([name]) => !withheld.includes(name))),
				...(body === undefined || body === null ? {} : { body }),
				redirect: "manual",
			})
		}
		if (withheld.length > 0 && (response.status === 401 || response.status === 403)) {
			void response.body?.cancel().catch(() => undefined)
			throw new Error(
				`The MCP server redirected to ${new URL(address).origin}, which answered ${response.status}. Its credentials are sent only to ${origin}; set the server's URL to the new address.`,
			)
		}
		return response
	}
