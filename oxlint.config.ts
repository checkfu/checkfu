import cloudflare from "@cloudflare/oxlint-config"
import { strict as effectStrict } from "@effect/tsgo/oxlint-presets"
import { defineConfig } from "oxlint"
import type { OxlintConfig } from "oxlint"

const OWNED = [
	{
		owner: "packages/pi/src/Pi/PiDocRegistry.ts",
		message:
			"Declare Pi documents and document families in packages/pi/src/Pi/PiDocRegistry.ts so Persisted.lock.json covers them.",
		imports: [
			{ name: "@earendil-works/pi-durable", importNames: ["defineDoc", "defineDocFamily"] },
		],
		properties: ["defineDoc", "defineDocFamily"],
	},
	{
		owner: "apps/api/src/PlacedDurableObjects.ts",
		message:
			"Host models on PlacedDurableObjects and objects on PlacedObjectHost from apps/api/src/PlacedDurableObjects.ts so CHECKFU_JURISDICTION and CHECKFU_LOCATION_HINT apply to their Durable Objects.",
		imports: [{ name: "@alchemy.run/domain/Cloudflare", importNames: ["layerDurableObjects"] }],
		properties: ["layerDurableObjects", { object: "Cloudflare", property: "layerObjectHost" }],
	},
	{
		owner: "apps/api/src/Placement.ts",
		message:
			"Address a Durable Object with placedStub from apps/api/src/Placement.ts so CHECKFU_JURISDICTION and CHECKFU_LOCATION_HINT apply to it.",
		imports: [],
		properties: ["getByName", "idFromName", "idFromString", "newUniqueId"],
	},
	{
		owner: "packages/domain/src/Session/RunTurnActivities.ts",
		message:
			"Declare RunTurn workflow activities through runTurnActivity in packages/domain/src/Session/RunTurnActivities.ts so they are covered by Persisted.lock.json.",
		imports: [{ name: "effect/workflow", importNames: ["Activity"] }],
		properties: [],
	},
]

const automationActivities = "packages/domain/src/Automation/AutomationRunActivities.ts"

const DOMAIN = "packages/domain/src/"
const HARNESS_INTERNAL_IMPORT = {
	group: ["@checkfu/pi/internal/**"],
	message: "Use the Pi runtime package's public host interfaces.",
}
const APPS = ["@checkfu/api", "@checkfu/app", "@checkfu/cli", "@checkfu/mcp"]
const LAYER_MESSAGE = "Packages do not import apps. Move the shared code into a package."
// Models that code outside the domain package imports through their entry file only.
const SEALED_MODELS = [
	"Agent",
	"ApiKeys",
	"Artifact",
	"Audit",
	"Automation",
	"AutomationRuns",
	"Budgets",
	"Bytes",
	"Environment",
	"Erasure",
	"File",
	"Listing",
	"Mcp",
	"Memory",
	"Outputs",
	"Session",
	"SiteAccess",
	"Usage",
	"Vault",
	"Webhook",
	"Workspace",
	"Workspaces",
]
const SEALED_IMPORTS = SEALED_MODELS.map((model) => ({
	group: [`@checkfu/domain/${model}/**`],
	message: `Import from @checkfu/domain/${model}.`,
}))
const TEST_MESSAGE = "Source does not import test code. Move what is shared into src."
const PACKAGE_IMPORTS_APP = [
	{ group: [...APPS, ...APPS.map((name) => `${name}/**`)], message: LAYER_MESSAGE },
	{ regex: String.raw`^(?:\.{1,2}/)+(?:.*/)?apps/`, message: LAYER_MESSAGE },
]
const SOURCE_IMPORTS_TEST = [
	{ regex: String.raw`^(?:\.{1,2}/)+(?:.*/)?test/`, message: TEST_MESSAGE },
]
const SDK_CONTRACTS = ["ArtifactAccess", "Limits", "Schemas", "WebhookUrl"]
const SDK_CONTRACT_MESSAGE =
	"The domain imports only the SDK contract modules: ArtifactAccess, Limits, Schemas, and WebhookUrl."

