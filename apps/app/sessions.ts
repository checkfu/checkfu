import { makeRpcStub } from "@alchemy.run/cloudflare/Workers/Rpc"
import * as Effect from "effect/Effect"
import { dashboardSessionData } from "../api/src/Http/DashboardSessionData.ts"
import type { ApiShape } from "../api/src/Api.ts"
interface SessionEnv {
	readonly OWNER_API?: unknown
	readonly CHECKFU_DASHBOARD_SECRET?: string
}
export const sessionCommand = (
	env: SessionEnv,
	action: Parameters<ApiShape["dashboardSession"]>[0],
) =>
	Effect.runPromise(
		makeRpcStub<Pick<ApiShape, "dashboardSession">>(env.OWNER_API)
			.dashboardSession(action)
			.pipe(Effect.map(dashboardSessionData)),
	)
const COOKIE = "__Host-checkfu_session"
export const SESSION_SECONDS = 60 * 60
const utf8 = new TextEncoder()

export const cookie = (value: string, maxAge: number): string =>
	`${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`

const sessionKey = (apiKey: string) =>
	crypto.subtle.importKey("raw", utf8.encode(apiKey), { name: "HMAC", hash: "SHA-256" }, false, [
		"sign",
		"verify",
	])

const base64url = (bytes: ArrayBuffer): string =>
	btoa(String.fromCodePoint(...new Uint8Array(bytes)))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/u, "")

const fromBase64url = (text: string): Uint8Array<ArrayBuffer> | undefined => {
	try {
		const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"))
		return Uint8Array.from(binary, (char) => char.codePointAt(0) ?? 0)
	} catch {
		return undefined
	}
}

const sessionPayload = (audience: string, expires: number, binding: string) =>
	utf8.encode(`checkfu-dashboard-session:${audience}:${expires}:${binding}`)

const cookieKey = async (secret: string) =>
	crypto.subtle.importKey(
		"raw",
		await crypto.subtle.digest("SHA-256", utf8.encode("dashboard-cookie:" + secret)),
		"AES-GCM",
		false,
		["encrypt", "decrypt"],
	)

export const issueSession = async (
	secret: string,
	audience: string,
	now: number,
	token: string,
	subject: string,
) => {
	const expires = now + SESSION_SECONDS * 1000
	const iv = crypto.getRandomValues(new Uint8Array(16))
	const binding = base64url(iv.buffer)
	const sealed = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: sessionPayload(audience, expires, binding) },
		await cookieKey(secret),
		utf8.encode(token + "." + subject),
	)
	return [expires, binding, base64url(sealed)].join(".")
}
const sessionFrom = (request: Request): string | undefined => {
	for (const part of (request.headers.get("cookie") ?? "").split(";")) {
		const [name, value] = part.trim().split("=", 2)
		if (name === COOKIE && value !== undefined) {
			return value
		}
	}
	return undefined
}

/** What the cookie holds. It does not ask whether the session is still active. */
export const readDashboardCookie = async (request: Request, env: SessionEnv, now: number) => {
	const value = sessionFrom(request)
	const secret = env.CHECKFU_DASHBOARD_SECRET
	if (!secret || !env.OWNER_API || !value) {
		return undefined
	}
	const [text, binding, sealed, excess] = value.split(".")
	const expires = Number(text)
	if (
		!Number.isSafeInteger(expires) ||
		expires <= now ||
		!binding ||
		!sealed ||
		excess !== undefined ||
		!/^[A-Za-z0-9_-]{22}$/u.test(binding)
	) {
		return undefined
	}
	const iv = fromBase64url(binding)
	const ciphertext = fromBase64url(sealed)
	if (!iv || !ciphertext) {
		return undefined
	}
	const bytes = await crypto.subtle
		.decrypt(
			{
				name: "AES-GCM",
				iv,
				additionalData: sessionPayload(new URL(request.url).origin, expires, binding),
			},
			await cookieKey(secret),
			ciphertext,
		)
		.catch(() => null)
	if (!bytes) {
		return undefined
	}
	const [token, subject] = new TextDecoder().decode(bytes).split(".")
	return token && subject ? { browserBinding: binding, token, subject } : undefined
}

export const authenticateDashboardSession = async (
	request: Request,
	env: SessionEnv,
	now: number,
) => {
	const held = await readDashboardCookie(request, env, now)
	if (held === undefined) {
		return undefined
	}
	const result = await sessionCommand(env, { type: "inspect", token: held.token })
	return result?.type === "active"
		? { ...held, id: result.id, workspace: result.workspace_id }
		: undefined
}
export const signOwnerMessage = async (apiKey: string, message: string): Promise<string> =>
	base64url(
		await crypto.subtle.sign(
			"HMAC",
			await sessionKey(apiKey),
			utf8.encode(`oauth-owner-v1:${message}`),
		),
	)

export const verifyOwnerMessage = async (
	apiKey: string,
	message: string,
	signature: string,
): Promise<boolean> => {
	const bytes = fromBase64url(signature)
	return (
		bytes !== undefined &&
		(await crypto.subtle.verify(
			"HMAC",
			await sessionKey(apiKey),
			bytes,
			utf8.encode(`oauth-owner-v1:${message}`),
		))
	)
}

export const randomOwnerId = (): string =>
	base64url(crypto.getRandomValues(new Uint8Array(32)).buffer)
