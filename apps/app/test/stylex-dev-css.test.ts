import { fileURLToPath } from "node:url"
import { createServer } from "vite"
import { expect, it } from "vitest"

const root = fileURLToPath(new URL("..", import.meta.url))

it("serves the dev CSS of a page's styles before the tokens module has been loaded", async () => {
	const server = await createServer({
		root,
		configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
		logLevel: "silent",
		optimizeDeps: { noDiscovery: true, include: [] },
		server: { host: "127.0.0.1", port: 0, hmr: false, ws: false, preTransformRequests: false },
	})
	try {
		await server.listen()
		await server.environments.client.transformRequest("/src/agent-styles.ts")
		const response = await fetch(new URL("/virtual:stylex.css", server.resolvedUrls?.local[0]))
		const css = await response.text()
		expect(response.status, css.slice(0, 300)).toBe(200)
		expect(css).toContain("@media")
		expect(css).not.toMatch(/^\s*var\(--/mu)
	} finally {
		await server.close()
	}
}, 60_000)
