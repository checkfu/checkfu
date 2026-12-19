import type { BuiltinProviderId } from "./Providers.ts"

/** A model its provider has stopped serving, and the catalog model of the same tier to move to. */
export interface ModelRetirement {
	readonly provider: BuiltinProviderId
	readonly model: string
	readonly replacedBy: string
}

export const MODEL_RETIREMENTS: ReadonlyArray<ModelRetirement> = [
	{ provider: "anthropic", model: "claude-2.0", replacedBy: "claude-sonnet-5-5" },
	{ provider: "anthropic", model: "claude-2.1", replacedBy: "claude-sonnet-5-5" },
	{ provider: "anthropic", model: "claude-3-sonnet-20240229", replacedBy: "claude-sonnet-5-5" },
	{ provider: "anthropic", model: "claude-3-5-sonnet-20240620", replacedBy: "claude-sonnet-5-5" },
	{ provider: "anthropic", model: "claude-3-5-sonnet-20241022", replacedBy: "claude-sonnet-5-5" },
	{ provider: "anthropic", model: "claude-3-opus-20240229", replacedBy: "claude-opus-5-5" },
	{ provider: "openai", model: "gpt-4.5-preview", replacedBy: "gpt-4.1" },
]

/**
 * Returns the model to move to when the requested model is retired, written the way it was requested: with its
 * provider prefix when the request had one. A model served through another provider is that provider's to retire.
 */
export const retiredModelReplacement = (
	requestedModelId: string,
	retirements: ReadonlyArray<ModelRetirement> = MODEL_RETIREMENTS,
): string | undefined => {
	const slash = requestedModelId.indexOf("/")
	const provider = slash > 0 ? requestedModelId.slice(0, slash) : null
	const model = slash > 0 ? requestedModelId.slice(slash + 1) : requestedModelId
	const retired = retirements.find(
		(entry) => entry.model === model && (provider === null || entry.provider === provider),
	)
	if (retired === undefined) {
		return undefined
	}
	return provider === null ? retired.replacedBy : `${provider}/${retired.replacedBy}`
}

/** The sentence a refusal and a failed run give for a retired model. */
export const retiredModelMessage = (requestedModelId: string, replacement: string): string =>
	`Model "${requestedModelId}" was retired by its provider. Use "${replacement}" instead.`
