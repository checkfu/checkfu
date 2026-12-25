import { getCloudflareAiGatewayCatalogIndex, getOpenRouterCatalogIndex } from "./CatalogIndex.ts"
import type { BuiltinProviderId } from "./Providers.ts"

/** A model whose provider named the day it stops serving it, and the catalog model of the same tier to move to. */
export interface ModelRetirement {
	readonly provider: BuiltinProviderId
	readonly model: string
	readonly replacedBy: string
	/** The last day the provider names for it, as `YYYY-MM-DD`. A day given only as "not sooner than" is not listed. */
	readonly retiresOn: string
}

const retirements = (
	provider: BuiltinProviderId,
	retiresOn: string,
	replacedBy: string,
	models: ReadonlyArray<string>,
): ReadonlyArray<ModelRetirement> =>
	models.map((model) => ({ provider, model, replacedBy, retiresOn }))

export const MODEL_RETIREMENTS: ReadonlyArray<ModelRetirement> = [
	...retirements("anthropic", "2025-07-21", "claude-sonnet-5-5", [
		"claude-2.0",
		"claude-2.1",
		"claude-3-sonnet-20240229",
	]),
	...retirements("anthropic", "2025-10-28", "claude-sonnet-5-5", [
		"claude-3-5-sonnet-20240620",
		"claude-3-5-sonnet-20241022",
	]),
	...retirements("anthropic", "2026-01-05", "claude-opus-5-5", ["claude-3-opus-20240229"]),
	...retirements("anthropic", "2026-02-19", "claude-sonnet-5-5", ["claude-3-7-sonnet-20250219"]),
	...retirements("anthropic", "2026-02-19", "claude-haiku-5-5", ["claude-3-5-haiku-20241022"]),
	...retirements("anthropic", "2026-04-20", "claude-haiku-5-5", ["claude-3-haiku-20240307"]),
	...retirements("anthropic", "2026-06-15", "claude-opus-5-5", ["claude-opus-4-20250514"]),
	...retirements("anthropic", "2026-06-15", "claude-sonnet-5-5", ["claude-sonnet-4-20250514"]),
	...retirements("anthropic", "2026-08-05", "claude-opus-5-5", ["claude-opus-4-1-20250805"]),
	...retirements("anthropic", "2026-11-30", "claude-sonnet-5-5", [
		"claude-sonnet-4-5",
		"claude-sonnet-4-5-20250929",
	]),
	...retirements("anthropic", "2027-01-22", "claude-opus-5-5", [
		"claude-opus-4-5",
		"claude-opus-4-5-20251101",
	]),
	...retirements("openai", "2025-07-14", "gpt-6.2-sol", ["gpt-4.5-preview"]),
	...retirements("openai", "2026-07-23", "gpt-5.6-sol", [
		"gpt-5-chat-latest",
		"gpt-5-codex",
		"gpt-5.1-chat-latest",
		"gpt-5.1-codex",
		"gpt-5.1-codex-max",
	]),
	...retirements("openai", "2026-07-23", "gpt-5.6-terra", ["gpt-5.1-codex-mini"]),
	...retirements("openai", "2026-08-10", "gpt-5.6-sol", [
		"gpt-5.2-chat-latest",
		"gpt-5.3-chat-latest",
	]),
	...retirements("openai", "2026-10-23", "gpt-5.6-terra", [
		"gpt-3.5-turbo",
		"gpt-3.5-turbo-0125",
		"o4-mini",
		"o4-mini-2025-04-16",
	]),
	...retirements("openai", "2026-10-23", "gpt-5.6-sol", [
		"gpt-4",
		"gpt-4-0613",
		"gpt-4-1106-preview",
		"gpt-4-turbo",
		"gpt-4-turbo-2024-04-09",
		"gpt-4o-2024-05-13",
		"o1",
		"o1-2024-12-17",
		"o1-pro",
		"o1-pro-2025-03-19",
		"o3-mini",
		"o3-mini-2025-01-31",
	]),
	...retirements("openai", "2026-10-23", "gpt-5.6-luna", [
		"gpt-4.1-nano",
		"gpt-4.1-nano-2025-04-14",
	]),
	...retirements("openai", "2026-12-11", "gpt-6.2-sol", [
		"gpt-5",
		"gpt-5-2025-08-07",
		"gpt-5-pro",
		"gpt-5-pro-2025-10-06",
		"o3",
		"o3-2025-04-16",
		"o3-pro",
		"o3-pro-2025-06-10",
	]),
	...retirements("openai", "2026-12-11", "gpt-6.1-terra", ["gpt-5-mini", "gpt-5-mini-2025-08-07"]),
	...retirements("openai", "2026-12-11", "gpt-6-luna", ["gpt-5-nano", "gpt-5-nano-2025-08-07"]),
	...retirements("openai", "2027-01-14", "gpt-6-luna", [
		"gpt-4.1",
		"gpt-4.1-2025-04-14",
		"gpt-4.1-mini",
		"gpt-4.1-mini-2025-04-14",
		"gpt-4o",
		"gpt-4o-2024-08-06",
		"gpt-4o-2024-11-20",
		"gpt-4o-mini",
		"gpt-4o-mini-2024-07-18",
	]),
	...retirements("openai", "2027-04-01", "gpt-6.2-sol", [
		"gpt-5.1",
		"gpt-5.1-2025-11-13",
		"gpt-5.3-codex",
	]),
	...retirements("openai", "2027-04-01", "gpt-6-luna", ["gpt-5.4-nano", "gpt-5.4-nano-2026-03-17"]),
]

