import { createServer } from "node:http"
import { expect, it } from "vitest"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

it(
	"runs a catalog poll through the native Vault worker and honors revocation",
	{
		timeout: 600_000,
		tags: ["acceptance"],
	},
	async ({ signal }) => {
		const fixtureToken = "catalog_poll_fixture"
		const seen: Array<{ url: string; authorization?: string }> = []
		const vendor = createServer((request, response) => {
			const target = request.headers["x-fixture-provider-url"]
			if (typeof target !== "string") {
				response.writeHead(400).end()
				return
			}
			seen.push({
				url: target,
				...(request.headers.authorization === undefined
					? {}
					: { authorization: request.headers.authorization }),
			})
			const now = new Date().toISOString()
			const items =
				seen.length === 1
					? [{ id: 41, updated_at: now, body: "Already present at setup." }]
					: [
							{ id: 42, updated_at: now, body: fixtureToken },
							{ id: 43, updated_at: now, body: "A second update." },
						]
			response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(items))
		})
		await new Promise<void>((listening) => {
			vendor.listen(0, "127.0.0.1", listening)
		})
		const address = vendor.address()
		if (address === null || typeof address === "string") {
			throw new Error("Catalog fixture did not bind a TCP port.")
		}
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: "https://api.github.com",
				waitForApply: true,
				signal,
				fixture: {
					config: "apps/api/test/workerd/CatalogPollingFixture.stack.ts",
					stack: "CatalogPollingFixture",
					worker: "ApiWorker",
				},
			})
			const { apiJson, createResource } = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, environment, vault] = await Promise.all([
				createResource("/v1/agents", { name: "Catalog issue reader", model: "gpt-4o-mini" }),
				createResource("/v1/environments", { name: "Catalog issue workspace" }),
				createResource("/v1/vaults", { display_name: "Catalog issue credentials" }),
			])
			const credential = await createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token: fixtureToken,
					scope: { match: "prefix", targets: ["https://api.github.com/repos/fixture/sample/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const automation = await createResource("/v1/automations", {
				name: "Catalog issue polling",
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "Check issue updates." }] },
				],
				start: "done",
				nodes: { done: { type: "end", result: "Read issue updates." } },
				polling: {
					kind: "catalog",
					source: "github",
					poll: "updated_issues",
					inputs: { owner: "fixture", repo: "sample" },
					every_seconds: 60,
					credential: { vault_id: vault.id, credential_id: credential.id },
				},
			})
			const path = `/v1/automations/${automation.id}`
			const history = () =>
				apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(`${path}/runs`, {
					signal,
				})
			await expect.poll(() => seen.length, { timeout: 90_000 }).toBe(1)
			expect((await history()).body.data).toEqual([])
			await expect.poll(history, { timeout: 90_000 }).toMatchObject({
				status: 200,
				body: {
					data: [{ status: "succeeded", trigger: { type: "poll" }, result: "Read issue updates." }],
				},
			})
			const [run] = (await history()).body.data
			expect(await apiJson(`/v1/automation_runs/${run?.id}/delivery`, { signal })).toMatchObject({
				status: 200,
				body: {
					body: {
						items: [
							{ id: "42", payload: { body: "[redacted]" } },
							{ id: "43", payload: { body: "A second update." } },
						],
					},
				},
			})
			expect(seen).toHaveLength(2)
			for (const { url, authorization } of seen) {
				const target = new URL(url)
				expect(target.origin + target.pathname).toBe(
					"https://api.github.com/repos/fixture/sample/issues",
				)
				expect(target.searchParams.get("per_page")).toBe("50")
				expect(authorization).toBe(`Bearer ${fixtureToken}`)
			}
			const removed = await apiJson(`/v1/vaults/${vault.id}/credentials/${credential.id}`, {
				method: "DELETE",
				signal,
			})
			expect(removed.status).toBe(200)
			await expect
				.poll(() => apiJson(path, { signal }), { timeout: 90_000 })
				.toMatchObject({
					status: 200,
					body: {
						run_count: 1,
						last_poll: { problem: "The catalog poll could not read a valid page." },
					},
				})
			expect(seen).toHaveLength(2)
		} finally {
			await worker?.stop()
			await new Promise<void>((closed) => {
				vendor.close(() => closed())
			})
		}
	},
)
