import type { CreateSessionBody } from "@checkfu/sdk/Api"
import {
	FileId,
	MAX_SESSION_ARTIFACTS,
	MAX_SESSION_FILES,
	MAX_SESSION_MEMORY_STORES,
	MAX_SESSION_SKILLS,
} from "@checkfu/sdk/Schemas"
import { expect, it } from "vitest"
import { AUTH_HEADERS, apiAt, sha256Hex, startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const startAdmissionFixture = () => {
	const unusedProvider = "http://127.0.0.1:1"
	return startAlchemyDev(unusedProvider, unusedProvider, undefined, {
		fixture: {
			config: "apps/api/test/workerd/SessionAdmissionFixture.stack.ts",
			stack: "SessionAdmissionFixture",
			worker: "SessionAdmissionTestWorker",
			harness: true,
		},
	})
}

it(
	"keeps a never-admitted reservation out of native Session reads and D1 pages",
	{ timeout: 240_000, tags: ["acceptance"] },
	async () => {
		const worker = await startAdmissionFixture()
		const { apiFetch: api, apiJson } = apiAt(() => worker.baseUrl)
		const createResource = async (path: string, body: Readonly<Record<string, string>>) => {
			const created = await apiJson<{ readonly id: string }>(path, { method: "POST", body })
			expect(created.status).toBe(201)
			return created.body
		}
		try {
			const agent = await createResource("/v1/agents", {
				name: "Admission fixture",
				model: TEST_MODEL,
			})
			const environment = await createResource("/v1/environments", {
				name: "Admission fixture",
			})
			const body = { agent: agent.id, environment_id: environment.id }
			const active = await createResource("/v1/sessions", body)
			const replay = await apiJson<{
				cursor: number
				drained: Array<number>
				buffered: Array<number>
				resumed: Array<number>
			}>("/_fixture/replay/" + active.id, { method: "POST" })
			expect(replay.status).toBe(200)
			const { cursor, drained, buffered, resumed } = replay.body
			expect(drained).toEqual(Array.from({ length: 32 }, (_, i) => cursor + i + 1))
			expect(buffered.length).toBeLessThan(drained.length)
			expect([...buffered, ...resumed]).toEqual([...drained, cursor + 33])
			const archived = await createResource("/v1/sessions", body)
			expect((await api(`/v1/sessions/${archived.id}/archive`, { method: "POST" })).status).toBe(
				200,
			)

			const fence = await api("/_fixture/fence", { method: "POST" })
			expect(fence.status).toBe(200)
			const reserved = (await fence.json()) as {
				readonly id: string
				readonly events: ReadonlyArray<string>
			}
			expect(reserved.events).toEqual(["session.admission_fenced"])
			const path = `/v1/sessions/${reserved.id}`
			for (const suffix of ["", "/events", "/events/stream", "/outputs"]) {
				expect((await api(path + suffix)).status, suffix || "session").toBe(404)
			}
			expect((await api(`${path}/archive`, { method: "POST" })).status).toBe(404)
			expect((await api(`${path}/archive`, { method: "POST" })).status).toBe(404)
			expect(await apiJson("/_fixture/fence", { method: "POST" })).toMatchObject({
				status: 200,
				body: { id: reserved.id, events: [] },
			})

			const stored = new Set<string>()
			let page: string | null = null
			do {
				const query = new URLSearchParams({
					include_archived: "true",
					limit: "1",
					...(page === null ? {} : { page }),
				})
				const response = await api(`/v1/sessions?${query}`)
				expect(response.status).toBe(200)
				const listed = (await response.json()) as {
					readonly data: ReadonlyArray<{ readonly id: string }>
					readonly next_page: string | null
				}
				for (const item of listed.data) {
					expect(stored.has(item.id)).toBe(false)
					stored.add(item.id)
				}
				page = listed.next_page
			} while (page !== null)
			expect(stored).toEqual(new Set([active.id, archived.id]))
		} finally {
			await worker.stop()
		}
	},
)

const mountLimits = [
	{ type: "file", count: MAX_SESSION_FILES },
	{ type: "artifact", count: MAX_SESSION_ARTIFACTS },
	{ type: "skill", count: MAX_SESSION_SKILLS },
	{ type: "memory_store", count: MAX_SESSION_MEMORY_STORES },
] as const

type MountInput = NonNullable<CreateSessionBody["resources"]>[number]

it(
	"refuses retired owners after resolving mixed mounts at every guarded resource limit",
	{ timeout: 240_000, tags: ["acceptance"] },
	async () => {
		const worker = await startAdmissionFixture()
		const { apiFetch, apiJson } = apiAt(() => worker.baseUrl)
		const fileContents = "Report template shared by separate uploads.\n"
		const fileDigest = sha256Hex(fileContents)
		const create = async (path: string, body: unknown) => {
			const response = await apiJson<{ readonly id: string }>(path, { method: "POST", body })
			expect(response.status, JSON.stringify(response.body)).toBe(201)
			return response.body.id
		}
		const createMount = async (type: (typeof mountLimits)[number]["type"], index: number) => {
			const name = `capacity-${type.replace("_", "-")}-${index}`
			if (type === "file") {
				const response = await fetch(`${worker.baseUrl}/v1/files?filename=${name}.txt`, {
					method: "POST",
					headers: { ...AUTH_HEADERS, "content-type": "text/plain" },
					body: fileContents,
				})
				expect(response.status, name).toBe(201)
				const { id, sha256 } = (await response.json()) as {
					readonly id: string
					readonly sha256: string
				}
				expect(sha256, name).toBe(fileDigest)
				return { id, input: { type, file_id: FileId.make(id) } satisfies MountInput }
			}
			if (type === "memory_store") {
				const id = await create("/v1/memory_stores", { name })
				return { id, input: { type, memory_store_id: id } satisfies MountInput }
			}
			const id = await create("/v1/artifacts", {
				name,
				files: [
					{
						path: "SKILL.md",
						content: `---\nname: ${name}\ndescription: Admission fixture\n---\n# Fixture`,
					},
				],
			})
			return { id, input: { type, artifact_id: id, version: 1 } satisfies MountInput }
		}
		try {
			const agent = await create("/v1/agents", { name: "Mounted admission", model: TEST_MODEL })
			const environment = await create("/v1/environments", { name: "Mounted admission" })
			const mounts: Array<{ id: string; input: MountInput }> = []
			const longest = Math.max(...mountLimits.map(({ count }) => count))
			for (let index = 0; index < longest; index++) {
				const batch = mountLimits.filter(({ count }) => index < count)
				mounts.push(...(await Promise.all(batch.map(({ type }) => createMount(type, index)))))
			}
			const guardedCapacity = mountLimits.reduce((sum, { count }) => sum + count, 0)
			expect(new Set(mounts.map(({ id }) => id)).size).toBe(guardedCapacity)
			const body = () => ({
				agent,
				environment_id: environment,
				resources: mounts.map(({ input }) => input),
			})
			const extraFile = await createMount("file", MAX_SESSION_FILES)
			const initial = body()
			const overCapacity = await apiFetch("/v1/sessions", {
				method: "POST",
				body: { ...initial, resources: [...initial.resources, extraFile.input] },
				headers: { "x-checkfu-fixture-stale-owner": extraFile.id },
			})
			expect(overCapacity.status, await overCapacity.text()).toBe(400)
			expect(overCapacity.headers.get("x-checkfu-fixture-session")).toBeNull()

			for (const { type, count } of mountLimits) {
				const positions = mounts.flatMap(({ id, input }, index) =>
					input.type === type ? [{ id, index }] : [],
				)
				expect(positions, type).toHaveLength(count)
				for (const [slot, { id, index }] of positions.entries()) {
					const response = await apiFetch("/v1/sessions", {
						method: "POST",
						body: body(),
						headers: { "x-checkfu-fixture-stale-owner": id },
					})
					const error: unknown = await response.json()
					const message =
						type === "memory_store"
							? `Memory store ${id} is archived. Remove it from resources, or from the agent's memory_stores if the agent names it.`
							: `${type === "file" ? "File" : "Artifact"} ${id} not found.`
					expect(response.status, `${type} slot ${slot + 1} of ${count}`).toBe(
						type === "memory_store" ? 409 : 404,
					)
					expect(error).toMatchObject({ error: { message } })
					const refusedId = response.headers.get("x-checkfu-fixture-session")
					expect(refusedId).toMatch(/^sess_/)
					expect(response.headers.get("x-checkfu-fixture-session-state")).toBe("Uninitialized")
					expect(response.headers.get("x-checkfu-fixture-mount-count")).toBe(
						String(guardedCapacity),
					)
					expect((await apiFetch(`/v1/sessions/${refusedId}/events`)).status).toBe(404)
					mounts[index] =
						type === "file" && slot === 0 ? extraFile : await createMount(type, count + slot)
				}
			}

			const admit = () =>
				apiJson<{ readonly id: string; readonly resources: ReadonlyArray<unknown> }>(
					"/v1/sessions",
					{ method: "POST", body: body(), headers: { "idempotency-key": "restored-mixed-mounts" } },
				)
			const admitted = await admit()
			expect(admitted.status, JSON.stringify(admitted.body)).toBe(201)
			expect(admitted.body.resources).toMatchObject(body().resources)
			expect(await admit()).toMatchObject({ status: 201, body: { id: admitted.body.id } })

			await expect
				.poll(
					async () => {
						const listed = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
							"/v1/sessions",
						)
						expect(listed.status).toBe(200)
						return listed.body.data.map(({ id }) => id)
					},
					{ timeout: 15_000 },
				)
				.toEqual([admitted.body.id])
		} finally {
			await worker.stop()
		}
	},
)
