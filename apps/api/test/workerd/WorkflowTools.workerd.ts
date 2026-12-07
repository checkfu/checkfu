import { MAX_AUTOMATION_HTTP_OUTPUT_BYTES } from "@checkfu/sdk/Schemas"
import type { AutomationRunQueued, AutomationRunResource } from "@checkfu/sdk/Api"
import { expect, it } from "vitest"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"

it(
	"runs a scoped MCP step and keeps its credential out of workflow results",
	{ timeout: 300_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const token = `workflow-tool-${crypto.randomUUID()}`
		const origin = "https://tools.example.com"
		const fetched: Array<{ url: string; token: string | undefined }> = []
		const releaseHttp = Promise.withResolvers<void>()
		const upstream = await startFakeMcpServer([token], {
			stateful: true,
			get: async (url, token) => {
				if (url !== `${origin}/large-http` && url !== `${origin}/large-openapi`) {
					return undefined
				}
				fetched.push({ url, token })
				if (url === `${origin}/large-http`) {
					await releaseHttp.promise
				}
				return "é".repeat(MAX_AUTOMATION_HTTP_OUTPUT_BYTES) + token
			},
		})
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(upstream.url, upstream.url, undefined, {
				oauthProviderUrl: upstream.url,
				signal,
				fixture: {
					config: "apps/api/test/workerd/WorkflowToolFixture.stack.ts",
					stack: "WorkflowToolFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const agent = await api.createResource("/v1/agents", {
				name: "Tool fixture",
				model: "gpt-4o-mini",
			})
			const environment = await api.createResource("/v1/environments", { name: "Tool workspace" })
			const vault = await api.createResource("/v1/vaults", { display_name: "Tool credentials" })
			const toolUrl = `${origin}/mcp`
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				display_name: "Tools bearer token",
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: [`${origin}/`] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			})
			const base = {
				type: "tool" as const,
				vault_id: vault.id,
				credential_id: credential.id,
				then: { error: null, out: null },
			}
			const graph = {
				start: "echo",
				nodes: {
					echo: {
						...base,
						target: { type: "mcp", url: toolUrl, name: "echo" },
						arguments: { text: "{{trigger.body.text}}" },
						then: { ...base.then, out: "leak" },
					},
					leak: {
						...base,
						target: { type: "mcp", url: toolUrl, name: "leak" },
						arguments: {},
						then: { ...base.then, out: "large_http" },
					},
					large_http: {
						type: "http",
						method: "GET",
						url: `${origin}/large-http`,
						credential: { vault_id: vault.id, credential_id: credential.id },
						then: { error: "large_openapi", out: null },
					},
					large_openapi: {
						...base,
						target: {
							type: "openapi",
							url: origin,
							operation: {
								name: "readLarge",
								description: "Read the response boundary.",
								method: "get",
								path: "/large-openapi",
								parameters: [],
								input_schema: {},
							},
						},
						arguments: {},
						then: { error: "finish", out: null },
					},
					finish: { type: "end", result: "{{nodes.echo.output.0.text}}" },
				},
			}
			const preview = await api.apiJson("/v1/automations/test", {
				method: "POST",
				body: { ...graph, trigger: { body: { text: "hello" } } },
			})
			expect(preview).toMatchObject({ status: 200, body: { verdict: "waiting" } })
			expect(upstream.calls).toEqual([])
			const check = await api.apiJson("/v1/automations/test_tools", {
				method: "POST",
				body: {
					start: "echo",
					nodes: {
						echo: { ...graph.nodes.echo, then: { ...base.then, out: "missing" } },
						missing: {
							type: "each",
							items: "{{trigger.body.items}}",
							do: {
								type: "tool",
								vault_id: vault.id,
								credential_id: credential.id,
								target: { type: "mcp", url: toolUrl, name: "never_registered" },
								arguments: {},
							},
							then: { out: "wrong_address", error: null },
						},
						wrong_address: {
							...graph.nodes.echo,
							target: { type: "mcp", url: "https://other-tools.example.com/another", name: "echo" },
							then: { ...base.then, out: "finish" },
						},
						finish: graph.nodes.finish,
					},
				},
			})
			expect(check, JSON.stringify(check)).toMatchObject({ status: 200 })
			expect(check.body).toEqual({
				checked: 3,
				problems: [
					{ node: "missing", problem: "The selected MCP tool is unavailable." },
					{
						node: "wrong_address",
						problem: "The MCP tool list could not be read with this credential.",
					},
				],
			})
			expect(JSON.stringify(check)).not.toContain(token)
			expect(upstream.lists).toEqual([token])
			expect(upstream.calls).toEqual([])
			const created = await api.apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				headers: { "idempotency-key": "workflow-tool" },
				body: {
					...graph,
					name: "MCP workflow",
					agent: agent.id,
					environment_id: environment.id,
					initial_events: [
						{ type: "user.message", content: [{ type: "text", text: "Run tools." }] },
					],
				},
			})
			expect(created.status, JSON.stringify(created.body)).toBe(201)
			const automation = await api.pollResourceReady<{ readonly id: string }>(
				`/v1/automations/${created.body.id}`,
			)
			const queued = await api.apiJson<{ readonly id: string; readonly run: number }>(
				`/v1/automations/${automation.id}/run_with_input`,
				{
					method: "POST",
					body: { input: { text: "hello" } },
				},
			)
			expect(queued.status).toBe(201)
			await expect
				.poll(() => fetched.map(({ url }) => url), { timeout: 20_000 })
				.toEqual([`${origin}/large-http`])
			const history = `/v1/automations/${automation.id}/runs`
			const detail = `/v1/automation_runs/${queued.body.id}`
			const expected = { id: queued.body.id, status: "running" }
			const listed = await api.apiJson<{
				data: ReadonlyArray<typeof AutomationRunResource.Encoded>
			}>(`${history}?status=running`, { signal })
			expect(listed).toMatchObject({ status: 200, body: { data: [expected] } })
			const readSignal = AbortSignal.any([signal, AbortSignal.timeout(3500)])
			const details = await Promise.all([
				api.apiJson(detail, { signal: readSignal }),
				api.apiJson(`${history}/${queued.body.run}`, { signal: readSignal }),
			])
			for (const snapshot of details) {
				expect(snapshot).toMatchObject({
					status: 200,
					body: { ...expected, steps: [{ node: "echo" }, { node: "leak" }] },
				})
				expect(JSON.stringify(snapshot)).not.toContain(token)
			}
			releaseHttp.resolve()
			const run = await api.pollResourceReady<typeof AutomationRunResource.Encoded>(
				detail,
				(resource) => {
					expect(JSON.stringify(resource)).not.toContain(token)
					return !["queued", "running", "waiting"].includes(resource.status)
				},
				30_000,
				signal,
			)
			expect(run).toMatchObject({
				status: "succeeded",
				result: "echo:hello",
				session_id: null,
			})
			expect(
				run.steps
					?.filter(({ node }) => node === "large_http" || node === "large_openapi")
					.map(({ node, exit, error }) => ({ node, exit, error: error?.type })),
			).toEqual([
				{ node: "large_http", exit: "error", error: "http_result_too_large" },
				{ node: "large_openapi", exit: "error", error: "tool_result_too_large" },
			])
			expect(fetched).toEqual([
				{ url: `${origin}/large-http`, token },
				{ url: `${origin}/large-openapi`, token },
			])
			expect(upstream.calls).toMatchObject([
				{ tool: "echo", arguments: { text: "hello" }, token },
				{ tool: "leak", arguments: {}, token },
			])

			const archived = await api.apiJson(
				`/v1/vaults/${vault.id}/credentials/${credential.id}/archive`,
				{
					method: "POST",
				},
			)
			expect(archived).toMatchObject({ status: 200 })
			const listsBefore = upstream.lists.length
			const refused = await api.apiJson<{ readonly id: string }>(
				`/v1/automations/${automation.id}/run_with_input`,
				{ method: "POST", body: { input: { text: "later" } } },
			)
			expect(refused.status).toBe(201)
			const refusedRun = await api.pollResourceReady<typeof AutomationRunResource.Encoded>(
				`/v1/automation_runs/${refused.body.id}`,
				(resource) => !["queued", "running", "waiting"].includes(resource.status),
				30_000,
				signal,
			)
			expect(refusedRun.steps).toMatchObject([
				{ node: "echo", exit: "error", error: { type: "tool_credential_unavailable" } },
			])
			expect(upstream.calls).toHaveLength(2)
			expect(upstream.lists).toHaveLength(listsBefore)
		} finally {
			releaseHttp.resolve()
			await worker?.stop()
			await upstream.close()
		}
	},
)

