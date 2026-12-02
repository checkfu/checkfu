import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import { hrefWith } from "./effect-ui/Navigation.ts"
import { returnTo } from "./return-to.ts"

export const automationPath = (id: string) => `/automations/${encodeURIComponent(id)}`

export const automationRunPath = (id: string, run: number) => `${automationPath(id)}/runs/${run}`

export const automationRunSessionPath = (session: string, automation: string, run: number) =>
	hrefWith(`/sessions/${encodeURIComponent(session)}`, { from: automationRunPath(automation, run) })

export const readAutomationRunNumber = (raw: string): number | undefined => {
	const run = Number(raw)
	return /^[1-9][0-9]*$/u.test(raw) && Number.isSafeInteger(run) && run <= MAX_QUERY_INTEGER
		? run
		: undefined
}

const runPath = /^\/automations\/[^/?#]+\/runs\/([1-9][0-9]*)$/u

export const sessionOrigin = (from: string | undefined) => {
	const href = returnTo(from)
	if (href === "/sessions" || href?.startsWith("/sessions?") === true) {
		return { href, label: "Sessions" }
	}
	const match = href === undefined ? undefined : runPath.exec(href)?.[1]
	return href !== undefined && match !== undefined && readAutomationRunNumber(match) !== undefined
		? { href, label: `Run #${match}` }
		: undefined
}