/**
 * Returns the retirement of the requested model, its replacement written the way the model was requested: with its
 * provider prefix when the request had one. A model served through another provider is that provider's to retire.
 */
export const modelRetirement = (
	requestedModelId: string,
	listed: ReadonlyArray<ModelRetirement> = MODEL_RETIREMENTS,
): ModelRetirement | undefined => {
	const slash = requestedModelId.indexOf("/")
	const provider = slash > 0 ? requestedModelId.slice(0, slash) : null
	const model = slash > 0 ? requestedModelId.slice(slash + 1) : requestedModelId
	const found = listed.find(
		(entry) => entry.model === model && (provider === null || entry.provider === provider),
	)
	return found === undefined || provider === null
		? found
		: { ...found, replacedBy: `${provider}/${found.replacedBy}` }
}

/** Whether the gateway or OpenRouter still lists the model. OpenRouter writes only OpenAI's names as the vendor does. */
const isListedByRouter = (router: string, { provider, model }: ModelRetirement): boolean =>
	router === "openrouter"
		? provider !== "openai" || getOpenRouterCatalogIndex().has(`openai/${model}`)
		: getCloudflareAiGatewayCatalogIndex().has(model)

/**
 * The retirement a new agent is refused with: the model's own, or, for a model that the gateway's or OpenRouter's list
 * does not have, the one its vendor published. Sessions already on such a model go on, because neither names a day.
 */
export const modelRetirementForNewAgents = (
	requestedModelId: string,
	listed: ReadonlyArray<ModelRetirement> = MODEL_RETIREMENTS,
): ModelRetirement | undefined => {
	const [router = "", routed] =
		/^(cloudflare-ai-gateway|openrouter)\/(.+)$/u.exec(requestedModelId)?.slice(1) ?? []
	if (routed === undefined) {
		return modelRetirement(requestedModelId, listed)
	}
	const found = modelRetirement(routed, listed)
	return found === undefined || isListedByRouter(router, found)
		? undefined
		: { ...found, replacedBy: `${router}/${found.replacedBy}` }
}

/** The sentence a refusal and a failed run give for a retired model. */
export const retiredModelMessage = (requestedModelId: string, replacement: string): string =>
	`Model "${requestedModelId}" was retired by its provider. Use "${replacement}" instead.`
