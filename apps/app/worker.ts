import {
	authenticateDashboardSession,
	readDashboardCookie,
	cookie,
	issueSession,
	sessionCommand,
	SESSION_SECONDS,
	signOwnerMessage,
	verifyOwnerMessage,
} from "./sessions.ts"
import {
	AGENT_SCOPE_CHANGED,
	AUTOMATION_SCOPE_CHANGED,
	DASHBOARD_SCOPE_CHANGED,
	DASHBOARD_SCOPE_HEADER,
	DASHBOARD_SCOPE_RELOAD,
	DASHBOARD_SCOPE_REQUEST,
	OTHER_KEY,
	OTHER_KEY_STATUS,
} from "./session-scope.ts"
import { DASHBOARD_KEY_HEADER, DASHBOARD_WORKSPACE_HEADER } from "./tab-key.ts"
import { clientAuthorization } from "./client-authorization.ts"
import { ownerOAuthRoutes } from "./oauth.ts"
import { THEME_SCRIPT } from "@checkfu/ui/theme-script"
import { makeRpcStub } from "@alchemy.run/cloudflare/Workers/Rpc"
import { UPCOMING_FIRINGS, upcomingOccurrences } from "@checkfu/domain/Automation"
import { MAX_OPENAPI_DOCUMENT_BYTES } from "@checkfu/sdk/Api"
import {
	AutomationCronSchedule,
	DEFAULT_WORKSPACE_ID,
	WORKSPACE_HEADER,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as FindMyWay from "effect/http/FindMyWay"
import type { ApiShape } from "../api/src/Api.ts"

interface Env {
	readonly OWNER_API?: unknown
	readonly MCP?: { readonly fetch: typeof globalThis.fetch }
	readonly API: { readonly fetch: typeof globalThis.fetch }
	readonly ASSETS: { readonly fetch: typeof globalThis.fetch }
	readonly CHECKFU_DASHBOARD_SECRET?: string
	readonly CHECKFU_PUBLIC_API_URL?: string
}

const MAX_KEY_BYTES = 4096
const MAX_SIGN_IN_BYTES = 3 * MAX_KEY_BYTES + 4
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

const localHost = (url: URL): string | undefined =>
	LOOPBACK.has(url.hostname) || url.hostname.endsWith(".localhost")
		? `app-${url.port === "" ? "local" : url.port}.localhost`
		: undefined
const NO_STORE = { "cache-control": "no-store" }
const webhookScopeRoutes = FindMyWay.make<"detail" | "rotation">({
	maxParamLength: Number.MAX_SAFE_INTEGER,
})
webhookScopeRoutes.on("GET", "/v1/webhooks/:webhook_id", "detail")
webhookScopeRoutes.on(["POST", "HEAD"], "/v1/webhooks/:webhook_id/rotate_secret", "rotation")
const writeScopeRoutes = FindMyWay.make<"automation-scoped" | "automation-write" | "agent">({
	maxParamLength: Number.MAX_SAFE_INTEGER,
})
writeScopeRoutes.on(["GET", "POST"], "/v1/automations/:automation_id", "automation-scoped")
writeScopeRoutes.on("GET", "/v1/automations/:automation_id/runs/:run", "automation-scoped")
writeScopeRoutes.on("POST", "/v1/automations", "automation-write")
writeScopeRoutes.on("POST", "/v1/automations/:automation_id/run", "automation-write")
writeScopeRoutes.on("POST", "/v1/automation_runs/:automation_run_id/rerun", "automation-write")
writeScopeRoutes.on("GET", "/v1/automation_runs/:automation_run_id/delivery", "automation-scoped")
writeScopeRoutes.on("DELETE", "/v1/automation_runs/:automation_run_id/delivery", "automation-write")
writeScopeRoutes.on(
	"GET",
	"/v1/automations/:automation_id/nodes/:node/calibration",
	"automation-scoped",
)
writeScopeRoutes.on(
	"DELETE",
	"/v1/automations/:automation_id/nodes/:node/feedback",
	"automation-write",
)
writeScopeRoutes.on("POST", "/v1/agents", "agent")
writeScopeRoutes.on(["GET", "POST"], "/v1/agents/:agent_id", "agent")
const validSchedule = Schema.is(AutomationCronSchedule)
const isWorkspaceId = Schema.is(WorkspaceId)
const WORKSPACE_COOKIE = "checkfu_workspace"
const openApiPreviewInput = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))
const utf8 = new TextEncoder()