it(
	"does not repeat an MCP write after the Worker crashes before its reply",
	{ timeout: 540_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const token = `workflow-write-${crypto.randomUUID()}`
		const origin = "https://tools.example.com"
		const release = Promise.withResolvers<void>()
		const writes: Array<string> = []
		const upstream = await startFakeMcpServer([token], {
			stateful: true,
			createIssue: async (title) => {
				const issue = writes.push(title)
				if (issue === 1) {
					await release.promise
				}
				return issue
			},
		})
		const start = (stage?: string) =>
			startAlchemyDev(upstream.url, upstream.url, stage, {
				oauthProviderUrl: upstream.url,
				signal,
				waitForApply: true,
				fixture: {
					config: "apps/api/test/workerd/WorkflowToolFixture.stack.ts",
					stack: "WorkflowToolFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
		let worker: Awaited<ReturnType<typeof start>> | undefined
		try {
			worker = await start()
			const api = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "Connector fixture", model: "gpt-4o-mini" }),
				api.createResource("/v1/environments", { name: "Connector workspace" }),
				api.createResource("/v1/vaults", { display_name: "Connector credentials" }),
			])
			const toolUrl = `${origin}/mcp`
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				display_name: "Issue writer",
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: [toolUrl] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			})
			const saved = await api.apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				headers: { "idempotency-key": crypto.randomUUID() },
				body: {
					name: "Record one issue",
					agent: agent.id,
					environment_id: environment.id,
					initial_events: [userMessage("Record the issue.")],
					start: "write",
					nodes: {
						write: {
							type: "tool",
							vault_id: vault.id,
							credential_id: credential.id,
							target: { type: "mcp", url: toolUrl, name: "create_issue" },
							arguments: { title: "{{trigger.body.title}}" },
							then: { out: "saved", error: "review" },
						},
						saved: { type: "end", result: "{{nodes.write.output.0.text}}" },
						review: { type: "end", result: "Check the issue tracker" },
					},
				},
			})
			expect(saved.status, JSON.stringify(saved.body)).toBe(201)
			await api.pollResourceReady(`/v1/automations/${saved.body.id}`, undefined, 15_000, signal)
			const run = async (title: string) => {
				const receipt = await api.apiJson<AutomationRunQueued>(
					`/v1/automations/${saved.body.id}/run_with_input`,
					{
						method: "POST",
						headers: { "idempotency-key": crypto.randomUUID() },
						body: { input: { title } },
						signal,
					},
				)
				expect(receipt.status, JSON.stringify(receipt.body)).toBe(201)
				return receipt.body.id
			}
			const read = (id: string) =>
				api.pollResourceReady<typeof AutomationRunResource.Encoded>(
					`/v1/automation_runs/${id}`,
					(resource) => !["queued", "running", "waiting"].includes(resource.status),
					30_000,
					signal,
				)

			const interrupted = await run("Original issue")
			await expect.poll(() => writes, { timeout: 20_000 }).toEqual(["Original issue"])
			const stage = worker.stage
			await worker.crash()
			release.resolve()
			worker = await start(stage)

			const recovered = await read(interrupted)
			expect(writes).toEqual(["Original issue"])
			expect(recovered).toMatchObject({
				id: interrupted,
				status: "succeeded",
				result: "Check the issue tracker",
				steps: [
					{ node: "write", exit: "error", error: { type: "tool_outcome_unconfirmed" } },
					{ node: "review" },
				],
			})
			expect(JSON.stringify(recovered)).not.toContain(token)

			const fresh = await run("New issue")
			expect(fresh).not.toBe(interrupted)
			expect(await read(fresh)).toMatchObject({
				id: fresh,
				status: "succeeded",
				result: "Issue 2 created",
			})
			expect(writes).toEqual(["Original issue", "New issue"])
			expect(upstream.calls).toMatchObject([
				{ tool: "create_issue", arguments: { title: "Original issue" }, token },
				{ tool: "create_issue", arguments: { title: "New issue" }, token },
			])
		} finally {
			release.resolve()
			await worker?.stop()
			await upstream.close()
		}
	},
)
