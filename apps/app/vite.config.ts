import { journeyTags } from "../../tools/release/Journeys.ts"
import { THEME_SCRIPT } from "@checkfu/ui/theme-script"
import { fileURLToPath } from "node:url"
import stylex from "@stylexjs/unplugin"
import type { Plugin } from "vite"
import { configDefaults, defineConfig } from "vitest/config"

const PRODUCTION_BUILDS = "test/bundle-budget.test.ts"

// Without Chrome every browser test is skipped, so the files are left out instead of loaded.
const BROWSER_TESTS =
	process.env["CHROME_PATH"] || process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
		? []
		: ["test/browser-*.test.ts"]

const compiler: unknown = stylex.vite({ devMode: "full", useCSSLayers: true })
if (
	typeof compiler !== "object" ||
	compiler === null ||
	!("name" in compiler) ||
	typeof compiler.name !== "string"
) {
	throw new Error("StyleX did not return a Vite plugin.")
}
const styleCompiler: Plugin = { ...compiler, name: compiler.name }

// StyleX writes a media query declared with defineConsts from the rules it collected for the
// module that declares it. The dev server collects rules as it loads modules, so until the tokens
// module is loaded the CSS holds a query it cannot write. The server loads it before any request.
// Located from this file, not with import.meta.resolve, which the build's config loader cannot run.
const tokensUrl = `/@fs${fileURLToPath(
	new URL(
		"../../packages/ui/src/ui/uicontext/components/compact-dashboard/tokens.stylex.ts",
		import.meta.url,
	),
)}`
const tokensFirst: Plugin = {
	name: "checkfu-stylex-tokens-first",
	apply: "serve",
	enforce: "pre",
	configureServer: (server) => {
		let tokens: Promise<unknown> | undefined
		server.middlewares.use((_request, _response, next) => {
			tokens ??= server.environments.client.transformRequest(tokensUrl)
			tokens.then(
				() => next(),
				(error: unknown) => next(error),
			)
		})
	},
}

// Consolidate the browser libraries and dashboard bootstrap. Credential helpers, authoring
// codecs, address and byte size checks, and document shortcuts load with the features that use them.
const browserRuntime = (id: string) => {
	const path = id.replaceAll("\\", "/")
	return (
		path === "\0vite/preload-helper.js" ||
		/\/src\/(?:checkfu-logo|dashboard-navigation)\.svg\?no-inline$/u.test(path) ||
		(/node_modules\/(?:effect|@stylexjs\/stylex)\//u.test(path) &&
			!/node_modules\/effect\/dist\/(?:http-api\/|http\/|net\/|socket\/|ByteSize\.js$|encoding\/Sse\.js$|ui\/html\/Html(?:Files|Subscription)\.js$)/u.test(
				path,
			)) ||
		/\/src\/(?:api|dashboard-fetch|return-to|session-early|signed-in-key|other-key|catalog-navigation|effect-ui\/(?:Collection|FocusOnMount|RetryButton|Navigation|Dashboard|CoreDashboard|entry|query-result|routes|Logo))\.[tj]s$/u.test(
			path,
		) ||
		/\/(?:src\/(?:Boundary|ErrorBodyLimit|ErrorCodes|Fetch|IdempotencyKey|JsonParse|Limits|PathSegment)|generated\/(?:FetchBindings|OperationBindings))\.[tj]s$/u.test(
			path,
		) ||
		/\/compact-dashboard\/(?:app-frame|controls|control-styles|header-styles|layout-styles|page-header|shell-styles|short-id|tokens\.stylex|sx)\.ts$/u.test(
			path,
		)
	)
}

export default defineConfig({
	test: {
		tags: journeyTags,
		projects: [
			{
				extends: true,
				test: {
					name: "app",
					globalSetup: ["test/helpers/MachineImages.ts"],
					setupFiles: ["../api/test/workerd/FailureOutput.ts"],
					exclude: [...configDefaults.exclude, PRODUCTION_BUILDS, ...BROWSER_TESTS],
				},
			},
			// Two production builds need the cores the other files use, so they start after them.
			{
				extends: true,
				test: {
					name: "production-builds",
					include: [PRODUCTION_BUILDS],
					sequence: { groupOrder: 1 },
				},
			},
		],
	},
	environments: {
		client: {
			build: {
				minify: "terser",
				// No browser that runs this build has the Safari 10 bugs that Vite works around.
				// Repeated calls compress better than the bodies that a higher `inline` writes in their place.
				terserOptions: { compress: { passes: 4, inline: 1 }, safari10: false },
				modulePreload: { polyfill: false },
				rolldownOptions: {
					// Inline shared browser constants before measuring the production chunks.
					optimization: { inlineConst: { mode: "all", pass: 3 } },
					// Effect's schemas read properties while their module loads. With those reads kept, every
					// network and cookie schema stays in the first load. This also drops a statement such as
					// `void element.offsetWidth`, so the bundle test refuses a module that forces layout by one.
					treeshake: { propertyReadSideEffects: false },
					output: {
						// Chunk URLs also appear in the route preload table.
						chunkFileNames: "assets/[hash].js",
						codeSplitting: {
							groups: [
								{
									name: "automation-form",
									test: /[/\\](?:AutomationForm|NewAutomation|effect-ui[/\\]SessionSchedule|effect-ui[/\\]AutomationDraftData|automation-form-draft|automation-form-messages|session-schedule)\.ts$/u,
									includeDependenciesRecursively: false,
								},
								{
									name: "automation-reads",
									test: /[/\\](?:AutomationReads|AutomationRuns|AutomationTriggers|automation-run-filter|automation-run-label|workflow-overview)\.ts$/u,
									includeDependenciesRecursively: false,
								},
								{
									name: "session-page",
									test: /[/\\](?:SessionDetail|Session\.id|SessionTranscript|SessionActions|SessionImages|SessionFold|session-origin|session-timing|tool-calls)\.ts$/u,
									includeDependenciesRecursively: false,
								},
								{
									name: "session-reads",
									test: /[/\\]src[/\\](?:effect-ui[/\\]SessionData|event-tail|session-details-api)\.ts$/u,
									includeDependenciesRecursively: false,
								},
								{
									name: "workspace-form",
									test: /[/\\](?:WorkspaceCredentials|WorkspaceRules|WorkspaceSelections|new-resource|attachment-recovery)\.ts$/u,
									includeDependenciesRecursively: false,
								},
								{
									name: "workspace-rules",
									test: /[/\\](?:workspace-rules|resource-mount-errors|workspace-mount-status|session-resources|session-machine-choices|workspace-machine)\.ts$/u,
									includeDependenciesRecursively: false,
								},
								{
									name: "agent-reads",
									test: /[/\\]effect-ui[/\\](?:AgentReads|mount-schemas)\.ts$/u,
									includeDependenciesRecursively: false,
								},
								{
									name: "workspace-reads",
									test: /[/\\]effect-ui[/\\]WorkspaceData\.ts$/u,
									includeDependenciesRecursively: false,
								},
								{
									name: "effect-runtime",
									test: browserRuntime,
									includeDependenciesRecursively: false,
								},
							],
						},
					},
				},
			},
		},
	},
	plugins: [
		tokensFirst,
		styleCompiler,
		{
			name: "checkfu-theme",
			transformIndexHtml: () => [
				{ tag: "script", children: THEME_SCRIPT, injectTo: "head-prepend" },
			],
		},
	],
})