const workspaceFromCookie = (cookieHeader: string | null): string | undefined => {
	if (cookieHeader === null) {
		return undefined
	}
	for (const part of cookieHeader.split(";")) {
		const trimmed = part.trim()
		if (trimmed.startsWith(`${WORKSPACE_COOKIE}=`)) {
			const raw = trimmed.slice(WORKSPACE_COOKIE.length + 1)
			let decoded: string
			try {
				decoded = decodeURIComponent(raw)
			} catch {
				return undefined
			}
			return isWorkspaceId(decoded) && decoded !== DEFAULT_WORKSPACE_ID ? decoded : undefined
		}
	}
	return undefined
}

const assetPolicy = async (): Promise<string> => {
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(THEME_SCRIPT)))
	const script = btoa(String.fromCodePoint(...hash))
	return [
		"default-src 'self'",
		`script-src 'self' 'sha256-${script}'`,
		"img-src 'self' data: blob:",
		"style-src 'self' 'unsafe-inline'",
		"frame-src 'none'",
		"frame-ancestors 'none'",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'self'",
	].join("; ")
}
let assetsPolicy: Promise<string> | undefined

const dashboardAsset = async (response: Response): Promise<Response> => {
	const headers = new Headers(response.headers)
	headers.set("x-content-type-options", "nosniff")
	headers.set("x-frame-options", "DENY")
	headers.set("referrer-policy", "same-origin")
	headers.set("content-security-policy", await (assetsPolicy ??= assetPolicy()))
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	})
}

const signedIn = async (request: Request, env: Env, now: number): Promise<boolean> =>
	(await authenticateDashboardSession(request, env, now)) !== undefined

const webhookScope = (url: URL, env: Env, endpoint: string): string =>
	JSON.stringify(["webhook-rotation", url.origin, env.CHECKFU_PUBLIC_API_URL, endpoint])

const automationScope = (url: URL, env: Env): string | undefined => {
	const apiUrl = env.CHECKFU_PUBLIC_API_URL
	return apiUrl === undefined || apiUrl === ""
		? undefined
		: JSON.stringify(["automation-write", url.origin, apiUrl])
}

const boundedText = async (request: Request, limit: number): Promise<string | undefined> => {
	if (request.body === null) {
		return ""
	}
	const reader = request.body.getReader()
	const chunks: Array<Uint8Array> = []
	let size = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) {
			const bytes = new Uint8Array(size)
			let offset = 0
			for (const chunk of chunks) {
				bytes.set(chunk, offset)
				offset += chunk.byteLength
			}
			return new TextDecoder().decode(bytes)
		}
		size += value.byteLength
		if (size > limit) {
			await reader.cancel()
			return undefined
		}
		chunks.push(value)
	}
}

const KEY_MESSAGE = "signed-in-key"

const keyHeader = async (subject: string) => ({
	[DASHBOARD_KEY_HEADER]: await signOwnerMessage(subject, KEY_MESSAGE),
})

const openedWithOtherKey = async (
	request: Request,
	url: URL,
	env: Env,
	now: number,
): Promise<boolean> => {
	const opened = request.headers.get(DASHBOARD_KEY_HEADER)
	if (opened === null || url.pathname === "/auth/sign-in" || url.pathname === "/auth/sign-out") {
		return false
	}
	const subject = (await readDashboardCookie(request, env, now))?.subject
	return subject !== undefined && !(await verifyOwnerMessage(subject, KEY_MESSAGE, opened))
}

const signIn = async (request: Request, env: Env, now: number): Promise<Response> => {
	if (
		env.CHECKFU_DASHBOARD_SECRET === undefined ||
		env.CHECKFU_DASHBOARD_SECRET === "" ||
		!env.OWNER_API
	) {
		return new Response(null, { status: 503 })
	}
	if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
		return new Response(null, { status: 415 })
	}
	const body = await boundedText(request, MAX_SIGN_IN_BYTES)
	if (body === undefined) {
		return new Response(null, { status: 413 })
	}
	const key = new URLSearchParams(body).get("key")?.trim()
	if (key === undefined || key === "") {
		return new Response(null, { status: 400 })
	}
	if (utf8.encode(key).byteLength > MAX_KEY_BYTES) {
		return new Response(null, { status: 413 })
	}
	const address = request.headers.get("cf-connecting-ip")
	const result = await sessionCommand(env, {
		type: "open",
		key,
		...(address === null ? {} : { address }),
	})
	if (result?.type === "limited") {
		return new Response(null, {
			status: 429,
			headers: { "retry-after": String(result.retry_after_seconds) },
		})
	}
	if (result?.type !== "opened") {
		return new Response(null, { status: 401 })
	}
	const subject = await signOwnerMessage(env.CHECKFU_DASHBOARD_SECRET, "subject:" + key)
	return new Response(null, {
		status: 204,
		headers: {
			...(await keyHeader(subject)),
			"set-cookie": cookie(
				await issueSession(
					env.CHECKFU_DASHBOARD_SECRET,
					new URL(request.url).origin,
					now,
					result.token,
					subject,
				),
				SESSION_SECONDS,
			),
		},
	})
}

