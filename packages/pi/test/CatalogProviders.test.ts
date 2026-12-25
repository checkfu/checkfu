import { providers } from "@checkfu/integrations/providers"
import { describe, expect, it } from "vitest"
import {
	BEARER_KEY_ROUTE,
	CATALOG_PROVIDERS,
	catalogInferenceRoutes,
	deriveCatalogProviders,
	deriveStoredProvider,
} from "../src/Providers/CatalogProviders.ts"
import { staticPiProviderRuntime } from "../src/Pi/Providers.ts"
import * as Effect from "effect/Effect"
import { resolveModelSpecifier } from "../src/Providers/Catalog.ts"
import { parseCustomProvidersManifest } from "../src/Providers/CustomProviders.ts"
import { createProviderModels } from "../src/Providers/ProviderRegistry.ts"
import {
	BUILTIN_PROVIDERS,
	allProviders,
	assertValidProviderSpec,
	checkProviderCredentials,
	findProvider,
	providerRequiredSecretEnvs,
} from "../src/Providers/Providers.ts"
import type { ProviderSpec } from "../src/Providers/Types.ts"

const derivedIds = [...CATALOG_PROVIDERS.keys()]
const urlsOf = (id: string) => catalogInferenceRoutes(id).map(({ url }) => url)

const specOf = (id: string): ProviderSpec => {
	const spec = findProvider(id)
	if (spec === undefined) {
		throw new Error(`No provider specification for "${id}".`)
	}
	return spec
}

const rateLimited = () =>
	Promise.resolve(Response.json({ error: { message: "Fixture rate limit" } }, { status: 429 }))

