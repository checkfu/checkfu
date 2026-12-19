import { expect, it } from "vitest"
import { startAlchemyDev } from "./WorkerdStack.ts"

it(
	"turns a call to a method the object's code lacks into ObjectUpdating, as after a deploy",
	{ timeout: 240_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
			signal,
			fixture: {
				config: "apps/api/test/workerd/PlacementFixture.stack.ts",
				stack: "PlacementFixture",
				worker: "PlacementFixture",
			},
		})
		const call = async (method: string) => {
			const response = await fetch(`${worker.baseUrl}/${method}`, { signal })
			expect(response.status).toBe(200)
			return (await response.json()) as unknown
		}
		try {
			expect(await call("hello")).toEqual({ value: "hello" })
			expect(await call("helloFromTheNextRelease")).toEqual({
				defect: { _tag: "ObjectUpdating", method: "helloFromTheNextRelease" },
			})
		} finally {
			await worker.stop()
		}
	},
)
