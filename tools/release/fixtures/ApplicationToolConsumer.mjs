import { access, appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import Checkfu, { resumeToolCalls } from "@checkfu/sdk"

const missing = (error) => error?.code === "ENOENT"
const present = (error) => error?.code === "EEXIST"

const storeIn = (directory) => ({
	async read(key) {
		try {
			const outcome = JSON.parse(await readFile(join(directory, key + ".json"), "utf8"))
			return { state: "recorded", outcome }
		} catch (error) {
			if (!missing(error)) {
				throw error
			}
		}
		try {
			await access(join(directory, key + ".claim"))
			return { state: "claimed" }
		} catch (error) {
			if (!missing(error)) {
				throw error
			}
		}
	},
	async claim(key) {
		try {
			await writeFile(join(directory, key + ".claim"), "", { flag: "wx", mode: 0o600 })
			return true
		} catch (error) {
			if (present(error)) {
				return false
			}
			throw error
		}
	},
	async save(key, outcome) {
		const temporary = join(directory, key + "." + crypto.randomUUID())
		try {
			await writeFile(temporary, JSON.stringify(outcome), { flag: "wx", mode: 0o600 })
			await rename(temporary, join(directory, key + ".json"))
		} finally {
			await rm(temporary, { force: true })
		}
	},
})

export async function runApplicationToolConsumer(baseUrl, apiKey, input) {
	const { id, directory, mode, expectedPause } = input
	const records = join(directory, "outcomes")
	const effects = join(directory, "effects")
	await mkdir(records, { recursive: true, mode: 0o700 })
	await mkdir(effects, { recursive: true, mode: 0o700 })
	const submitted = []
	const client = new Checkfu({
		baseURL: baseUrl,
		apiKey,
		maxRetries: 0,
		fetch: async (info, init) => {
			const request = new Request(info, init)
			if (
				request.method !== "POST" ||
				new URL(request.url).pathname !== `/v1/sessions/${id}/events`
			) {
				return fetch(request)
			}
			const body = await request.clone().json()
			submitted.push(body.events[0].id)
			if (mode === "before-delivery") {
				throw new Error("Connection closed before delivery.")
			}
			const response = await fetch(request)
			if (mode === "after-commit" && response.ok) {
				await response.text()
				throw new Error("Connection closed after Checkfu accepted the result.")
			}
			return response
		},
	})
	try {
		const result = await resumeToolCalls(client, id, {
			expectedPause,
			store: storeIn(records),
			handlers: {
				async read_catalog({ invocationId, sessionId, input: args }) {
					await appendFile(
						join(directory, "callbacks.jsonl"),
						JSON.stringify({ invocationId, sessionId, title: args.title }) + "\n",
						{ mode: 0o600 },
					)
					try {
						await writeFile(join(effects, invocationId), args.title, { flag: "wx", mode: 0o600 })
					} catch (error) {
						if (!present(error)) {
							throw error
						}
					}
					return mode === "unknown"
						? { status: "unknown" }
						: { status: "succeeded", text: "River Maps is on shelf 7." }
				},
			},
		})
		return { result, submitted, pid: process.pid }
	} finally {
		await client.close()
	}
}
