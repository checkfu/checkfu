import type { JsonSession } from "@checkfu/sdk/client"

export const sessionTitle = (session: { readonly title: string | null }): string | undefined =>
	session.title === null || session.title.trim() === "" ? undefined : session.title

export const sessionModelId = ({ runtime, overrides, agent }: JsonSession): string =>
	runtime?.model.id ?? overrides?.model?.id ?? agent.model.id

export const hasSessionToolOverrides = (overrides: JsonSession["overrides"]) =>
	overrides?.mcp_servers !== undefined || overrides?.tools !== undefined
