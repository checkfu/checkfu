import { Effect, Fiber } from "effect"
import { afterEach, expect, it, vi } from "vitest"
import { firingLabel, localTimezone } from "../src/automation-firing-label.ts"
import { workflowApi } from "../src/workflow-api.ts"

afterEach(() => {
	vi.unstubAllGlobals()
})

const decision = () => workflowApi.resolveApproval("run1", "review", "approved", 2, "branch1")
const failed = () => Response.json({ message: "lost" }, { status: 503 })
const pending = () => Response.json({ status: "waiting", steps: [], branch_steps: { steps: [] } })

it.each(["submit", "read", "pause"])("stops after interruption during %s", async (phase) => {
	const held = Promise.withResolvers<Response>()
	const reached = Promise.withResolvers<void>()
	const requests: Array<RequestInit> = []
	vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
		requests.push(init)
		expect(path).toContain("run1")
		if (requests.length === (phase === "submit" ? 1 : 2)) {
			reached.resolve()
			if (phase !== "pause") {
				return held.promise
			}
		}
		return Promise.resolve(requests.length === 2 && phase !== "pause" ? pending() : failed())
	})
	const fiber = Effect.runFork(decision())
	await reached.promise
	if (phase === "pause") {
		await Effect.runPromise(Effect.sleep(20))
	}
	await Effect.runPromise(Fiber.interrupt(fiber))
	held.resolve(phase === "submit" ? failed() : pending())
	await Effect.runPromise(Effect.sleep(300))
	expect(requests.map((r) => r.method)).toEqual(phase === "submit" ? ["POST"] : ["POST", "GET"])
	if (phase !== "pause") {
		expect(requests.at(-1)?.signal?.aborted).toBe(true)
	}
})

it.each(["approved", "declined"])("checks the recorded %s decision before replay", async (exit) => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(failed())
		.mockResolvedValueOnce(
			Response.json({
				status: "waiting",
				steps: [],
				branch_steps: { steps: [{ node: "review", type: "approve", visit: 2, exit }] },
			}),
		)
	vi.stubGlobal("fetch", fetch)
	expect(await Effect.runPromise(Effect.isSuccess(decision()))).toBe(exit === "approved")
	expect(fetch).toHaveBeenCalledTimes(2)
	expect(fetch).toHaveBeenNthCalledWith(
		2,
		expect.stringContaining("branch_id=branch1"),
		expect.objectContaining({ method: "GET" }),
	)
})

it("replays only once for the same pending visit", async () => {
	const requests: Array<RequestInit> = []
	vi.stubGlobal("fetch", (_path: string, init: RequestInit) => {
		requests.push(init)
		return Promise.resolve(init.method === "GET" ? pending() : failed())
	})
	await expect(Effect.runPromise(decision())).rejects.toMatchObject({ cause: { status: 503 } })
	expect(requests.map((r) => r.method)).toEqual(["POST", "GET", "POST", "GET", "GET"])
	expect(requests[0]?.body).toBe(
		JSON.stringify({ node: "review", resolution: "approved", visit: 2, branch_id: "branch1" }),
	)
	expect(requests[2]?.body).toBe(requests[0]?.body)
})

it("returns a client error immediately", async () => {
	const fetch = vi.fn().mockResolvedValue(Response.json({}, { status: 409 }))
	vi.stubGlobal("fetch", fetch)
	await expect(Effect.runPromise(decision())).rejects.toMatchObject({ cause: { status: 409 } })
	expect(fetch).toHaveBeenCalledTimes(1)
})

it("aborts a slow read and preserves the submit error", async () => {
	const aborted = vi.fn()
	vi.stubGlobal("fetch", (_path: string, init: RequestInit) => {
		if (init.method === "POST") {
			return Promise.resolve(failed())
		}
		return new Promise<Response>((_, reject) => {
			init.signal?.addEventListener("abort", () => {
				aborted()
				reject(new Error("cancelled"))
			})
		})
	})
	await expect(Effect.runPromise(decision())).rejects.toMatchObject({ cause: { status: 503 } })
	expect(aborted).toHaveBeenCalledOnce()
}, 15_000)

it("shows the times of a refused answer as the rest of the Dashboard does", async () => {
	const at = "2026-12-26T10:02:28.898Z"
	vi.stubGlobal("fetch", () =>
		Promise.resolve(
			Response.json(
				{ error: { message: `The approval at step ask expired at ${at}. The run has finished.` } },
				{ status: 409 },
			),
		),
	)
	expect(await Effect.runPromise(Effect.flip(decision()))).toMatchObject({
		cause: {
			status: 409,
			message: `The approval at step ask expired at ${firingLabel(at, localTimezone())}. The run has finished.`,
		},
	})
})
