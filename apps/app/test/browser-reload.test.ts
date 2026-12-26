import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { expect, it } from "vitest"
import { withChrome } from "./helpers/Chrome.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"reads the new page after a reload that the server answers late",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome)
		let visit = 0
		// Chrome lets a page with a leave listener go in a later step, as it does with the Dashboard.
		const server = createServer((request, response) => {
			if (request.url === "/late.js") {
				setTimeout(() => {
					response.writeHead(200, { "content-type": "text/javascript" })
					response.end(`document.querySelector("main").textContent = "Visit ${visit}"`)
				}, 50)
				return
			}
			if (request.url !== "/") {
				response.writeHead(404).end()
				return
			}
			visit++
			setTimeout(() => {
				response.writeHead(200, { "content-type": "text/html" })
				response.end(
					`<main></main><script>addEventListener("beforeunload", () => {})</script><script type="module" src="/late.js"></script>`,
				)
			}, 200)
		})
		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		const address = server.address()
		assert.ok(typeof address === "object" && address !== null)
		try {
			await withChrome(chrome, async ({ send, evaluate, reload }) => {
				await send("Page.navigate", { url: `http://127.0.0.1:${address.port}/` })
				const read: Array<string> = []
				for (let count = 0; count < 20; count++) {
					await reload()
					read.push(await evaluate<string>(`document.querySelector("main").textContent`))
				}
				expect(read).toEqual(Array.from({ length: 20 }, (_, index) => `Visit ${index + 2}`))
			})
		} finally {
			server.closeAllConnections()
			server.close()
		}
	},
)
