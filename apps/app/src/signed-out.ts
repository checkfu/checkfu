import { SIGNED_OUT_EVENT } from "./signed-out-event.ts"

// Requests the dashboard makes of its own server for a page: the Checkfu API and the dashboard's
// helpers. Sign-in and the session check answer 401 for their own reasons and are not these.
const OWN_PATHS = ["/v1/", "/connections/", "/dashboard/"]

const isOwnRequest = (input: Parameters<typeof fetch>[0]): boolean => {
	const url = new URL(
		typeof input === "string" ? input : "url" in input ? input.url : input.href,
		location.href,
	)
	return url.origin === location.origin && OWN_PATHS.some((path) => url.pathname.startsWith(path))
}

const watching = new WeakSet<typeof fetch>()

/**
 * The one place a refused session is noticed: every page's request goes through `fetch`, so a 401 to
 * the dashboard's own API is told to the dashboard, which checks the session and returns to sign-in
 * when it is gone. Returns the function that puts the earlier `fetch` back.
 */
export const watchSignedOut = (): (() => void) => {
	const original = globalThis.fetch
	if (watching.has(original)) {
		return () => undefined
	}
	const watched: typeof fetch = async (input, init) => {
		const response = await original(input, init)
		if (response.status === 401 && isOwnRequest(input)) {
			document.dispatchEvent(new CustomEvent(SIGNED_OUT_EVENT))
		}
		return response
	}
	watching.add(watched)
	globalThis.fetch = watched
	return () => {
		if (globalThis.fetch === watched) {
			globalThis.fetch = original
		}
	}
}
