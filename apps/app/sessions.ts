const COOKIE = "__Host-checkfu_session"
export const SESSION_SECONDS = 60 * 60 * 24 * 7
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

export const issueSession = async (
	apiKey: string,
	audience: string,
	now: number,
): Promise<string> => {
	const expires = now + SESSION_SECONDS * 1000
	const binding = base64url(crypto.getRandomValues(new Uint8Array(16)).buffer)
	const mac = await crypto.subtle.sign(
		"HMAC",
		await sessionKey(apiKey),
		sessionPayload(audience, expires, binding),
	)
	return `${expires}.${binding}.${base64url(mac)}`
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

export const authenticateDashboardSession = async (
	request: Request,
	apiKey: string | undefined,
	now: number,
): Promise<{ readonly browserBinding: string } | undefined> => {
	const token = sessionFrom(request)
	if (token === undefined || apiKey === undefined || apiKey === "") {
		return undefined
	}
	const [expiresText, binding, macText, excess] = token.split(".")
	const expires = Number(expiresText)
	const mac = macText === undefined ? undefined : fromBase64url(macText)
	if (
		!Number.isSafeInteger(expires) ||
		expires <= now ||
		binding === undefined ||
		!/^[A-Za-z0-9_-]{22}$/u.test(binding) ||
		mac === undefined ||
		excess !== undefined
	) {
		return undefined
	}
	const valid = await crypto.subtle.verify(
		"HMAC",
		await sessionKey(apiKey),
		mac,
		sessionPayload(new URL(request.url).origin, expires, binding),
	)
	return valid ? { browserBinding: binding } : undefined
}

export const sameKey = async (submitted: string, apiKey: string): Promise<boolean> => {
	const key = await sessionKey(apiKey)
	const expected = await crypto.subtle.sign("HMAC", key, utf8.encode(`sign-in:${apiKey}`))
	return crypto.subtle.verify("HMAC", key, expected, utf8.encode(`sign-in:${submitted}`))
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
