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

export default defineConfig(({ mode }) => ({
	test: { tags: verificationTags },
	plugins: [
		tanstackRouter({ target: "react", autoCodeSplitting: mode !== "test" }),
		react(),
		{
			name: "external-react-preamble",
			apply: "serve",
			transformIndexHtml: {
				order: "post",
				handler: (html, context) =>
					html.replace(
						`<script type="module">${react.preambleCode.replace("__BASE__", context.server?.config.base ?? "/")}</script>`,
						"",
					),
			},
		},

		styleCompiler,
		{
			name: "checkfu-theme",
			transformIndexHtml: () => [
				{ tag: "script", children: THEME_SCRIPT, injectTo: "head-prepend" },
			],
		},
	],
}))
