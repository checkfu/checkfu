import type { Api, Model } from "@earendil-works/pi-ai"
import { ownProperty } from "./Types.ts"
import type { ProviderSpec } from "./Types.ts"

type ModelTable = Readonly<Record<string, Model<Api>>>

// The declarations of a published package cannot name the inferred type of each table.
const tablesOf = <Provider extends string>(
	tables: Readonly<Record<Provider, () => Promise<ModelTable>>>,
) => tables

// Keyed by the provider's ID in the integrations catalog. A table is listed only when its
// models are served from the host the catalog names for that ID.
const TABLES = tablesOf({
	baseten: async () =>
		(await import("@earendil-works/pi-ai/providers/baseten.models")).BASETEN_MODELS,
	deepseek: async () =>
		(await import("@earendil-works/pi-ai/providers/deepseek.models")).DEEPSEEK_MODELS,
	"fireworks-ai": async () =>
		(await import("@earendil-works/pi-ai/providers/fireworks.models")).FIREWORKS_MODELS,
	"google-gemini": async () =>
		(await import("@earendil-works/pi-ai/providers/google.models")).GOOGLE_MODELS,
	groq: async () => (await import("@earendil-works/pi-ai/providers/groq.models")).GROQ_MODELS,
	huggingface: async () =>
		(await import("@earendil-works/pi-ai/providers/huggingface.models")).HUGGINGFACE_MODELS,
	meta: async () => (await import("@earendil-works/pi-ai/providers/meta.models")).META_MODELS,
	minimax: async () =>
		(await import("@earendil-works/pi-ai/providers/minimax.models")).MINIMAX_MODELS,
	mistral: async () =>
		(await import("@earendil-works/pi-ai/providers/mistral.models")).MISTRAL_MODELS,
	moonshotai: async () =>
		(await import("@earendil-works/pi-ai/providers/moonshotai.models")).MOONSHOTAI_MODELS,
	"moonshotai-cn": async () =>
		(await import("@earendil-works/pi-ai/providers/moonshotai-cn.models")).MOONSHOTAI_CN_MODELS,
	nvidia: async () => (await import("@earendil-works/pi-ai/providers/nvidia.models")).NVIDIA_MODELS,
	together: async () =>
		(await import("@earendil-works/pi-ai/providers/together.models")).TOGETHER_MODELS,
	xai: async () => (await import("@earendil-works/pi-ai/providers/xai.models")).XAI_MODELS,
	xiaomi: async () => (await import("@earendil-works/pi-ai/providers/xiaomi.models")).XIAOMI_MODELS,
})

export type TableProvider = keyof typeof TABLES

const loaded = new Map<string, ModelTable>()
const offered = new Map<string, ReadonlyArray<string>>()

/**
 * Loads the model tables of the named providers, each once per isolate. A model resolves
 * with its listed price and limits only after its provider's table has loaded.
 */
export const loadModelTables = async (providers: Iterable<string>): Promise<void> => {
	await Promise.all(
		[...new Set(providers)].map(async (provider) => {
			const load = ownProperty(TABLES, provider)
			if (load !== undefined && !loaded.has(provider)) {
				const listed: ModelTable = await load()
				const { DELISTED_TABLES } = await import("./DelistedModels.generated.ts")
				const baseUrl = Object.values(listed)[0]?.baseUrl ?? ""
				const delisted = Object.entries(
					ownProperty<Readonly<Record<string, Omit<Model<Api>, "baseUrl">>>>(
						DELISTED_TABLES,
						provider,
					) ?? {},
				).map(([id, model]) => [id, { ...model, baseUrl }] as const)
				loaded.set(provider, { ...Object.fromEntries(delisted), ...listed })
				offered.set(provider, Object.keys(listed))
			}
		}),
	)
}

const hostOf = (url: string | undefined): string | undefined =>
	url === undefined || !URL.canParse(url) ? undefined : new URL(url).host

/**
 * The listed model of a catalog provider. A provider saved under a listed ID with another
 * host is someone else's service, so its models are not the listed ones.
 */
export const findListedModel = (spec: ProviderSpec, modelId: string): Model<Api> | undefined => {
	if (spec.source !== "catalog") {
		return undefined
	}
	const model = ownProperty(loaded.get(spec.id), modelId)
	const host = hostOf(spec.baseUrl)
	return model !== undefined && host !== undefined && host === hostOf(model.baseUrl)
		? model
		: undefined
}

// Google serves these only through its Interactions API, so no turn can run on them.
const isInteractionsOnly = (provider: string, id: string) =>
	provider === "google-gemini" && id.startsWith("deep-research-")

/** The model IDs a catalog provider offers for turns now, once its table has loaded. A model that left the table still resolves. */
export const offeredModelIds = (spec: ProviderSpec): ReadonlyArray<string> =>
	(offered.get(spec.id) ?? []).filter(
		(id) => findListedModel(spec, id) !== undefined && !isInteractionsOnly(spec.id, id),
	)