const proxy = async (request: Request, url: URL, env: Env, now: number): Promise<Response> => {
	const headers = new Headers(request.headers)
	const scope = headers.get(DASHBOARD_SCOPE_HEADER)
	const route = webhookScopeRoutes.find(request.method, request.url)
	const endpoint = route?.params["webhook_id"]
	const scopedRead =
		scope === DASHBOARD_SCOPE_REQUEST && endpoint !== undefined && route?.handler === "detail"
	const scopedRotation =
		endpoint !== undefined &&
		route?.handler === "rotation" &&
		(request.method === "POST" || (request.method === "HEAD" && scope !== null))
	const writeRoute = writeScopeRoutes.find(request.method, request.url)?.handler
	const scopedWrite =
		writeRoute === "automation-write" || (writeRoute !== undefined && scope !== null)
	const session = await authenticateDashboardSession(request, env, now)
	const key = session?.subject
	const authenticated = key !== undefined && session !== undefined
	const cookieWorkspace = headers.has(WORKSPACE_HEADER)
		? undefined
		: workspaceFromCookie(request.headers.get("cookie"))
	headers.delete("cookie")
	headers.delete("x-api-key")
	headers.delete("authorization")
	headers.delete(DASHBOARD_SCOPE_HEADER)
	headers.delete(DASHBOARD_KEY_HEADER)
	if (cookieWorkspace !== undefined) {
		headers.set(WORKSPACE_HEADER, cookieWorkspace)
	}
	if (scopedRotation || scopedWrite) {
		if (!authenticated) {
			return new Response(null, { status: 401, headers: NO_STORE })
		}
		const expected = scopedRotation ? webhookScope(url, env, endpoint) : automationScope(url, env)
		if (
			scope === null ||
			expected === undefined ||
			!(await verifyOwnerMessage(key, expected, scope))
		) {
			return Response.json(
				{
					error: {
						type: DASHBOARD_SCOPE_CHANGED,
						message: scopedRotation
							? DASHBOARD_SCOPE_RELOAD
							: writeRoute === "agent"
								? AGENT_SCOPE_CHANGED
								: AUTOMATION_SCOPE_CHANGED,
					},
				},
				{ status: 409, headers: NO_STORE },
			)
		}
		if (request.method === "HEAD") {
			return new Response(null, { status: 204, headers: NO_STORE })
		}
	}
	if (authenticated) {
		headers.set("authorization", `Bearer ${session.token}`)
		if (session.workspace !== null && !request.headers.has(WORKSPACE_HEADER)) {
			headers.set(WORKSPACE_HEADER, session.workspace)
		}
	}
	const upstream = new URL(env.CHECKFU_PUBLIC_API_URL || url.origin)
	upstream.pathname = url.pathname
	upstream.search = url.search
	headers.delete("host")
	const response = await env.API.fetch(new Request(upstream, new Request(request, { headers })))
	if (scopedRead && authenticated && response.ok) {
		const scoped = new Response(response.body, response)
		scoped.headers.set(
			DASHBOARD_SCOPE_HEADER,
			await signOwnerMessage(key, webhookScope(url, env, endpoint)),
		)
		scoped.headers.set("cache-control", "no-store")
		return scoped
	}
	return response
}

