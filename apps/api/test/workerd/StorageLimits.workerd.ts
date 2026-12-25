import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startAlchemyDev } from "./WorkerdStack.ts"

const unused = "http://127.0.0.1:1"
const start = (stage?: string) =>
	startAlchemyDev(unused, unused, stage, {
		fixture: {
			config: "apps/api/test/workerd/StorageLimitsFixture.stack.ts",
			stack: "StorageLimitsFixture",
			worker: "StorageLimitsWorker",
		},
	})

describe("what a Durable Object's own storage allows", () => {
	let worker: Awaited<ReturnType<typeof start>> | undefined
	const written = new Map<string, unknown>()
	const call = async (path: string) => {
		const response = await fetch(`${worker?.baseUrl}${path}`, {
			method: "POST",
			signal: AbortSignal.timeout(90_000),
		})
		const raw = await response.text()
		expect(response.status, raw).toBe(200)
		return JSON.parse(raw) as unknown
	}

	// Every case writes before the one kill and reads after it.
	beforeAll(async () => {
		worker = await start()
		for (const name of ["alarms", "transactions", "progress", "tree"]) {
			written.set(name, await call(`/${name}/write`))
		}
		const { stage } = worker
		await worker.crash()
		worker = await start(stage)
	}, 480_000)
	afterAll(() => worker?.stop(), 60_000)

	it("rolls back only the failed part of a transaction within a transaction", async () => {
		expect(written.get("transactions")).toEqual({ inner: true, outer: true })
		expect(await call("/transactions/read")).toEqual(["a-before", "c-second", "d-after", "f-later"])
	})

	it("runs a job scheduled while the alarm runs, and leaves the alarm of another object alone", async () => {
		await call("/alarms/start")
		await expect
			.poll(() => call("/alarms/busy"), { timeout: 30_000 })
			.toEqual({ ran: ["first", "second"], alarm: null })
		expect(written.get("alarms")).toBeTypeOf("number")
		expect(await call("/alarms/waiting")).toEqual({ ran: [], alarm: written.get("alarms") })
	}, 60_000)

	it("keeps a run's progress that is too large for one value, and erases all of it", async () => {
		expect(written.get("progress")).toEqual({ refusedInOneValue: true, kept: true })
		expect(await call("/progress/read")).toEqual({ kept: true, erased: "{}" })
	}, 120_000)

	it("stores a tree of 20,000 files and looks up more blobs than one statement may bind", async () => {
		expect(written.get("tree")).toEqual({
			refusedInOneStatement: true,
			missing: ["0".repeat(64)],
		})
		expect(await call("/tree/read")).toEqual({
			entries: 20_000,
			inOrder: true,
			file: "blob 145",
		})
	}, 120_000)

	it("finds a name by all of its 256 characters in every list with a text filter", async () => {
		expect(await call("/lists/search")).toEqual({
			length: 256,
			workspaces: ["found"],
			environments: ["found"],
			memoryStores: ["found"],
			agents: ["found"],
			files: ["found"],
			artifacts: ["found"],
			listedAutomations: ["found"],
			listedSessions: ["found"],
			listedFiles: ["found"],
		})
	})

	it("starts turns while more claims are pending than one statement may bind", async () => {
		expect(await call("/claims/start")).toEqual({ started: 149, refused: 1 })
	})

	it("filters events by more types than one statement may bind", async () => {
		expect(await call("/events/filter")).toEqual(["answered"])
	})
})
