import { webcrypto } from "node:crypto"
import { readFileSync } from "node:fs"
import { createContext, runInContext } from "node:vm"
import { expect, it } from "vitest"
import { DATA_HELPER } from "../../apps/api/src/Content/DataHelper.ts"

const guide = readFileSync(
	new URL("../../apps/docs/concepts/artifacts.mdx", import.meta.url),
	"utf8",
)
const html = guide.split("```html\n")[1]?.split("\n```")[0]
if (html === undefined) {
	throw new Error("Missing visitor-data HTML example in the Artifact guide.")
}
const scripts = [...html.matchAll(/<script(?: src="([^"]+)")?>([\s\S]*?)<\/script>/gu)]
const [external, inline] = scripts
const helper = external?.[1]
const script = inline?.[2]
if (
	scripts.length !== 2 ||
	helper !== "_/data.js" ||
	inline?.[1] !== undefined ||
	script === undefined
) {
	throw new Error("The example must load the relative data helper before its inline script.")
}

const pageUrl = "https://artifact.example.test/published/visitor/"
const collectionUrl = new URL("_/data/responses", pageUrl).href

interface Submission {
	readonly method: "POST"
	readonly key: string
	readonly body: string
}

const receiver = (firstReply?: Promise<Response>) => {
	const writes: Array<Submission> = []
	const documents = new Map<string, { readonly id: string; readonly body: string }>()
	const fetch = (url: URL, init: RequestInit): Promise<Response> => {
		const key = new Headers(init.headers).get("idempotency-key")
		if (
			url.href !== collectionUrl ||
			init.method !== "POST" ||
			key === null ||
			typeof init.body !== "string"
		) {
			throw new Error("Unexpected request from the Artifact example.")
		}
		const body = init.body
		writes.push({ method: init.method, key, body })
		const saved = documents.get(key)
		if (saved !== undefined && saved.body !== body) {
			return Promise.resolve(
				Response.json({ error: { message: "Key reused with a different body." } }, { status: 409 }),
			)
		}
		const document = saved ?? { id: "doc_" + (documents.size + 1), body }
		documents.set(key, document)
		if (writes.length === 1 && firstReply !== undefined) {
			return firstReply
		}
		return Promise.resolve(
			Response.json({ type: "artifact_document_added", id: document.id }, { status: 201 }),
		)
	}
	return { documents, fetch, writes }
}

const visit = (transport: ReturnType<typeof receiver>) => {
	let runClick: (() => Promise<void>) | undefined
	const button = {
		disabled: false,
		textContent: "",
		addEventListener: (name: string, listener: () => Promise<void>) => {
			if (name !== "click") {
				throw new Error("Expected a listener for the visitor's click.")
			}
			runClick = listener
		},
	}
	const status = { textContent: "" }
	const elements = new Map([
		["record-response", button],
		["response-status", status],
	])
	const document = {
		currentScript: { src: new URL(helper, pageUrl).href },
		getElementById: (id: string) =>
			html.includes('id="' + id + '"') ? elements.get(id) : undefined,
	}
	const context = createContext({
		document,
		crypto: webcrypto,
		fetch: transport.fetch,
		URL,
		URLSearchParams,
	})
	runInContext(DATA_HELPER, context)
	runInContext(script, context)

	return {
		button,
		status,
		click: async () => {
			if (runClick === undefined) {
				throw new Error("The visitor has no submission control.")
			}
			await runClick()
		},
	}
}

it("leaves fresh Artifact visits free of visitor writes", () => {
	const transport = receiver()
	visit(transport)
	visit(transport)
	expect(transport.writes).toHaveLength(0)
	expect(transport.documents.size).toBe(0)
})

it("retries an unconfirmed submission with the original key and payload", async () => {
	const firstReply = Promise.withResolvers<Response>()
	const transport = receiver(firstReply.promise)
	const page = visit(transport)
	const pending = page.click()
	expect(page.button.disabled).toBe(true)
	await page.click()
	expect(transport.writes).toHaveLength(1)
	expect(transport.documents.size).toBe(1)

	firstReply.reject(new Error("Reply lost after commit."))
	await pending
	expect(page.status.textContent).toMatch(/retry/iu)
	expect(page.button.disabled).toBe(false)

	await page.click()
	const [initial, retry] = transport.writes
	expect(transport.writes).toHaveLength(2)
	expect(initial).toEqual({
		method: "POST",
		key: expect.any(String),
		body: '{"data":{"choice":"yes"}}',
	})
	expect(retry).toEqual(initial)
	expect(transport.documents.size).toBe(1)
	expect(page.status.textContent).toBe("Response saved.")
	expect(page.button.disabled).toBe(true)

	await page.click()
	expect(transport.writes).toHaveLength(2)
	expect(transport.documents.size).toBe(1)
})

it("uses distinct keys for deliberate submissions on separate visits", async () => {
	const transport = receiver()
	const first = visit(transport)
	const second = visit(transport)
	await first.click()
	await second.click()
	expect(transport.writes).toHaveLength(2)
	expect(new Set(transport.writes.map(({ key }) => key)).size).toBe(2)
	expect(transport.documents.size).toBe(2)
})
