import { expect, it } from "vitest"
import { startGitHubEmulator } from "./GitHubEmulator.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

it(
	"runs a catalog poll through the native Vault worker and honors revocation",
	{
		timeout: 600_000,
		tags: ["acceptance"],
	},
	async ({ signal }) => {
		const seen: Array<{ url: string; authorization: string | null }> = []
		const github = await startGitHubEmulator((request) => {
			const target = request.headers.get("x-fixture-provider-url")
			if (target !== null) {
				seen.push({ url: target, authorization: request.headers.get("authorization") })
			}
		})
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			await github.openIssue("Already present at setup.")
			worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
				oauthProviderUrl: github.baseUrl,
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
				createResource("/v1/agents", { name: "Catalog issue reader", model: TEST_MODEL }),
				createResource("/v1/environments", { name: "Catalog issue workspace" }),
				createResource("/v1/vaults", { display_name: "Catalog issue credentials" }),
			])
			const credential = await createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token: github.token,
					scope: { match: "prefix", targets: [`https://api.github.com${github.repositoryPath}/`] },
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
					inputs: { owner: github.owner, repo: github.name },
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
			const first = await github.openIssue("A new issue", github.token)
			const second = await github.openIssue("A second issue", "A second update.")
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
							{ id: String(first.id), payload: { body: "[redacted]" } },
							{ id: String(second.id), payload: { body: "A second update." } },
						],
					},
				},
			})
			expect(seen).toHaveLength(2)
			for (const { url, authorization } of seen) {
				const target = new URL(url)
				expect(target.origin + target.pathname).toBe(
					`https://api.github.com${github.repositoryPath}/issues`,
				)
				expect(target.searchParams.get("per_page")).toBe("50")
				expect(authorization).toBe(`Bearer ${github.token}`)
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
			await github.close()
		}
	},
)
