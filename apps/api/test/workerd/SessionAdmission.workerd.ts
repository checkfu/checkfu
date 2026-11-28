import { expect, it } from "vitest"
import { apiAt, startAlchemyDev } from "./WorkerdStack.ts"

it("keeps a never-admitted reservation out of native Session reads and D1 pages", async () => {
	const unusedProvider = "http://127.0.0.1:1"
	const worker = await startAlchemyDev(unusedProvider, unusedProvider, undefined, {
		fixture: {
			config: "apps/api/test/workerd/SessionAdmissionFixture.stack.ts",
			stack: "SessionAdmissionFixture",
			worker: "SessionAdmissionTestWorker",
		},
	})
	const { apiFetch: api, apiJson } = apiAt(() => worker.baseUrl)
	const createResource = async (path: string, body: Readonly<Record<string, string>>) => {
		const created = await apiJson<{ readonly id: string }>(path, { method: "POST", body })
		expect(created.status).toBe(201)
		return created.body
	}
	try {
		const agent = await createResource("/v1/agents", {
			name: "Admission fixture",
			model: "gpt-4o-mini",
		})
		const environment = await createResource("/v1/environments", {
			name: "Admission fixture",
		})
		const body = { agent: agent.id, environment_id: environment.id }
		const active = await createResource("/v1/sessions", body)
		const archived = await createResource("/v1/sessions", body)
		expect((await api(`/v1/sessions/${archived.id}/archive`, { method: "POST" })).status).toBe(200)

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
}, 240_000)
