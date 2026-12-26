import "@fontsource-variable/inter"
import "./styles.css"

const root = document.getElementById("root")
if (root !== null) {
	const notice = document.getElementById("session-restore")
	document.getElementById("restore-reload")?.addEventListener("click", () => location.reload())
	// Chrome calls the window's listeners in the order they were added. This one is added before any
	// form's, so no unsaved text can hold a hidden page that loads afresh for its sign-in.
	window.addEventListener("beforeunload", (event) => {
		if (root.dataset["leaving"] !== undefined) {
			event.stopImmediatePropagation()
		}
	})
	const leaveEndedSession = () => {
		root.dataset["leaving"] = ""
		location.reload()
	}
	let departures = 0
	window.addEventListener("pagehide", () => {
		departures++
	})
	window.addEventListener("pageshow", (event) => {
		if (!notice || !event.persisted || (location.pathname === "/sign-in" && !root.hidden)) {
			return
		}
		const focus = document.activeElement
		const departure = departures
		root.hidden = true
		notice.hidden = false
		void import("./restore-session.ts").then(
			(module) => {
				if (departure === departures) {
					module.default(root, leaveEndedSession, focus)
				}
			},
			() => {},
		)
	})
	const showLoadError = () => {
		root.textContent = "Could not load Checkfu. Try reloading."
	}
	try {
		const entry = await import("./effect-ui/entry.ts")
		entry.start(root, showLoadError)
	} catch {
		showLoadError()
	}
}
