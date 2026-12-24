import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { apiModule, checkoutPreviousRelease } from "./PreviousReleaseCheckout.ts"
import { REPO_ROOT, apiAt, startAlchemyDev, stripAnsi } from "./WorkerdStack.ts"

const UNUSED_PROVIDER = "http://127.0.0.1:1"

interface Run {
	readonly id: string
	readonly status: string
	readonly result?: unknown
}

const review = {
	type: "approve",
	message: "Go?",
	timeout: 3600,
	then: { approved: "done", declined: null, timed_out: null },
}

describe("this release's API over the previous release's Automation objects", () => {
	let release: Awaited<ReturnType<typeof checkoutPreviousRelease>> | undefined
	let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
	const newApiUrl = () =>
		stripAnsi(worker?.logs.join("") ?? "").match(
			/\[NewApi\] ready at (http:\/\/[^\s]+?)\/*(?=\s|$)/u,
		)?.[1]
	// Automations and runs are made through the released API Worker, which hosts their objects.
	const released = apiAt(() => worker?.baseUrl ?? "")
	const current = apiAt(() => newApiUrl() ?? "")

	beforeAll(async () => {
		release = await checkoutPreviousRelease()
		process.stdout.write(
			`Released objects ${release.tag} ${release.previous}, new API ${release.candidate}\n`,
		)
		const config = join(release.folder, "MixedRunEnd.stack.ts")
		await writeFile(
			config,
			`
    import * as Cloudflare from ${JSON.stringify(import.meta.resolve("@alchemy.run/cloudflare"))}
    import * as Alchemy from ${JSON.stringify(import.meta.resolve("alchemy"))}
    import * as Effect from ${JSON.stringify(import.meta.resolve("effect/Effect"))}
    import ApiLive from ${apiModule(release.released, "src/ApiWorker")}
    import HostLive from ${apiModule(release.released, "src/Harness/SessionHostWorker")}
    import TenantLive from ${apiModule(release.released, "src/Tenant/TenantWorker")}
    import RepoLive from ${apiModule(release.released, "src/Repo/RepoWorker")}
    import NewApiLive,{NewApi} from ${apiModule(REPO_ROOT, "test/workerd/NewApiOverReleasedObjects")}
    export default Alchemy.Stack("MixedRunEnd",{providers:Cloudflare.providers(),state:Alchemy.localState()},Effect.gen(function*(){
     if(!(yield* Alchemy.AlchemyContext).dev)return yield* Effect.die(new Error("Local test only"))
     const api=yield* NewApi
     return {url:api.url}
    }).pipe(Effect.provide([NewApiLive,HostLive,TenantLive,ApiLive,RepoLive])))
   `,
		)
		worker = await startAlchemyDev(UNUSED_PROVIDER, UNUSED_PROVIDER, undefined, {
			oauthProviderUrl: UNUSED_PROVIDER,
			fixture: { config, stack: "MixedRunEnd", worker: "ApiWorker", harness: true },
			waitForApply: true,
		})
		await vi.waitFor(
			async () => {
				const { status } = await current.apiFetch("/health")
				if (status !== 200) {
					throw new Error(`The new API answers ${status}.`)
				}
			},
			{ timeout: 60_000, interval: 250 },
		)
	}, 600_000)

	afterAll(async () => {
		try {
			await worker?.stop()
		} finally {
			await release?.remove()
		}
	}, 120_000)

	const createAutomation = async (
		body: NonNullable<Parameters<typeof released.apiFetch>[1]>["body"],
	) => {
		const made = await released.apiJson<{ readonly id: string }>("/v1/automations", {
			method: "POST",
			body,
		})
		expect(made.status, JSON.stringify(made.body)).toBe(201)
		return made.body.id
	}
	const start = async (automation: string) => {
		const run = await released.apiJson<Run>(`/v1/automations/${automation}/run`, {
			method: "POST",
		})
		expect(run.status, JSON.stringify(run.body)).toBe(201)
		return run.body.id
	}
	const reaches = (run: string, expected: Partial<Run>) =>
		expect
			.poll(async () => (await released.apiJson<Run>(`/v1/automation_runs/${run}`)).body, {
				timeout: 60_000,
				interval: 250,
			})
			.toMatchObject(expected)
	const answer = (run: string, resolution: "approved" | "declined") =>
		current.apiJson(`/v1/automation_runs/${run}/approval`, {
			method: "POST",
			body: { node: "review", resolution },
		})

	it(
		"cancels a waiting run of the previous release once",
		{ tags: ["acceptance"], timeout: 180_000 },
		async () => {
			const run = await start(
				await createAutomation({
					name: "Cancel",
					start: "hold",
					nodes: { hold: { type: "wait", for: 3600, then: { out: null } } },
				}),
			)
			await reaches(run, { status: "waiting" })
			const cancel = () => current.apiJson(`/v1/automation_runs/${run}/cancel`, { method: "POST" })
			const cancelled = await cancel()
			expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200)
			await reaches(run, { status: "cancelled" })
			expect((await cancel()).status).toBe(409)
			await reaches(run, { status: "cancelled" })
		},
	)

	it(
		"completes a run of the previous release whose approval it answers",
		{ tags: ["acceptance"], timeout: 180_000 },
		async () => {
			const run = await start(
				await createAutomation({
					name: "Approve",
					start: "review",
					nodes: { review, done: { type: "end", result: "Approved" } },
				}),
			)
			await reaches(run, { status: "waiting" })
			const answered = await answer(run, "approved")
			expect(answered.status, JSON.stringify(answered.body)).toBe(200)
			await reaches(run, { status: "succeeded", result: "Approved" })
			await answer(run, "declined")
			await reaches(run, { status: "succeeded", result: "Approved" })
		},
	)

	it(
		"tells the previous release's parent run that its child ended",
		{ tags: ["acceptance"], timeout: 180_000 },
		async () => {
			const child = await createAutomation({
				name: "Child",
				start: "review",
				nodes: { review, done: { type: "end", result: "Approved" } },
			})
			const parent = await start(
				await createAutomation({
					name: "Parent",
					start: "sub",
					nodes: {
						sub: {
							type: "run",
							automation_id: child,
							timeout: 3600,
							then: { out: "after", error: null },
						},
						after: { type: "end", result: "Child ended" },
					},
				}),
			)
			const childRun = `arun_${child}_1`
			await reaches(childRun, { status: "waiting" })
			// a run that waits for its child shows as running
			await reaches(parent, { status: "running" })
			const answered = await answer(childRun, "approved")
			expect(answered.status, JSON.stringify(answered.body)).toBe(200)
			await reaches(childRun, { status: "succeeded", result: "Approved" })
			await reaches(parent, { status: "succeeded", result: "Child ended" })
		},
	)

	it(
		"answers a start on the previous release's Automation with 201 or a retryable 503, without showing the retry",
		{ tags: ["acceptance"], timeout: 180_000 },
		async () => {
			const automation = await createAutomation({
				name: "Start",
				start: "done",
				nodes: { done: { type: "end", result: "Done" } },
			})
			const response = await current.apiFetch(`/v1/automations/${automation}/run`, {
				method: "POST",
			})
			const text = await response.text()
			process.stdout.write(`Start on ${release?.tag ?? "?"} objects answers ${response.status}\n`)
			if (response.status === 503) {
				expect(response.headers.get("x-should-retry"), text).toBe("true")
			} else {
				expect(response.status, text).toBe(201)
			}
		},
	)
})
