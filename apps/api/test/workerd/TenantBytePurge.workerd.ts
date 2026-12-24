import { expect, it } from "vitest"
import {
	AUTH_HEADERS,
	apiAt,
	artifactBucketName,
	localR2,
	sha256Hex,
	startAlchemyDev,
	stripAnsi,
} from "./WorkerdStack.ts"

it(
	"purges the bytes of a File and an Artifact from the Tenant Worker when the API did not",
	{ timeout: 480_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const logs: Array<string> = []
		const unusedProvider = "http://127.0.0.1:1"
		const worker = await startAlchemyDev(unusedProvider, unusedProvider, undefined, {
			signal,
			logs,
			waitForApply: true,
			fixture: {
				config: "apps/api/test/workerd/ApiRoles.stack.ts",
				stack: "ApiRoles",
				worker: "ApiRoleCaller",
				harness: true,
			},
		})
		const { apiJson } = apiAt(() => worker.baseUrl)
		try {
			const content = "purge me"
			const uploaded = await fetch(`${worker.baseUrl}/v1/files?filename=purged.txt`, {
				method: "POST",
				headers: { ...AUTH_HEADERS, "content-type": "text/plain" },
				body: content,
			})
			expect(uploaded.status, await uploaded.clone().text()).toBe(201)
			const file = (await uploaded.json()) as { readonly id: string }
			const artifact = await apiJson<{ readonly id: string }>("/v1/artifacts", {
				method: "POST",
				body: { name: "Purged", files: [{ path: "purged.txt", content }] },
			})
			expect(artifact.status, JSON.stringify(artifact.body)).toBe(201)

			const api = stripAnsi(logs.join("")).match(/\[ApiWorker\] ready at (http:\/\/[^\s]+)/u)?.[1]
			if (api === undefined) {
				throw new Error("The API Worker did not become ready.")
			}
			const bucket = artifactBucketName(worker.stage, "ApiRoles")
			const stored = () =>
				Promise.all(
					[
						`files/default/${file.id}/content`,
						`artifacts/default/${artifact.body.id}/blobs/${sha256Hex(content)}`,
					].map(async (key) => (await localR2(api, "GET", bucket, key)).status),
				)
			expect(await stored()).toEqual([200, 200])

			const deleted = await fetch(
				`${worker.baseUrl}/tenant-delete?file=${file.id}&artifact=${artifact.body.id}`,
				{ method: "POST" },
			)
			expect(await deleted.json()).toEqual({ file: "deleted", artifact: "deleted" })
			await expect.poll(stored, { timeout: 60_000, interval: 500 }).toEqual([404, 404])
		} finally {
			await worker.stop()
		}
	},
)
