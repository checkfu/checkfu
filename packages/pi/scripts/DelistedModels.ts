/**
 * The models that left a provider's list, as the list last described them. Sessions and agents that name one keep
 * its limits, reasoning and price.
 *
 * `bun run catalog <directory of an older pi-ai>` adds each model the older version lists and the installed one does
 * not. A model that a list takes back leaves this file.
 */

import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { Api, Model } from "@earendil-works/pi-ai"
import * as Schema from "effect/Schema"
import type { TableProvider } from "../src/Providers/ModelTables.ts"

/** The library's list for each provider whose models Checkfu describes from a list, by Checkfu's provider ID. */
const LISTS = {
	openai: "openai",
	anthropic: "anthropic",
	openrouter: "openrouter",
	"cloudflare-ai-gateway": "cloudflare-ai-gateway",
	"cloudflare-workers-ai": "cloudflare-workers-ai",
	baseten: "baseten",
	deepseek: "deepseek",
	"fireworks-ai": "fireworks",
	"google-gemini": "google",
	groq: "groq",
	huggingface: "huggingface",
	meta: "meta",
	minimax: "minimax",
	mistral: "mistral",
	moonshotai: "moonshotai",
	"moonshotai-cn": "moonshotai-cn",
	nvidia: "nvidia",
	together: "together",
	xai: "xai",
	xiaomi: "xiaomi",
} satisfies Readonly<
	Record<
		| TableProvider
		| "openai"
		| "anthropic"
		| "openrouter"
		| "cloudflare-ai-gateway"
		| "cloudflare-workers-ai",
		string
	>
>

type Models = Readonly<Record<string, Model<Api>>>

const LibraryModel = Schema.declare(
	(value: unknown): value is Model<Api> =>
		typeof value === "object" && value !== null && "id" in value && "api" in value,
)
const readModels = (file: string): Readonly<Record<string, Models>> =>
	Schema.decodeSync(
		Schema.fromJsonString(Schema.Record(Schema.String, Schema.Record(Schema.String, LibraryModel))),
	)(readFileSync(file, "utf8"))

const SAVED = resolve(import.meta.dirname, "delisted-models.json")
const INSTALLED = fileURLToPath(new URL("..", import.meta.resolve("@earendil-works/pi-ai")))

const chatModels = (library: string, list: string): Models =>
	Object.fromEntries(
		Object.values(readModels(resolve(library, "dist/providers/data", `${list}.json`))).flatMap(
			(models) =>
				Object.entries(models).flatMap(([key, model]) =>
					key.startsWith("chat:") ? [[model.id, model] as const] : [],
				),
		),
	)

/** The models kept for each provider, by Checkfu's provider ID. Writes them back without those a list has again. */
export const readDelistedModels = (
	olderLibrary: string | undefined,
): ReadonlyMap<string, Models> => {
	const saved = readModels(SAVED)
	const delisted = new Map(
		Object.entries(LISTS).map(([provider, list]) => {
			const listed = chatModels(INSTALLED, list)
			const known = Object.entries({
				...(olderLibrary === undefined ? {} : chatModels(olderLibrary, list)),
				...saved[provider],
			})
			return [
				provider,
				Object.fromEntries(
					known.filter(([id]) => listed[id] === undefined).toSorted(([a], [b]) => (a < b ? -1 : 1)),
				),
			]
		}),
	)
	for (const [provider, models] of delisted) {
		const added = Object.keys(models).filter((id) => saved[provider]?.[id] === undefined)
		if (added.length > 0) {
			process.stdout.write(`Left the list of ${provider}, and kept: ${added.join(", ")}\n`)
		}
	}
	writeFileSync(SAVED, `${JSON.stringify(Object.fromEntries(delisted), null, "\t")}\n`, "utf8")
	return delisted
}