describe("catalog providers", () => {
	it("derives every catalog provider with fixed single-header routes and leaves out the rest", () => {
		expect(derivedIds).toEqual([
			"anthropic",
			"deepseek",
			"google-gemini",
			"groq",
			"mistral",
			"openai",
			"openrouter",
			"together",
			"vercel-ai-gateway",
			"xai",
		])
		// Both need account settings in the address.
		expect(Object.keys(providers).filter((id) => !CATALOG_PROVIDERS.has(id))).toEqual([
			"cloudflare-ai-gateway",
			"cloudflare-workers-ai",
		])
	})

	it.each(derivedIds)("%s resolves a valid specification and at least one address", (id) => {
		const spec = specOf(id)
		assertValidProviderSpec(spec)
		expect(spec.name).toBe(providers[id as keyof typeof providers].name)
		expect(spec.source).not.toBe("custom")
		expect(urlsOf(id).length).toBeGreaterThan(0)
		expect(allProviders().filter((provider) => provider.id === id)).toEqual([spec])
	})

	it("keeps every address the hand-written list allowed", () => {
		const before = {
			openai: ["https://api.openai.com/v1/responses"],
			deepseek: ["https://api.deepseek.com/anthropic/v1/messages"],
			anthropic: [
				"https://api.anthropic.com/v1/messages",
				"https://api.anthropic.com/v1/messages?beta=true",
			],
			openrouter: [
				"https://openrouter.ai/api/v1/responses",
				"https://openrouter.ai/api/v1/messages",
				"https://openrouter.ai/api/v1/messages?beta=true",
				"https://openrouter.ai/api/v1/chat/completions",
			],
		}
		for (const [id, urls] of Object.entries(before)) {
			expect(urlsOf(id)).toEqual(expect.arrayContaining(urls))
		}
		expect(catalogInferenceRoutes("anthropic")[0]).toMatchObject({
			header: "x-api-key",
			value: "{key}",
		})
		expect(catalogInferenceRoutes("openrouter").map(({ value }) => value)).toEqual(
			urlsOf("openrouter").map(() => "Bearer {key}"),
		)
	})

	it.each(derivedIds)(
		"%s: every request Pi sends with a saved key goes to an allowed address",
		async (id) => {
			const spec = specOf(id)
			const sent: Array<string> = []
			const transport: typeof fetch = (input, init) => {
				sent.push(new Request(input, init).url)
				return rateLimited()
			}
			const config = {
				env: {},
				managedProviderFetch: (provider: string) => (provider === id ? transport : undefined),
			}
			const models = createProviderModels(config)
			const covered: Array<string> = []
			for (const format of spec.formats) {
				const model =
					models.getModels(id).find((candidate) => candidate.api === format) ??
					[models.getModel(id, "probe-model")].find((candidate) => candidate?.api === format)
				if (model === undefined) {
					continue
				}
				covered.push(format)
				sent.length = 0
				const reply = await models.completeSimple(model, {
					messages: [{ role: "user", content: "Hello", timestamp: 0 }],
				})
				expect(reply.stopReason).toBe("error")
				expect(sent).toHaveLength(1)
				const route = catalogInferenceRoutes(id).find(({ url }) => url === sent[0])
				expect(route, `${id} ${format} requested ${sent[0]}`).toBeDefined()
				expect(route?.header.toLowerCase()).toBe(
					spec.auth.kind === "api_key_header" ? spec.auth.header.toLowerCase() : "authorization",
				)
			}
			expect(covered).toContain(spec.defaultFormat)
		},
	)

	it("runs a catalog provider with a saved key and binds no deployment key for it", () => {
		expect(resolveModelSpecifier("groq/llama-probe")).toEqual({
			provider: "groq",
			modelId: "llama-probe",
			cataloged: false,
		})
		expect(resolveModelSpecifier("llama-probe")).toBeNull()
		const groq = specOf("groq")
		expect(groq).toMatchObject({
			source: "catalog",
			defaultFormat: "openai-completions",
			formats: ["openai-completions"],
			baseUrl: providers.groq.routes["openai-completions"].base_url,
			auth: { kind: "bearer", env: providers.groq.environment },
			allowUnlistedModels: true,
			resolveBareModelIds: false,
		})
		expect(groq.defaultModel).toBeUndefined()
		const check = checkProviderCredentials(groq, { env: {} })
		expect(check).toMatchObject({ ok: false })
		expect(check.ok ? "" : check.message).toContain("saved provider credential")
		expect(providerRequiredSecretEnvs()).toEqual(providerRequiredSecretEnvs(BUILTIN_PROVIDERS))
		expect(providerRequiredSecretEnvs()).not.toContain(providers.groq.environment)
	})

	it("says where a built-in provider's missing key goes, and that a saved credential works where one can", () => {
		expect(checkProviderCredentials(specOf("anthropic"), { env: {} })).toEqual({
			ok: false,
			missing: ["ANTHROPIC_API_KEY"],
			message:
				'Missing ANTHROPIC_API_KEY for provider "anthropic". Set it in the deployment\'s environment and deploy again, or save a provider credential for "anthropic".',
		})
		const workersAi = checkProviderCredentials(specOf("cloudflare-workers-ai"), { env: {} })
		const message = workersAi.ok ? "" : workersAi.message
		expect(message).toContain("Set them in the deployment's environment and deploy again.")
		expect(message).not.toContain("saved")
		expect(CATALOG_PROVIDERS.has("cloudflare-workers-ai")).toBe(false)
	})

	it("serves one base URL per provider and prefers chat completions", () => {
		expect(specOf("mistral")).toMatchObject({
			defaultFormat: "openai-completions",
			formats: ["openai-completions"],
			baseUrl: providers.mistral.routes["openai-completions"].base_url,
		})
		expect(specOf("xai")).toMatchObject({
			defaultFormat: "openai-responses",
			formats: ["openai-responses"],
		})
		expect(urlsOf("mistral")).toEqual([
			`${providers.mistral.routes["openai-completions"].base_url}/chat/completions`,
			`${providers.mistral.routes["openai-responses"].base_url}/responses`,
		])
	})

	it("lets a custom provider replace a catalog provider but not a built-in one", () => {
		const manifest = (id: string) =>
			JSON.stringify({
				[id]: {
					name: "Lab",
					format: "openai-responses",
					base_url: "https://lab.example/v1",
					api_key_env: "CHECKFU_PROVIDER_SECRET_LAB_API_KEY",
					default_model: "lab-1",
				},
			})
		const custom = parseCustomProvidersManifest(manifest("xai"))
		expect(findProvider("xai", custom)).toBe(custom[0])
		expect(allProviders(custom).filter(({ id }) => id === "xai")).toEqual(custom)
		expect(allProviders(custom).map(({ id }) => id)).toContain("groq")
		expect(resolveModelSpecifier("xai/lab-1", { customProviders: custom })?.provider).toBe("xai")
		const models = createProviderModels({
			env: { CHECKFU_PROVIDER_SECRET_LAB_API_KEY: "lab-key" },
			customProviders: custom,
		})
		expect(models.getModel("xai", "lab-1")?.baseUrl).toBe("https://lab.example/v1")
		for (const builtin of BUILTIN_PROVIDERS) {
			expect(() => parseCustomProvidersManifest(manifest(builtin.id))).toThrow(/built-in provider/u)
		}
	})

	it("derives only providers whose every runnable route is fixed and sends one key header", () => {
		const bearer = { header: "Authorization", value: "Bearer {key}" }
		const entry = (routes: Parameters<typeof deriveCatalogProviders>[0][string]["routes"]) => ({
			name: "Probe",
			routes,
			environment: "PROBE_API_KEY",
			key_prefix: null,
		})
		const derived = deriveCatalogProviders({
			messages: entry({
				"anthropic-messages": {
					base_url: "https://messages.example/",
					send: { header: "x-api-key", value: "{key}" },
				},
				"gemini-generate-content": {
					base_url: "https://messages.example/{region}",
					send: { basic: { username: "{key}", password: "" } },
				},
			}),
			templated: entry({
				"openai-completions": { base_url: "https://{account}.example/v1", send: bearer },
			}),
			"one-templated-route": entry({
				"openai-completions": { base_url: "https://fixed.example/v1", send: bearer },
				"openai-responses": { base_url: "https://fixed.example/{account}/v1", send: bearer },
			}),
			basic: entry({
				"openai-completions": {
					base_url: "https://basic.example/v1",
					send: { basic: { username: "{key}", password: "" } },
				},
			}),
			"two-headers": entry({
				"openai-completions": {
					base_url: "https://two.example/v1",
					send: { ...bearer, headers: { "x-project": "{project}" } },
				},
			}),
			"other-field": entry({
				"openai-completions": {
					base_url: "https://token.example/v1",
					send: { header: "Authorization", value: "Bearer {token}" },
				},
			}),
			"unsupported-format": entry({
				"gemini-generate-content": {
					base_url: "https://gemini.example/v1",
					send: { header: "x-goog-api-key", value: "{key}" },
				},
			}),
		})
		expect([...derived.keys()]).toEqual(["messages"])
		expect(derived.get("messages")).toMatchObject({
			spec: {
				defaultFormat: "anthropic-messages",
				formats: ["anthropic-messages"],
				auth: { kind: "api_key_header", header: "x-api-key", env: "PROBE_API_KEY" },
			},
			routes: [
				{ url: "https://messages.example/v1/messages" },
				{ url: "https://messages.example/v1/messages?beta=true" },
			],
		})
	})

	it("derives a stored provider through the catalog derivation and runs it unpriced", async () => {
		const base_url = "https://llm.acme.example/v1"
		const derived = deriveStoredProvider("acme", {
			base_url,
			format: "anthropic-messages",
			header: "x-api-key",
			value: "{key}",
		})
		expect(derived).toMatchObject({
			spec: {
				id: "acme",
				source: "catalog",
				baseUrl: base_url,
				formats: ["anthropic-messages"],
				allowUnlistedModels: true,
				resolveBareModelIds: false,
			},
			routes: [
				{ url: `${base_url}/v1/messages`, header: "x-api-key", value: "{key}" },
				{ url: `${base_url}/v1/messages?beta=true` },
			],
		})
		for (const refused of [
			{ base_url: "https://{region}.acme.example/v1", ...BEARER_KEY_ROUTE },
			{ base_url, header: "Authorization", value: "Token {key}" },
			{ base_url, header: "x-api-key", value: "Bearer {key}" },
		]) {
			expect(
				deriveStoredProvider("acme", { format: "openai-completions", ...refused }),
			).toBeUndefined()
		}

		const spec = deriveStoredProvider("acme", {
			base_url,
			format: "openai-completions",
			...BEARER_KEY_ROUTE,
		})?.spec
		if (spec === undefined) {
			throw new Error("The stored provider did not derive.")
		}
		const session = await Effect.runPromise(
			staticPiProviderRuntime({ env: {} }).forSession({ sessionId: "session" }),
		)
		const operation = { currentOperationId: () => null }
		expect(session.createModels(operation).getModel("acme", "any-model")).toBeUndefined()
		const shadow = { ...spec, id: "groq", baseUrl: "https://llm.acme.example/v1" }
		const models = session.createModels({ ...operation, storedProviders: [spec, shadow] })
		const model = models.getModel("acme", "any-model")
		expect(model).toMatchObject({ provider: "acme", api: "openai-completions", baseUrl: base_url })
		expect(models.getModel("groq", "any-model")?.baseUrl).not.toBe(base_url)
		if (model === undefined) {
			throw new Error("A stored provider must accept any model ID.")
		}
		expect(session.pricingFor(model)).toEqual({ type: "unknown", reason: "unlisted_model" })
	})
})
