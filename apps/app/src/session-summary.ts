import type { JsonSession } from "@checkfu/sdk/client"
import { shortId } from "@checkfu/ui/format"

export const sessionTitle = (session: { readonly title: string | null }): string | undefined =>
	session.title === null || session.title.trim() === "" ? undefined : session.title

/** What names a session wherever it is listed or linked: its title, or its short id. */
export const sessionLabel = (session: { readonly id: string; readonly title: string | null }) =>
	sessionTitle(session) ?? shortId(session.id)

export const sessionModelId = ({ runtime, overrides, agent }: JsonSession): string =>
	runtime?.model.id ?? overrides?.model?.id ?? agent.model.id

export const hasSessionToolOverrides = (overrides: JsonSession["overrides"]) =>
	overrides?.mcp_servers !== undefined || overrides?.tools !== undefined