const confined = ({
	exempt,
	domain = false,
	host = domain,
	pkg = false,
	src = false,
}: {
	readonly exempt?: string
	readonly domain?: boolean
	readonly host?: boolean
	readonly pkg?: boolean
	readonly src?: boolean
} = {}): NonNullable<OxlintConfig["rules"]> => {
	const enforced = OWNED.filter(
		({ owner }) =>
			owner !== exempt &&
			!(
				owner === "packages/domain/src/Session/RunTurnActivities.ts" &&
				exempt === automationActivities
			),
	)
	return {
		"no-restricted-imports": [
			"error",
			{
				paths: [
					...enforced.flatMap(({ message, imports }) =>
						imports.map((path) => ({ ...path, allowTypeImports: true, message })),
					),
					...(domain ? [{ name: "@checkfu/sdk", message: SDK_CONTRACT_MESSAGE }] : []),
				],
				patterns: [
					...(pkg ? PACKAGE_IMPORTS_APP : []),
					...(src ? SOURCE_IMPORTS_TEST : []),
					...(host ? [HARNESS_INTERNAL_IMPORT] : []),
					...(domain ? [] : SEALED_IMPORTS),
					...(domain
						? [
								{
									group: [
										"@checkfu/sdk/*",
										...SDK_CONTRACTS.map((name) => `!@checkfu/sdk/${name}`),
									],
									message: SDK_CONTRACT_MESSAGE,
								},
								{
									regex: String.raw`^(?:\.{1,2}/)+(?:packages/)?sdk(?:/|$)`,
									message: "Use SDK package contract imports at the domain boundary.",
								},
							]
						: []),
				],
			},
		],
		"no-restricted-properties": [
			"error",
			...enforced.flatMap(({ message, properties }) =>
				properties.map((property) =>
					typeof property === "string" ? { property, message } : { ...property, message },
				),
			),
		],
	}
}

