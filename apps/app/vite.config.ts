import { verificationTags } from "../../tools/release/Verification.ts"
import { THEME_SCRIPT } from "@checkfu/ui/theme-script"
import stylex from "@stylexjs/unplugin"
import { tanstackRouter } from "@tanstack/router-plugin/vite"
import react from "@vitejs/plugin-react"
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
		/\/(?:src\/(?:api|effect-ui\/(?:Navigation|Dashboard|routes))|src\/(?:CredentialRepresentation|Fetch)|generated\/OperationBindings)\.[tj]s$/u.test(
			path,
		) ||
		/\/compact-dashboard\/(?:controls|control-styles|layout-styles|tokens\.stylex|sx)\.ts$/u.test(
			path,
		)
	)
}

export default defineConfig(({ mode }) => ({
	test: { tags: verificationTags },
	environments: {
		client: {
			build: {
				rolldownOptions: {
					output: {
						// Chunk URLs also appear in the route preload table.
						chunkFileNames: "assets/[hash].js",
						codeSplitting: {
							groups: [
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
		...(mode === "test"
			? [tanstackRouter({ target: "react", autoCodeSplitting: false }), react()]
			: []),
		styleCompiler,
		{
			name: "checkfu-theme",
			transformIndexHtml: () => [
				{ tag: "script", children: THEME_SCRIPT, injectTo: "head-prepend" },
			],
		},
	],
}))
