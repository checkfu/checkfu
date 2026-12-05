import { journeyTags } from "../../tools/release/Journeys.ts"
import { THEME_SCRIPT } from "@checkfu/ui/theme-script"
import stylex from "@stylexjs/unplugin"
import type { Plugin } from "vite"
import { defineConfig } from "vitest/config"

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

// Consolidate the browser libraries and dashboard bootstrap. Feature modules
// and the authoring codecs retain their own lazy entry points.
const browserRuntime = (id: string) => {
	const path = id.replaceAll("\\", "/")
	return (
		(/node_modules\/(?:effect|@stylexjs\/stylex)\//u.test(path) &&
			!/node_modules\/effect\/dist\/http-api\//u.test(path)) ||
		/\/src\/(?:agent-create-draft|api|return-to|effect-ui\/(?:Collection|Navigation|Dashboard|CoreDashboard|query-result|routes|Logo))\.[tj]s$/u.test(
			path,
		) ||
		/\/(?:src\/(?:Boundary|CredentialRepresentation|CredentialTargetUrl|ErrorCodes|Fetch|IdempotencyKey|Limits|PathSegment)|generated\/(?:FetchBindings|OperationBindings))\.[tj]s$/u.test(
			path,
		) ||
		/\/compact-dashboard\/(?:controls|control-styles|header-styles|layout-styles|page-header|shell-styles|tokens\.stylex|sx)\.ts$/u.test(
			path,
		)
	)
}

export default defineConfig({
	test: { tags: journeyTags, globalSetup: ["test/helpers/MachineImages.ts"] },
	environments: {
		client: {
			build: {
				minify: "terser",
				terserOptions: { compress: { passes: 2 } },
				modulePreload: { polyfill: false },
				rolldownOptions: {
					// Inline shared browser constants before measuring the production chunks.
					optimization: { inlineConst: { mode: "all", pass: 3 } },
					output: {
						// Chunk URLs also appear in the route preload table.
						chunkFileNames: "assets/[hash].js",
						codeSplitting: {
							groups: [
								{
									// The creation and edit routes share the form and the Session seed helpers.
									name: "automation-form",
									test: /[/\\](?:AutomationForm|NewAutomation|SessionSchedule|automation-form-draft|automation-form-messages|session-schedule)\.ts$/u,
									includeDependenciesRecursively: false,
								},
								{
									// The Automation and Run views share these read and presentation helpers.
									name: "automation-reads",
									test: /[/\\](?:AutomationReads|automation-run-filter|automation-run-label|workflow-overview)\.ts$/u,
									includeDependenciesRecursively: false,
								},
								{
									// Both Session and Automation views fetch the available Agents and workspace resources.
									name: "workspace-reads",
									test: /[/\\]effect-ui[/\\](?:AgentReads|WorkspaceData)\.ts$/u,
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
		styleCompiler,
		{
			name: "checkfu-theme",
			transformIndexHtml: () => [
				{ tag: "script", children: THEME_SCRIPT, injectTo: "head-prepend" },
			],
		},
	],
})
