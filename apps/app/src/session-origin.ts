import { automationRunOrigin } from "./automation-run-origin.ts"
import { withAnchor } from "./effect-ui/Navigation.ts"
import { returnTo } from "./return-to.ts"
import { sessionHistoryAnchor } from "./session-navigation.ts"

export const sessionOrigin = (from: string | undefined, sessionId?: string) => {
	const href = returnTo(from)
	const historyLink = (href: string) =>
		sessionId === undefined ? href : withAnchor(href, sessionHistoryAnchor(sessionId))
	if (href === "/sessions" || href?.startsWith("/sessions?") === true) {
		return { href: historyLink(href), label: "Sessions" }
	}
	if (href === "/files" || href?.startsWith("/files?") === true) {
		return { href, label: "Files" }
	}
	if (href === undefined) {
		return undefined
	}
	const agentSearch = /^\/agents\/[^/?#]+\?([^#]+)$/u.exec(href)?.[1]
	if (agentSearch !== undefined && new URLSearchParams(agentSearch).get("view") === "sessions") {
		return { href: historyLink(href), label: "Agent sessions" }
	}
	return automationRunOrigin(href)
}
