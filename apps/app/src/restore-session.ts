import { isCurrentKey } from "./signed-in-key.ts"

const restoreSessionTimeoutMs = 8000
const atSignIn = () => location.pathname === "/sign-in"
type FocusableElement = Element & Pick<HTMLElement, "focus">
const canFocus = (element: Element): element is FocusableElement =>
	"focus" in element && typeof element.focus === "function"

const sessionCheck = (root: HTMLElement, leaveEndedSession: () => void) => {
	const notice = document.getElementById("session-restore")
	const reload = notice?.querySelector<HTMLButtonElement>("#restore-reload")
	const status = notice?.querySelector("p")
	const retry = notice?.querySelector<HTMLButtonElement>("#restore-retry")
	if (!notice || !reload || !status || !retry) {
		return
	}
	let active: AbortController | undefined
	let previousFocus: FocusableElement | undefined
	const cancel = () => {
		const check = active
		active = undefined
		check?.abort()
	}
	const showDashboard = () => {
		notice.hidden = true
		retry.hidden = true
		root.hidden = false
		if (previousFocus?.isConnected) {
			previousFocus.focus({ preventScroll: true })
		}
		previousFocus = undefined
	}
	const showSignIn = () => {
		if (!atSignIn()) {
			return
		}
		cancel()
		const input = root.querySelector<HTMLInputElement>("#sign-in-key")
		if (input) {
			showDashboard()
			input.focus({ preventScroll: true })
			signInObserver.disconnect()
		} else {
			reload.hidden = false
			retry.hidden = true
		}
	}
	const signInObserver = new MutationObserver(showSignIn)
	const check = () => {
		signInObserver.observe(root, { childList: true, subtree: true })
		if (atSignIn()) {
			showSignIn()
			return
		}
		if (active !== undefined) {
			return
		}
		const controller = new AbortController()
		active = controller
		status.textContent = "Checking session…"
		retry.ariaDisabled = "true"
		const finish = (response?: Response) => {
			if (active !== controller) {
				return
			}
			cancel()
			if (atSignIn()) {
				showSignIn()
			} else if (response?.status === 204 && isCurrentKey(response)) {
				signInObserver.disconnect()
				showDashboard()
			} else if (response?.status === 204 || response?.status === 401) {
				leaveEndedSession()
			} else {
				status.textContent = "Could not check your session."
				reload.hidden = true
				retry.hidden = false
				retry.ariaDisabled = null
			}
		}
		const deadline = AbortSignal.timeout(restoreSessionTimeoutMs)
		deadline.addEventListener("abort", () => finish(), { once: true, signal: controller.signal })
		void fetch("/auth/session", { cache: "no-store", signal: controller.signal }).then(finish, () =>
			finish(),
		)
	}
	retry.addEventListener("click", check)
	window.addEventListener("pagehide", () => {
		cancel()
		signInObserver.disconnect()
		retry.hidden = true
		reload.hidden = false
	})
	return (focus?: Element | null) => {
		if (focus && root.contains(focus) && canFocus(focus)) {
			previousFocus = focus
		}
		check()
	}
}

let check: ReturnType<typeof sessionCheck>
export default function restoreSession(
	root: HTMLElement,
	leaveEndedSession: () => void,
	focus?: Element | null,
) {
	;(check ??= sessionCheck(root, leaveEndedSession))?.(focus)
}
