import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import * as Schema from "effect/Schema"
import {
	catalogAddresses,
	discoveryOnly,
	planOf,
	RECORDED_HEADERS,
	recordedDirectory,
} from "./Catalog.ts"
import type { Exchange, Recording } from "./Catalog.ts"

const USER_AGENT = "Checkfu catalog probe (+https://github.com/checkfu/checkfu)"
const BLOCKED = new Set([403, 429])
const MAX_TEXT = 2048
const skip: Readonly<Record<string, string>> = {}

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const sorted = (value: Schema.Json): Schema.Json =>
	Array.isArray(value)
		? value.map(sorted)
		: value !== null && typeof value === "object"
			? Object.fromEntries(
					Object.entries(value)
						.toSorted(([a], [b]) => byCodeUnit(a, b))
						.map(([key, inner]) => [key, sorted(inner)]),
				)
			: value

const unordered = (value: Schema.Json): Schema.Json =>
	Array.isArray(value)
		? value
				.map(unordered)
				.toSorted((a, b) => byCodeUnit(JSON.stringify(sorted(a)), JSON.stringify(sorted(b))))
		: value !== null && typeof value === "object"
			? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, unordered(inner)]))
			: value

const answers = (recording: Recording) =>
	JSON.stringify(
		sorted(
			recording.exchanges.map((exchange) => ({
				...exchange,
				body: unordered(json(exchange.body)),
			})),
		),
	)

const json = (text: string): Schema.Json => {
	try {
		return Schema.decodeUnknownSync(Schema.Json)(JSON.parse(text))
	} catch {
		return text
	}
}

const normalised = (text: string) => {
	try {
		return JSON.stringify(sorted(Schema.decodeUnknownSync(Schema.Json)(JSON.parse(text))))
	} catch {
		return text.slice(0, MAX_TEXT)
	}
}

const probe = async (id: string, server: string): Promise<Recording> => {
	const exchanges: Array<Exchange> = []
	const recording: typeof fetch = async (input, init) => {
		const url = new Request(input, init).url
		const method = discoveryOnly(server, init, url)
		const headers = new Headers(init?.headers)
		headers.set("user-agent", USER_AGENT)
		const response = await fetch(url, { ...init, method, headers }).catch((error: unknown) => {
			exchanges.push({ method, url, status: 0, headers: {}, body: "" })
			throw error
		})
		const body = normalised(await response.text())
		exchanges.push({
			method,
			url,
			status: response.status,
			headers: Object.fromEntries(
				RECORDED_HEADERS.flatMap((name) => {
					const value = response.headers.get(name)
					return value === null ? [] : [[name, value]]
				}),
			),
			body,
		})
		return new Response(body, { status: response.status, headers: response.headers })
	}
	await planOf(server, recording)
	const blocked = exchanges.find((exchange) => BLOCKED.has(exchange.status))?.status
	return blocked === undefined
		? { id, url: server, exchanges }
		: { id, url: server, blocked, exchanges }
}

mkdirSync(recordedDirectory, { recursive: true })
for (const address of await catalogAddresses()) {
	const file = join(recordedDirectory, `${address.id}.json`)
	const previous = existsSync(file)
		? (JSON.parse(readFileSync(file, "utf8")) as Recording)
		: undefined
	let next: Recording
	if (address.templated) {
		next = { id: address.id, url: address.url, skipped: "templated", exchanges: [] }
	} else if (skip[address.id] !== undefined) {
		continue
	} else {
		next = await probe(address.id, address.url)
		if (previous !== undefined && previous.url === address.url) {
			if (next.blocked !== undefined) {
				next = { ...next, exchanges: previous.exchanges }
			} else if (answers(previous) === answers(next)) {
				next = previous
			}
		}
		await sleep(1000)
	}
	writeFileSync(file, JSON.stringify(sorted(next), null, "\t") + "\n")
	process.stdout.write(
		`${address.id}: ${next.skipped ?? (next.blocked === undefined ? "recorded" : `blocked ${next.blocked}`)}\n`,
	)
}
