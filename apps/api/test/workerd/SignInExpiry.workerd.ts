import { expect, it } from "vitest"
import { parseResponseJson, startAlchemyDev } from "./WorkerdStack.ts"

const UNUSED_UPSTREAM = "http://127.0.0.1:1"
// What the object holds for a sign-in that is still open. It holds nothing once the sign-in ended.
const OPEN = { expires_at: null, refresh: null }

it(
	"ends each open sign-in from the object's own alarm and sets it again for the one that remains",
	{ timeout: 300_000 },
	async ({ signal }) => {
		const worker = await startAlchemyDev(UNUSED_UPSTREAM, UNUSED_UPSTREAM, undefined, {
			signal,
			fixture: {
				config: "apps/api/test/workerd/SignInExpiryFixture.stack.ts",
				stack: "SignInExpiryFixture",
				worker: "SignInExpiryWorker",
			},
		})
		try {
			const call = async (method: "GET" | "POST", query: string) => {
				const path = `/sign-in?${query}`
				const response = await fetch(`${worker.baseUrl}${path}`, { method })
				const raw = await response.text()
				expect(response.status, raw).toBe(200)
				return parseResponseJson<unknown>(method, path, response.status, raw)
			}
			const read = (credential: string) => call("GET", `credential=${credential}`)
			const ended = (credential: string) =>
				expect.poll(() => read(credential), { interval: 500, timeout: 90_000 }).toBeNull()

			expect(await call("POST", "credential=first&seconds=20")).toMatchObject({ type: "redirect" })
			expect(await call("POST", "credential=later&seconds=50")).toMatchObject({ type: "redirect" })
			expect(await read("first")).toEqual(OPEN)
			expect(await read("later")).toEqual(OPEN)

			// No call from here on can end a sign-in: `read` only reads what the object holds.
			await ended("first")
			expect(await read("later")).toEqual(OPEN)
			await ended("later")
		} finally {
			await worker.stop()
		}
	},
)
