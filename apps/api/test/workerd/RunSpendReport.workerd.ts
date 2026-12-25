import { once } from "node:events"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, it } from "vitest"
import type { SpendState } from "./RunSpendReportFixture.ts"
import { parseResponseJson, startAlchemyDev } from "./WorkerdStack.ts"

const UNUSED_UPSTREAM = "http://127.0.0.1:1"
const cost = 600

/** Every report to a run asks here first; one that is held gets no answer. */
const startGate = async () => {
	const held = new Set<string>()
	const reached = new Set<string>()
	const server = createServer((request, response) => {
		const place = (request.url ?? "").slice(1)
		reached.add(place)
		if (!held.has(place)) {
			response.end()
		}
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	return {
		held,
		reached,
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: () => {
			server.closeAllConnections()
			server.close()
		},
	}
}

it(
	"holds a cost once in the session, its run, the run above and the workspace when a kill cut its report",
	{ timeout: 480_000 },
	async ({ signal }) => {
		const gate = await startGate()
		const start = (stage?: string) =>
			startAlchemyDev(UNUSED_UPSTREAM, UNUSED_UPSTREAM, stage, {
				fixture: {
					config: "apps/api/test/workerd/RunSpendReportFixture.stack.ts",
					stack: "RunSpendReportFixture",
					worker: "RunSpendReportWorker",
				},
				oauthProviderUrl: gate.url,
				waitForApply: true,
				signal,
			})
		let worker = await start()
		const call = async <A>(method: string, path: string): Promise<A> => {
			const response = await fetch(`${worker.baseUrl}${path}`, { method, signal })
			const raw = await response.text()
			expect(response.status, `${method} ${path}: ${raw}`).toBe(200)
			return parseResponseJson<A>(method, path, response.status, raw)
		}
		const state = (name: string) => call<SpendState>("GET", `/state?name=${name}`)
		const none = { standing: "within", spent: 0 }
		const all = { standing: "budget_reached", spent: cost }
		try {
			// One run never hears of the cost. The other takes it, and dies before the run above hears.
			gate.held.add("before/arun_untold").add("after/arun_told")
			const settling = ["untold", "told"].map(async (name) => {
				expect(await call("POST", `/start?name=${name}&cost=${cost}`)).toEqual({
					ok: true,
					capped: true,
				})
				await fetch(`${worker.baseUrl}/settle?name=${name}&cost=${cost}`, { method: "POST" }).then(
					() => {
						throw new Error("A settlement was answered while its report was held.")
					},
					() => undefined,
				)
			})
			await Promise.race([
				Promise.all(settling),
				expect
					.poll(() => gate.reached, { timeout: 60_000 })
					.toEqual(new Set(["before/arun_untold", "before/arun_told", "after/arun_told"])),
			])
			expect(await state("untold")).toMatchObject({ session: cost, run: none, above: none })
			expect(await state("told")).toMatchObject({ session: cost, run: all, above: none })

			const { stage } = worker
			await worker.crash()
			await Promise.all(settling)
			gate.held.clear()
			worker = await start(stage)
			// Asking for a session's state wakes its object, as any request to it does.
			for (const name of ["untold", "told"]) {
				await expect
					.poll(() => state(name), { timeout: 60_000, interval: 500 })
					.toEqual({ session: cost, run: all, above: all, workspace: [cost] })
			}
		} finally {
			try {
				await worker.stop()
			} finally {
				gate.close()
			}
		}
	},
)
