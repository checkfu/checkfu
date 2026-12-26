import { DASHBOARD_KEY_HEADER, DASHBOARD_WORKSPACE_HEADER } from "../tab-key.ts"

/** The value the server gives for the key of this tab's sign-in. It is held in memory only. */
let current: string | undefined
let workspace: string | undefined

/** The one workspace this tab's key belongs to. A root key has none, and chooses among all of them. */
export const keyWorkspace = () => workspace

/**
 * Whether what is typed in this tab stays. After a sign-in over a page it stays only for the key it was
 * typed under. On a page visit or the sign-in page a key that is not known is no sign of another one.
 */
export const keepsTab = (
	overPage: boolean,
	before: string | undefined,
	after: string | undefined,
): boolean => (before === undefined || after === undefined ? !overPage : before === after)

const keyIn = (response: Response) => response.headers.get(DASHBOARD_KEY_HEADER) ?? undefined

export const isCurrentKey = (response: Response) => keepsTab(true, current, keyIn(response))

/** A visit whose answer names no key leaves the known one as it is. */
export const visitWithKey = (response: Response): boolean => {
	const before = current
	const after = keyIn(response)
	current = after ?? before
	workspace = response.headers.get(DASHBOARD_WORKSPACE_HEADER) ?? undefined
	return keepsTab(false, before, after)
}

export const signInWithKey = (response: Response, overPage: boolean): boolean => {
	const before = current
	current = keyIn(response)
	return keepsTab(overPage, before, current)
}

const never = new Promise<never>(() => {})
let leaving = false

/**
 * A request as this tab sends it: it names the key the tab was opened with, and the Worker refuses a
 * change under another one. A tab that loads afresh sends nothing: `current` may already be the next key.
 */
export const asThisTab = (init: RequestInit | undefined): Promise<RequestInit> | RequestInit => {
	const headers = new Headers(init?.headers)
	if (current !== undefined) {
		headers.set(DASHBOARD_KEY_HEADER, current)
	}
	return leaving ? never : { ...init, headers }
}

/** Loads the tab afresh, with the page hidden and marked for `main.ts` to ask nothing. It never resolves. */
export const loadAfresh = (href?: string): Promise<never> => {
	leaving = true
	const root = document.getElementById("root")
	if (root !== null) {
		root.hidden = true
		root.dataset["leaving"] = ""
	}
	if (href === undefined) {
		location.reload()
	} else {
		location.replace(href)
	}
	return never
}
