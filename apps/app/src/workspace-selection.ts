import { keyWorkspace } from "./signed-in-key.ts"

export const DEFAULT_WORKSPACE_ID = "ws_default"
const WORKSPACE_COOKIE = "checkfu_workspace"
const WORKSPACE_STORAGE_KEY = "checkfu:workspace"
const WORKSPACE_NAME_STORAGE_KEY = "checkfu:workspace_name"

const isValidWorkspaceId = (value: string): boolean =>
	value.length > 0 &&
	value.length <= 128 &&
	!/[/?#\\\s\p{Cc}]/u.test(value) &&
	value !== "." &&
	value !== ".."

const readCookie = (): string | undefined => {
	if (typeof document === "undefined") {
		return undefined
	}
	for (const part of document.cookie.split(";")) {
		const trimmed = part.trim()
		if (trimmed.startsWith(`${WORKSPACE_COOKIE}=`)) {
			try {
				return decodeURIComponent(trimmed.slice(WORKSPACE_COOKIE.length + 1))
			} catch {
				return undefined
			}
		}
	}
	return undefined
}

export const getActiveWorkspaceId = (): string => {
	const own = keyWorkspace()
	if (own !== undefined) {
		return own
	}
	try {
		const stored =
			typeof localStorage === "undefined" ? null : localStorage.getItem(WORKSPACE_STORAGE_KEY)
		if (stored !== null && isValidWorkspaceId(stored)) {
			return stored
		}
	} catch {
		/* Fall back to cookie or default workspace. */
	}
	const cookieVal = readCookie()
	if (cookieVal !== undefined && isValidWorkspaceId(cookieVal)) {
		return cookieVal
	}
	return DEFAULT_WORKSPACE_ID
}

export const getActiveWorkspaceName = (id: string): string => {
	if (id === DEFAULT_WORKSPACE_ID) {
		return "Default"
	}
	try {
		const stored =
			typeof localStorage === "undefined" ? null : localStorage.getItem(WORKSPACE_NAME_STORAGE_KEY)
		if (stored !== null && stored.trim().length > 0) {
			return stored
		}
	} catch {
		/* Fall back to workspace ID. */
	}
	return id
}

export const setActiveWorkspaceId = (id: string, name?: string): void => {
	if (!isValidWorkspaceId(id)) {
		return
	}
	try {
		if (typeof localStorage !== "undefined") {
			if (id === DEFAULT_WORKSPACE_ID) {
				localStorage.removeItem(WORKSPACE_STORAGE_KEY)
				localStorage.removeItem(WORKSPACE_NAME_STORAGE_KEY)
			} else {
				localStorage.setItem(WORKSPACE_STORAGE_KEY, id)
				if (name !== undefined && name.trim().length > 0) {
					localStorage.setItem(WORKSPACE_NAME_STORAGE_KEY, name.trim())
				} else {
					localStorage.removeItem(WORKSPACE_NAME_STORAGE_KEY)
				}
			}
		}
	} catch {
		/* Cookie still scopes proxied requests. */
	}
	if (typeof document !== "undefined") {
		const secure =
			typeof location !== "undefined" && location.protocol === "https:" ? "; Secure" : ""
		document.cookie =
			id === DEFAULT_WORKSPACE_ID
				? `${WORKSPACE_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure}`
				: `${WORKSPACE_COOKIE}=${encodeURIComponent(id)}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`
	}
}
