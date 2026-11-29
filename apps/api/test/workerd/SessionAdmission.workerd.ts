import { MAX_SESSION_FILES } from "@checkfu/sdk/Schemas"
import { expect, it } from "vitest"
import { AUTH_HEADERS, apiAt, startAlchemyDev } from "./WorkerdStack.ts"

const startAdmissionFixture = () => {
	const unusedProvider = "http://127.0.0.1:1"
	return startAlchemyDev(unusedProvider, unusedProvider, undefined, {
		fixture: {
			config: "apps/api/test/workerd/SessionAdmissionFixture.stack.ts",
			stack: "SessionAdmissionFixture",
			worker: "SessionAdmissionTestWorker",
		},
	})
}

it("keeps a never-admitted reservation out of native Session reads and D1 pages", async () => {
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

it("rejects a File deleted after resolving every mount at capacity in native storage", async () => {
	const worker = await startAdmissionFixture()
	const { apiFetch, apiJson } = apiAt(() => worker.baseUrl)
	try {
		const agent = await apiJson<{ readonly id: string }>("/v1/agents", {
			method: "POST",
			body: { name: "Mounted admission", model: "gpt-4o-mini" },
		})
		expect(agent.status).toBe(201)
		const environment = await apiJson<{ readonly id: string }>("/v1/environments", {
			method: "POST",
			body: { name: "Mounted admission" },
		})
		expect(environment.status).toBe(201)

		const mounts = []
		for (let index = 0; index <= MAX_SESSION_FILES; index += 1) {
			const name = `file-${index}.txt`
			const upload = await fetch(`${worker.baseUrl}/v1/files?filename=${name}`, {
				method: "POST",
				headers: { ...AUTH_HEADERS, "content-type": "text/plain" },
				body: name,
			})
			expect(upload.status, name).toBe(201)
			const file = (await upload.json()) as { readonly id: string }
			mounts.push({ type: "file", file_id: file.id, mount_path: name })
		}
		expect(new Set(mounts.map(({ file_id }) => file_id)).size).toBe(MAX_SESSION_FILES + 1)
		const stale = mounts[MAX_SESSION_FILES - 1]
		if (stale === undefined) {
			throw new Error("Expected a File at the admission limit.")
		}
		const session = { agent: agent.body.id, environment_id: environment.body.id }
		const headers = { "x-checkfu-fixture-stale-file": stale.file_id }
		const overCapacity = await apiFetch("/v1/sessions", {
			method: "POST",
			body: { ...session, resources: mounts },
			headers,
		})
		expect(overCapacity.status, await overCapacity.text()).toBe(400)
		expect(overCapacity.headers.get("x-checkfu-fixture-session")).toBeNull()

		const refused = await apiFetch("/v1/sessions", {
			method: "POST",
			body: { ...session, resources: mounts.slice(0, MAX_SESSION_FILES) },
			headers,
		})
		expect(refused.status, await refused.clone().text()).toBe(404)
		expect(await refused.json()).toMatchObject({
			error: { message: `File ${stale.file_id} not found.` },
		})
		const refusedId = refused.headers.get("x-checkfu-fixture-session")
		expect(refusedId).toMatch(/^sess_/)
		expect(refused.headers.get("x-checkfu-fixture-session-state")).toBe("Uninitialized")
		expect((await apiFetch(`/v1/sessions/${refusedId}/events`)).status).toBe(404)
		expect((await apiFetch(`/v1/files/${stale.file_id}`)).status).toBe(404)

		const restored = mounts.filter((mount) => mount !== stale)
		const admit = () =>
			apiJson<{
				readonly id: string
				readonly resources: ReadonlyArray<{ readonly file_id: string }>
			}>("/v1/sessions", {
				method: "POST",
				body: { ...session, resources: restored },
				headers: { "idempotency-key": "restored-file-mounts" },
			})
		const admitted = await admit()
		expect(admitted.status).toBe(201)
		expect(admitted.body.resources.map(({ file_id }) => file_id)).toEqual(
			restored.map(({ file_id }) => file_id),
		)
		expect(await admit()).toMatchObject({ status: 201, body: { id: admitted.body.id } })

		const listed = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
			"/v1/sessions",
		)
		expect(listed.status).toBe(200)
		expect(listed.body.data.map(({ id }) => id)).toEqual([admitted.body.id])
	} finally {
		await worker.stop()
	}
}, 240_000)
