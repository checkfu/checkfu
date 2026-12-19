import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { createServer } from "vite"
import { expect, it } from "vitest"
import { until, withChrome } from "./helpers/Chrome.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"resolves light-dark color tokens on the dev server, where styles.css is not compiled",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		const server = await createServer({
			configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
			root: fileURLToPath(new URL("..", import.meta.url)),
			server: { port: 0, strictPort: false },
			logLevel: "silent",
		})
		await server.listen()
		try {
			const origin = server.resolvedUrls?.local[0]
			assert.ok(origin)
			await withChrome(chrome, async ({ send, evaluate }) => {
				await send("Page.navigate", { url: origin + "sign-in" })
				await until(
					() =>
						evaluate<boolean>(
							`[...document.styleSheets].some(sheet => [...sheet.cssRules].some(rule => rule.cssText.includes("color-scheme")))`,
						),
					"the dev page's own styles",
				)
				const probe = (scheme: "light" | "dark") =>
					evaluate<string>(`(() => {
						document.documentElement.classList.toggle("dark", ${JSON.stringify(scheme === "dark")})
						const probe = document.createElement("div")
						probe.style.backgroundColor =
							"var(--lightningcss-light, rgb(1, 2, 3)) var(--lightningcss-dark, rgb(4, 5, 6))"
						document.body.append(probe)
						const color = getComputedStyle(probe).backgroundColor
						probe.remove()
						return color
					})()`)
				expect([await probe("light"), await probe("dark")]).toEqual([
					"rgb(1, 2, 3)",
					"rgb(4, 5, 6)",
				])
			})
		} finally {
			await server.close()
		}
	},
)
