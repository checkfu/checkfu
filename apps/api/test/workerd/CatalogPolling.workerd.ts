import { actionDocument } from "@checkfu/integrations/api"
import { signStandardWebhook } from "@checkfu/integrations/webhooks"
import type { AutomationRunResource } from "@checkfu/sdk/Api"
import { OpenApiOperation } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { importOpenApi } from "../../src/OpenApi/OpenApiImport.ts"
import { startGitHubEmulator } from "./GitHubEmulator.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"

const settled = (run: typeof AutomationRunResource.Encoded) =>
	!["queued", "running", "waiting"].includes(run.status)
const decodeDeliveryReceipt = Schema.decodeUnknownSync(Schema.Struct({ run_id: Schema.String }))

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
				createResource("/v1/agents", { name: "Catalog issue reader", model: "gpt-4o-mini" }),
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

it(
	"runs a catalog-projected write action from a signed webhook with zero Preview egress, one write across duplicate delivery and Worker restart, and zero egress after revocation",
	{
		timeout: 600_000,
		tags: ["acceptance"],
	},
	async ({ signal }) => {
		const document = actionDocument("github", {}, { action: "create_issue" })
		if (document === null) {
			throw new Error("Expected catalog action document for github.create_issue.")
		}
		const compiled = await Effect.runPromise(importOpenApi(document))
		const operation = compiled.operations.find((item) => item.name === "create_issue")
		if (operation === undefined || compiled.base_url === undefined) {
			throw new Error("Expected compiled github.create_issue OpenAPI operation and base URL.")
		}
		const seen: Array<{ method: string; url: string; authorization: string | null }> = []
		const github = await startGitHubEmulator((request) => {
			const target = request.headers.get("x-fixture-provider-url")
			if (target !== null) {
				seen.push({
					method: request.method,
					url: target,
					authorization: request.headers.get("authorization"),
				})
			}
		})
		const start = (stage?: string) =>
			startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", stage, {
				oauthProviderUrl: github.baseUrl,
				oauthProviderOrigin: "https://api.github.com",
				waitForApply: true,
				signal,
				fixture: {
					config: "apps/api/test/workerd/CatalogConnectionFixture.stack.ts",
					stack: "CatalogConnectionFixture",
					worker: "ApiWorker",
				},
			})
		let worker: Awaited<ReturnType<typeof start>> | undefined
		try {
			worker = await start()
			const { apiJson, createResource, pollResourceReady } = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const vault = await createResource("/v1/vaults", {
				display_name: "Catalog write credentials",
			})
			const credential = await createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token: github.token,
					scope: { match: "prefix", targets: [`https://api.github.com${github.repositoryPath}/`] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const graph = {
				start: "create",
				nodes: {
					create: {
						type: "tool" as const,
						vault_id: vault.id,
						credential_id: credential.id,
						target: {
							type: "openapi" as const,
							url: compiled.base_url,
							operation: Schema.encodeSync(OpenApiOperation)(operation),
						},
						arguments: {
							path: { owner: github.owner, repo: github.name },
							body: { title: "{{trigger.body.title}}", body: "{{trigger.body.body}}" },
						},
						then: { out: "saved", error: "blocked" },
					},
					saved: { type: "end" as const, result: "Created {{nodes.create.output.body.title}}" },
					blocked: { type: "end" as const, result: "Blocked" },
				},
			}

			// 1. Zero Preview egress (both full Preview and single-step Preview)
			const fullPreview = await apiJson("/v1/automations/test", {
				method: "POST",
				body: {
					...graph,
					trigger: { body: { title: "Preview only", body: "Never sent" } },
				},
				signal,
			})
			expect(fullPreview, JSON.stringify(fullPreview)).toMatchObject({
				status: 200,
				body: { verdict: "waiting" },
			})
			const stepPreview = await apiJson("/v1/automations/test", {
				method: "POST",
				body: {
					...graph,
					trigger: { body: { title: "Preview only", body: "Never sent" } },
					step: { node: "create" },
				},
				signal,
			})
			expect(stepPreview, JSON.stringify(stepPreview)).toMatchObject({
				status: 200,
				body: {
					verdict: "waiting",
					http_request: {
						method: "POST",
						url: `https://api.github.com${github.repositoryPath}/issues`,
					},
				},
			})
			expect(JSON.stringify(stepPreview.body)).not.toContain(github.token)
			expect(seen).toEqual([])
			expect(await github.issues()).toEqual([])

			// 2. Save automation + signed inbound webhook binding
			const automation = await createResource("/v1/automations", {
				name: "Catalog GitHub issue writer",
				...graph,
			})
			const binding = await apiJson<{
				readonly id: string
				readonly path: string
				readonly signing_secret: string
			}>("/v1/inbound_bindings", {
				method: "POST",
				body: { type: "webhook", automation_id: automation.id },
				signal,
			})
			expect(binding.status, JSON.stringify(binding.body)).toBe(201)

			const deliver = async (deliveryId: string, title: string, body: string) => {
				const raw = JSON.stringify({ title, body })
				const timestampSeconds = Math.floor(Date.now() / 1000)
				const signature = await signStandardWebhook({
					id: deliveryId,
					timestampSeconds,
					payload: raw,
					secrets: binding.body.signing_secret,
				})
				const response = await fetch(`${worker?.baseUrl ?? ""}${binding.body.path}`, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"webhook-id": deliveryId,
						"webhook-timestamp": String(timestampSeconds),
						"webhook-signature": signature,
					},
					body: raw,
					signal,
				})
				return { status: response.status, body: decodeDeliveryReceipt(await response.json()) }
			}

			// 3. Duplicate signed delivery -> one outbound write + one workflow run
			const firstDeliveryId = `msg_catalog_${crypto.randomUUID()}`
			const first = await deliver(firstDeliveryId, "Catalog write once", "From signed webhook")
			const duplicate = await deliver(firstDeliveryId, "Catalog write once", "From signed webhook")
			expect(first.status, JSON.stringify(first)).toBe(200)
			expect(duplicate.status, JSON.stringify(duplicate)).toBe(200)
			expect(duplicate.body.run_id).toBe(first.body.run_id)

			const run = await pollResourceReady<typeof AutomationRunResource.Encoded>(
				`/v1/automation_runs/${first.body.run_id}`,
				settled,
				30_000,
				signal,
			)
			expect(run).toMatchObject({
				status: "succeeded",
				result: "Created Catalog write once",
				steps: [{ node: "create", exit: "out" }, { node: "saved" }],
			})
			expect(JSON.stringify(run)).not.toContain(github.token)
			expect(seen).toEqual([
				{
					method: "POST",
					url: `https://api.github.com${github.repositoryPath}/issues`,
					authorization: `Bearer ${github.token}`,
				},
			])
			expect(await github.issues()).toMatchObject([{ title: "Catalog write once" }])

			// 4. Crash & restart Worker -> replaying same delivery produces zero additional writes
			const stage = worker.stage
			await worker.crash()
			worker = await start(stage)
			const afterRestart = await deliver(
				firstDeliveryId,
				"Catalog write once",
				"From signed webhook",
			)
			expect(afterRestart.status, JSON.stringify(afterRestart)).toBe(200)
			expect(afterRestart.body.run_id).toBe(first.body.run_id)
			expect(seen).toHaveLength(1)
			expect(await github.issues()).toHaveLength(1)

			// 5. Revoke Vault credential -> zero egress on subsequent signed delivery
			const removed = await apiJson(`/v1/vaults/${vault.id}/credentials/${credential.id}`, {
				method: "DELETE",
				signal,
			})
			expect(removed.status).toBe(200)
			const secondDelivery = await deliver(
				`msg_catalog_${crypto.randomUUID()}`,
				"Must not be sent",
				"After revocation",
			)
			expect(secondDelivery.status, JSON.stringify(secondDelivery)).toBe(200)
			expect(secondDelivery.body.run_id).not.toBe(first.body.run_id)
			const revokedRun = await pollResourceReady<typeof AutomationRunResource.Encoded>(
				`/v1/automation_runs/${secondDelivery.body.run_id}`,
				settled,
				30_000,
				signal,
			)
			expect(revokedRun).toMatchObject({
				status: "succeeded",
				result: "Blocked",
				steps: [
					{ node: "create", exit: "error", error: { type: "tool_credential_unavailable" } },
					{ node: "blocked" },
				],
			})
			expect(seen).toHaveLength(1)
			expect(await github.issues()).toHaveLength(1)
		} finally {
			await worker?.stop()
			await github.close()
		}
	},
)
