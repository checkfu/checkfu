import "./styles.css"

const root = document.getElementById("root")
if (root !== null) {
	window.addEventListener("pageshow", (event) => {
		if (!event.persisted || location.pathname === "/sign-in") {
			return
		}
		// The session can expire or end in a different document while this one is suspended.
		root.hidden = true
		void fetch("/auth/session", { cache: "no-store" }).then(
			(response) => {
				if (response.ok) {
					root.hidden = false
				} else {
					location.reload()
				}
			},
			() => location.reload(),
		)
	})
	const showLoadError = () => {
		root.textContent = "Could not load Checkfu. Reload to try again."
	}
	try {
		const { start } = await import("./effect-ui/entry.ts")
		start(root, showLoadError)
	} catch {
		showLoadError()
	}
}