export default defineConfig({
	...cloudflare,
	extends: [effectStrict],
	ignorePatterns: [
		...(cloudflare.ignorePatterns ?? []),
		".turbo",
		"**/routeTree.gen.ts",
		// Generated downstream; kept byte for byte.
		"packages/downstream-surface/src/surface.ts",
	],
	rules: {
		...cloudflare.rules,
		"effecttsgo/any-unknown-in-error-context": "error",
		"effecttsgo/crypto-random-uuid-in-effect": "error",
		"effecttsgo/effect-try-without-catch": "error",
		"effecttsgo/experimental-api-usage": "off",
		"effecttsgo/global-console-in-effect": "error",
		"effecttsgo/global-date-in-effect": "error",
		"effecttsgo/global-fetch-in-effect": "error",
		"effecttsgo/global-random-in-effect": "error",
		"effecttsgo/global-timers-in-effect": "error",
		"effecttsgo/map-map-error-to-map-both": "error",
		"effecttsgo/nested-effect-gen-yield": "error",
		"effecttsgo/prefer-schema-type-property": "error",
		"effecttsgo/process-env-in-effect": "error",
		"effecttsgo/promise-all-in-effect": "error",
		"effecttsgo/promise-race-in-effect": "error",
		"effecttsgo/provide-merge-all-to-array": "error",
		"effecttsgo/schema-union-of-literals": "error",
		"effecttsgo/service-not-as-class": "error",
		"effecttsgo/unsafe-effect-type-assertion": "error",
		"effecttsgo/unstable-api-usage": "off",
		"@typescript-eslint/ban-ts-comment": [
			"error",
			{
				"ts-expect-error": true,
				"ts-ignore": true,
				"ts-nocheck": true,
				"ts-check": false,
			},
		],
		"no-warning-comments": [
			"error",
			{ terms: ["oxlint-disable", "eslint-disable"], location: "anywhere" },
		],
		"import/no-cycle": "error",
		"import/no-duplicates": "error",
		"no-proto": "error",
		...confined(),
		"no-sequences": "error",
		"promise/no-new-statics": "error",
		"promise/valid-params": "error",
		"vitest/no-focused-tests": "error",
		"vitest/no-disabled-tests": "error",
		"vitest/no-standalone-expect": [
			"error",
			{
				additionalTestBlockFunctions: [
					"it.effect",
					"it.effect.each",
					"it.effect.fails",
					"it.effect.only",
					"it.effect.prop",
					"it.effect.runIf",
					"it.effect.skip",
					"it.effect.skipIf",
					"it.live",
					"it.live.each",
					"it.live.fails",
					"it.live.only",
					"it.live.prop",
					"it.live.runIf",
					"it.live.skip",
					"it.live.skipIf",
					"it.prop",
					"effect",
					"effect.each",
					"effect.fails",
					"effect.only",
					"effect.prop",
					"effect.runIf",
					"effect.skip",
					"effect.skipIf",
					"live",
					"live.each",
					"live.fails",
					"live.only",
					"live.prop",
					"live.runIf",
					"live.skip",
					"live.skipIf",
					"prop",
				],
			},
		],

		"import-x/no-namespace": "off",
		"quality/no-conditional-empty-object-spread": "off",
	},
	overrides: [
		...(cloudflare.overrides ?? []),
		{
			files: ["**/*.{test,spec}.{ts,tsx,mts,cts}"],
			rules: {
				"unicorn/consistent-function-scoping": "off",
			},
		},
		{
			files: ["**/test/**/*.{ts,tsx}"],
			rules: {
				"quality/no-chained-type-assertions": "off",
				"typescript/no-unsafe-type-assertion": "off",
			},
		},
		{
			files: ["**/*.{aggregate,decision,model}.ts"],
			rules: {
				"unicorn/prefer-native-coercion-functions": "off",
			},
		},
		{
			files: [
				"apps/api/test/Api.refusals.anthropic.test.ts",
				"apps/api/test/Api.refusals.openai.test.ts",
			],
			rules: {
				"no-console": "off",
			},
		},
		{
			// The persisted-shape lock erases each model's schemas to one fingerprintable type.
			files: ["apps/api/persisted/*.ts"],
			rules: {
				"quality/no-chained-type-assertions": "off",
				"typescript/no-unsafe-type-assertion": "off",
			},
		},
		{
			files: ["packages/pi/src/Log.ts"],
			rules: {
				"no-console": "off",
			},
		},
		{
			files: ["packages/pi/src/Pi/PiBrands.ts"],
			rules: {
				"quality/no-chained-type-assertions": "off",
				"typescript/no-unsafe-type-assertion": "off",
			},
		},
		{
			files: ["packages/pi/src/Protocol/Cloudflare.ts"],
			rules: {
				"typescript/no-empty-object-type": "off",
			},
		},
		{
			files: ["apps/cli/src/GeneratedRuntime.ts"],
			rules: {
				"quality/no-chained-type-assertions": "off",
				"typescript/no-unsafe-type-assertion": "off",
			},
		},
		{
			files: [
				"apps/api/src/WorkerHost.ts",
				"apps/app/src/json-boundary.ts",
				"apps/mcp/src/JsonSchemaCodec.ts",
				"packages/sdk/src/Boundary.ts",
				"packages/sdk/src/JsonParse.ts",
			],
			rules: {
				"typescript/no-unsafe-type-assertion": "off",
			},
		},
		{
			files: ["apps/api/test/Persisted.lock.test.ts"],
			rules: {
				"effecttsgo/schema-number": "off",
			},
		},
		{
			files: ["apps/api/src/Http/Listing.ts", "apps/api/src/Placement.ts"],
			rules: {
				"effecttsgo/any-unknown-in-error-context": "off",
			},
		},
		{
			files: ["apps/api/src/MemoryObjectStorage.ts"],
			rules: {
				"typescript/no-unsafe-type-assertion": "off",
				"typescript/no-unnecessary-type-assertion": "off",
				"quality/no-unsafe-dictionary-type": "off",
			},
		},
		{
			files: ["packages/sdk/src/Api.ts", "packages/domain/src/**/*.external.ts"],
			rules: {
				"effecttsgo/leaking-requirements": "off",
			},
		},
		{
			files: ["apps/mcp/src/generated/Tools.ts"],
			rules: {
				"unicorn/numeric-separators-style": "off",
				"unicorn/prefer-string-raw": "off",
			},
		},
		{
			files: ["packages/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
			rules: confined({ pkg: true }),
		},
		{
			files: ["packages/*/src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
			rules: confined({ pkg: true, src: true }),
		},
		{
			files: [`${DOMAIN}**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}`],
			rules: confined({ domain: true, pkg: true, src: true }),
		},
		{
			files: ["apps/*/src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
			rules: confined({ host: true, src: true }),
		},
		{
			files: ["alchemy.run.ts", "apps/api/persisted/**/*.ts"],
			rules: confined({ src: true }),
		},
		...OWNED.flatMap(({ owner }) =>
			owner.startsWith("@")
				? []
				: [
						{
							files: [owner],
							rules: confined({
								exempt: owner,
								domain: owner.startsWith(DOMAIN),
								host: true,
								pkg: owner.startsWith("packages/"),
								src: true,
							}),
						},
					],
		),
		{
			files: [automationActivities],
			rules: confined({ exempt: automationActivities, domain: true, pkg: true, src: true }),
		},
		{
			files: ["**/*.story.{test,spec}.ts"],
			rules: {
				"promise/valid-params": "off",
			},
		},
	],
})
