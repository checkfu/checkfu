import { createHash } from "node:crypto"
import { MAX_MEMORY_CONTENT_BYTES } from "@checkfu/domain/Memory/MemoryTypes"
import type { JsonObject } from "effect/Schema"
import { expect, it } from "vitest"
import { AUTH_HEADERS, parseResponseJson, startAlchemyDev } from "./WorkerdStack.ts"

const startRoleWorker = (signal: AbortSignal, logs: Array<string>) => {
	const unusedProvider = "http://127.0.0.1:1"
	return startAlchemyDev(unusedProvider, unusedProvider, undefined, {
		signal,
		logs,
		fixture: {
			config: "apps/api/test/workerd/ApiRoles.stack.ts",
			stack: "ApiRoles",
			worker: "ApiRoleCaller",
		},
	})
}

const createResource = async (baseUrl: string, path: string, body: JsonObject) => {
	const response = await fetch(`${baseUrl}/v1/${path}`, {
		method: "POST",
		headers: { ...AUTH_HEADERS, "content-type": "application/json" },
		body: JSON.stringify(body),
	})
	const raw = await response.text()
	expect([201, 202], raw).toContain(response.status)
	return JSON.parse(raw) as { readonly id: string }
}

it(
	"returns bounded metadata for mounted Memory files across the production RPC",
	{ timeout: 240_000, tags: ["acceptance", "mounted-memory-stat"] },
	async ({ task, signal }) => {
		const logs: Array<string> = []
		Object.assign(task.meta, { workerLogs: logs })
		const worker = await startRoleWorker(signal, logs)
		try {
			const create = createResource.bind(undefined, worker.baseUrl)
			const agent = await create("agents", { name: "Memory probe", model: "gpt-4o-mini" })
			const env = await create("environments", { name: "Memory probe" })
			const store = await create("memory_stores", { name: "Memory comparison" })
			const attached = await create("sessions", {
				agent: agent.id,
				environment_id: env.id,
				resources: [{ type: "memory_store", memory_store_id: store.id }],
			})
			const probe = async (path: string) => {
				const query = new URLSearchParams({
					session_id: attached.id,
					store: "memory-comparison",
					path,
				})
				const reply = await fetch(`${worker.baseUrl}/memory-file?${query}`)
				expect(reply.status).toBe(200)
				return (await reply.json()) as {
					readonly stat: { readonly size: number; readonly updated_at: number } | null
					readonly read: {
						readonly content: string
						readonly content_sha256: string
						readonly updated_at: number
					} | null
				}
			}
			const probeRange = async (
				path: string,
				offset: number,
				length: number | undefined,
				session = attached.id,
			) => {
				const query = new URLSearchParams({
					session_id: session,
					store: "memory-comparison",
					path,
					offset: String(offset),
					...(length === undefined ? {} : { length: String(length) }),
				})
				const reply = await fetch(`${worker.baseUrl}/memory-range?${query}`)
				const raw = await reply.text()
				expect(reply.status, raw).toBe(200)
				expect(raw.length).toBeLessThan(150)
				return parseResponseJson<unknown>("GET", "/memory-range", reply.status, raw)
			}
			const memoryPath = `memory_stores/${store.id}/memories`
			const inputs = [
				{ path: "/report.md", content: "雪" },
				{ path: "/large.md", content: "é".repeat(MAX_MEMORY_CONTENT_BYTES / 2) },
			]
			for (const input of inputs) {
				await create(memoryPath, input)
			}
			const encoder = new TextEncoder()
			const verifyFiles = async () => {
				for (const { path, content } of inputs) {
					const result = await probe(path)
					expect(result.stat?.size).toBe(encoder.encode(content).length)
					expect(typeof result.stat?.updated_at).toBe("number")
					expect(result.read?.content === content).toBe(true)
					expect(result.read?.updated_at).toBe(result.stat?.updated_at)
					expect(result.read?.content_sha256).toBe(
						createHash("sha256").update(content, "utf8").digest("hex"),
					)
					expect(encoder.encode(JSON.stringify(result.stat)).length).toBeLessThan(80)
				}
			}
			await verifyFiles()
			for (const suffix of ["a", "b", "c", "d"]) {
				await create(memoryPath, { path: `/${suffix}.md`, content: suffix })
			}
			await verifyFiles()
			expect(await probe("/missing.md")).toEqual({ stat: null, read: null })

			const size = MAX_MEMORY_CONTENT_BYTES
			const lastByte = size - 1
			const { stat } = await probe("/large.md")
			const last = {
				bytes: [0xa9],
				buffer_size: 1,
				offset: lastByte,
				size,
				updated_at: stat?.updated_at,
			}
			expect(await probeRange("/large.md", lastByte, 1)).toEqual(last)
			expect(await probeRange("/large.md", 1, 2)).toEqual({
				...last,
				bytes: [0xa9, 0xc3],
				buffer_size: 2,
				offset: 1,
			})
			expect(await probeRange("/large.md", size - 1, undefined)).toEqual(last)
			expect(await probeRange("/large.md", size - 1, Number.MAX_SAFE_INTEGER)).toEqual(last)
			expect(await probeRange("/large.md", 3, 0)).toEqual({
				...last,
				bytes: [],
				buffer_size: 0,
				offset: 3,
			})
			expect(await probeRange("/large.md", size + 1, 1)).toEqual({
				...last,
				bytes: [],
				buffer_size: 0,
				offset: size,
			})
			expect(await probeRange("/missing.md", size + 1, 1)).toBeNull()

			const unattached = await create("sessions", { agent: agent.id, environment_id: env.id })
			expect(await probeRange("/large.md", size + 1, 1, unattached.id)).toBeNull()

			const deleteStore = await fetch(`${worker.baseUrl}/v1/memory_stores/${store.id}`, {
				method: "DELETE",
				headers: AUTH_HEADERS,
			})
			expect(deleteStore.status, await deleteStore.text()).toBe(200)
			expect(await probeRange("/large.md", size + 1, 1)).toBeNull()
		} finally {
			await worker.stop()
		}
	},
)
