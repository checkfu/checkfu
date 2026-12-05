import { verificationTags } from "../../tools/release/Verification.ts"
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
		(/node_modules\/(?:@effect\/ui|effect|@stylexjs\/stylex)\//u.test(path) &&
			!/node_modules\/effect\/dist\/http-api\//u.test(path)) ||
		/\/(?:src\/(?:api|return-to|effect-ui\/(?:Navigation|Dashboard|CoreDashboard|routes|Logo))|src\/(?:Boundary|CredentialRepresentation|ErrorCodes|Fetch|Limits|PathSegment)|generated\/OperationBindings)\.[tj]s$/u.test(
			path,
		) ||
		/\/compact-dashboard\/(?:controls|control-styles|layout-styles|shell-styles|tokens\.stylex|sx)\.ts$/u.test(
			path,
		)
	)
}

export default defineConfig({
	test: { tags: verificationTags, globalSetup: ["test/helpers/MachineImages.ts"] },
	environments: {
		client: {
			build: {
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
