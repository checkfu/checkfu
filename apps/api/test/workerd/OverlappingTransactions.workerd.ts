import { once } from "node:events"
import { createServer } from "node:http"
import { expect, it } from "vitest"
import { startAlchemyDev } from "./WorkerdStack.ts"

interface Ending {
	readonly committed: boolean
	readonly failure: string | null
}

it(
	"holds a second request until the first one's open transaction has rolled back, and keeps what the second commits",
	{ timeout: 600_000 },
	async ({ signal }) => {
		// The first transaction asks this server and waits in it until the test lets it go on.
		const waiting = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const holder = createServer((_, response) => {
			waiting.resolve()
			void release.promise.then(() => response.end("go on"))
		})
		holder.listen(0, "127.0.0.1")
		await once(holder, "listening")
		const address = holder.address()
		if (address === null || typeof address === "string") {
			throw new Error("The holding server did not bind a port.")
		}
		const unused = "http://127.0.0.1:1"
		const worker = await startAlchemyDev(unused, unused, undefined, {
			signal,
			fixture: {
				config: "apps/api/test/workerd/OverlappingTransactionsFixture.stack.ts",
				stack: "OverlappingTransactionsFixture",
				worker: "OverlappingTransactionsWorker",
			},
		})
		const call = async <A>(path: string): Promise<A> => {
			const response = await fetch(worker.baseUrl + path, { method: "POST", signal })
			const raw = await response.text()
			expect(response.status, raw).toBe(200)
			return JSON.parse(raw) as A
		}
		try {
			const hold = encodeURIComponent(`http://127.0.0.1:${address.port}/hold`)
			const first = call<Ending>(`/first?hold=${hold}`)
			// Read below; a failure before that is the test's own.
			first.catch(() => undefined)
			// The first transaction has written its delivery and is still open.
			await waiting.promise
			const second = call<Ending & { readonly began_while_first_open: boolean }>("/second")
			// workerd runs a storage transaction in `blockConcurrencyWhile`, which resets the object after 30 seconds.
			const waited = await Promise.race([
				second.then(
					() => "ended",
					() => "failed",
				),
				new Promise<string>((resolve) => {
					setTimeout(() => resolve("waiting"), 5000)
				}),
			])
			release.resolve()
			expect(waited).toBe("waiting")

			const rolledBack = await first
			expect(rolledBack.committed).toBe(false)
			expect(rolledBack.failure).toContain("fixture rollback")
			expect(await second).toEqual({
				began_while_first_open: false,
				committed: true,
				failure: null,
			})
			expect(await call("/deliveries")).toEqual({ listed: ["wdel_second"], first: false })

			// The delivery that was rolled back can be enqueued again.
			expect(await call("/again")).toEqual({ committed: true, failure: null })
			expect(await call("/deliveries")).toEqual({
				listed: ["wdel_first", "wdel_second"],
				first: true,
			})
		} finally {
			release.resolve()
			await worker.stop()
			holder.closeAllConnections()
			holder.close()
		}
	},
)