export default {
	fetch: async (request: Request, env: Env): Promise<Response> => {
		const url = new URL(request.url)
		const now = Date.now()
		const unsafe = request.method !== "GET" && request.method !== "HEAD"
		const local = localHost(url)
		if (local !== undefined && url.hostname !== local) {
			if (unsafe) {
				return new Response(null, { status: 421 })
			}
			url.hostname = local
			return Response.redirect(url.href, 307)
		}
		const delegated = await clientAuthorization(request, env, now, boundedText)
		if (delegated) {
			return delegated
		}
		if (unsafe && request.headers.get("origin") !== url.origin) {
			return new Response(null, { status: 403 })
		}
		if (unsafe && (await openedWithOtherKey(request, url, env, now))) {
			return Response.json(
				{ error: { type: DASHBOARD_SCOPE_CHANGED, message: OTHER_KEY } },
				{ status: OTHER_KEY_STATUS, headers: NO_STORE },
			)
		}
		if (url.pathname === "/dashboard/openapi-preview") {
			if (request.method !== "POST") {
				return new Response(null, { status: 405, headers: { ...NO_STORE, allow: "POST" } })
			}
			const current = await authenticateDashboardSession(request, env, now)
			if (current && current.workspace !== null) {
				return new Response(null, { status: 403, headers: NO_STORE })
			}
			if (!current) {
				return new Response(null, { status: 401, headers: NO_STORE })
			}
			if (env.OWNER_API === undefined) {
				return new Response(null, { status: 503, headers: NO_STORE })
			}
			const body = await boundedText(request, MAX_OPENAPI_DOCUMENT_BYTES + 16 * 1024)
			if (body === undefined) {
				return new Response(null, { status: 413, headers: NO_STORE })
			}
			const input = openApiPreviewInput(body)
			if (input._tag === "None") {
				return new Response(null, { status: 400, headers: NO_STORE })
			}
			const api = makeRpcStub<Pick<ApiShape, "previewOpenApi">>(env.OWNER_API)
			const result = await Effect.runPromise(api.previewOpenApi(input.value))
			return Response.json(result, { status: result.ok ? 200 : result.status, headers: NO_STORE })
		}
		const oauth = await ownerOAuthRoutes(request, env, now)
		if (oauth !== undefined) {
			return oauth
		}
		if (url.pathname.startsWith("/v1/")) {
			return proxy(request, url, env, now)
		}
		if (url.pathname === "/dashboard/automation-schedule") {
			if (request.method !== "GET") {
				return new Response(null, { status: 405, headers: { ...NO_STORE, allow: "GET" } })
			}
			if (!(await signedIn(request, env, now))) {
				return new Response(null, { status: 401, headers: NO_STORE })
			}
			const schedule = {
				type: "cron",
				expression: url.searchParams.get("expression"),
				timezone: url.searchParams.get("timezone"),
			}
			const firings = validSchedule(schedule)
				? upcomingOccurrences(schedule.expression, schedule.timezone, now, UPCOMING_FIRINGS)
				: []
			return Response.json(
				firings.map((at) => new Date(at).toISOString()),
				{ headers: NO_STORE },
			)
		}
		if (url.pathname === "/auth/session" && request.method === "GET") {
			const session = await authenticateDashboardSession(request, env, now)
			if (session === undefined) {
				return new Response(null, { status: 401, headers: NO_STORE })
			}
			if (request.headers.get(DASHBOARD_SCOPE_HEADER) === DASHBOARD_SCOPE_REQUEST) {
				const scope = automationScope(url, env)
				return scope === undefined
					? new Response(null, { status: 503, headers: NO_STORE })
					: new Response(null, {
							status: 204,
							headers: {
								...NO_STORE,
								[DASHBOARD_SCOPE_HEADER]: await signOwnerMessage(session.subject, scope),
							},
						})
			}
			return new Response(null, {
				status: 204,
				headers: {
					...NO_STORE,
					...(await keyHeader(session.subject)),
					...(session.workspace === null
						? {}
						: { [DASHBOARD_WORKSPACE_HEADER]: session.workspace }),
				},
			})
		}
		if (url.pathname === "/auth/deployment" && request.method === "GET") {
			if (!(await signedIn(request, env, now))) {
				return new Response(null, { status: 401, headers: NO_STORE })
			}
			const apiUrl = env.CHECKFU_PUBLIC_API_URL
			return apiUrl === undefined || apiUrl === ""
				? new Response(null, { status: 503, headers: NO_STORE })
				: Response.json({ api_url: apiUrl }, { headers: NO_STORE })
		}
		if (url.pathname === "/auth/sign-in" && request.method === "POST") {
			return signIn(request, env, now)
		}
		if (url.pathname === "/auth/sessions" && request.method === "GET") {
			const current = await authenticateDashboardSession(request, env, now)
			if (!current) {
				return new Response(null, { status: 401, headers: NO_STORE })
			}
			const result = await sessionCommand(env, { type: "list", token: current.token })
			return result?.type === "sessions"
				? Response.json({ current: current.id, sessions: result.sessions }, { headers: NO_STORE })
				: new Response(null, { status: 401, headers: NO_STORE })
		}
		if (url.pathname.startsWith("/auth/sessions/") && request.method === "DELETE") {
			const current = await authenticateDashboardSession(request, env, now)
			if (!current) {
				return new Response(null, { status: 401, headers: NO_STORE })
			}
			const id = url.pathname.slice("/auth/sessions/".length)
			const result = await sessionCommand(env, { type: "revoke", id, token: current.token })
			return new Response(null, {
				status: result?.type === "revoked" ? 204 : 404,
				headers: NO_STORE,
			})
		}
		if (url.pathname === "/auth/sign-out" && request.method === "POST") {
			const current = await authenticateDashboardSession(request, env, now)
			if (current) {
				await sessionCommand(env, { type: "revoke", token: current.token, id: current.id })
			}
			return new Response(null, { status: 204, headers: { "set-cookie": cookie("", 0) } })
		}
		if (url.pathname.startsWith("/auth/")) {
			return new Response(null, { status: 404 })
		}
		return dashboardAsset(await env.ASSETS.fetch(request))
	},
}
