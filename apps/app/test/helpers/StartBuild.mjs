// Runs the first script of a built page in this process and prints the text the page ends with.
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { Window } from "happy-dom"

const outDir = process.argv[2] ?? ""
const html = await readFile(join(outDir, "index.html"), "utf8")
const page = new Window({
	url: "https://dashboard.test/sign-in",
	settings: {
		disableJavaScriptFileLoading: true,
		disableCSSFileLoading: true,
		handleDisabledFileLoadingAsSuccess: true,
	},
})
const define = (key, value) =>
	Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
for (const key of Object.getOwnPropertyNames(page)) {
	if (!(key in globalThis)) {
		define(key, page[key])
	}
}
for (const key of ["navigator", "Event", "CustomEvent", "EventTarget"]) {
	define(key, page[key])
}
for (const key of ["addEventListener", "removeEventListener", "dispatchEvent"]) {
	define(key, page[key].bind(page))
}
define("window", globalThis)
define("fetch", () => Promise.resolve(Response.json({}, { status: 401 })))

page.document.write(html)
const entry = /<script type="module"[^>]*src="\/([^"]+)"/u.exec(html)?.[1] ?? ""
await import(pathToFileURL(join(outDir, entry)).href)
const deadline = Date.now() + 10_000
while (Date.now() < deadline && page.document.querySelector("input[name=key]") === null) {
	await sleep(20)
}
process.stdout.write(page.document.body.textContent, () => process.exit(0))
