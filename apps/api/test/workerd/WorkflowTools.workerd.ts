import {
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
	MAX_AUTOMATION_SCRIPT_TOOL_OUTPUT_BYTES,
} from "@checkfu/sdk/Schemas"
import type { AutomationRunQueued, AutomationRunResource } from "@checkfu/sdk/Api"
import { once } from "node:events"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { installCodingClients } from "./CodingClients.ts"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import { historyMessages, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

it(
	"runs a scoped MCP step and keeps its credential out of workflow results",
	{ timeout: 900_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const token = `workflow-tool-${crypto.randomUUID()}`
		const origin = "https://tools.example.com"
		const fetched: Array<{ url: string; token: string | undefined }> = []
		const retries = new Map<string, number>()
		const largeReport = "catalog".repeat(15 * 1024)
		const releaseHttp = Promise.withResolvers<void>()
		const concurrentReads = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
		let failureReads = 0
		let oversizedScriptResponse = false
		const upstream = await startFakeMcpServer([token], {
			stateful: true,
			readIssue: async (id) => {
				if (id === "large-report") {
					return largeReport
				}
				if (id === "ci-failure") {
					await concurrentReads[failureReads++]?.promise
					return "42"
				}
				return undefined
			},
			get: async (url, token) => {
				if (url.startsWith(`${origin}/retry-`)) {
					const count = (retries.get(url) ?? 0) + 1
					retries.set(url, count)
					return count === 1 ? { status: 503, body: "Recovering" } : "Ready"
				}
				if (url === `${origin}/script-openapi`) {
					return (
						"é".repeat(oversizedScriptResponse ? MAX_AUTOMATION_SCRIPT_TOOL_OUTPUT_BYTES : 4096) +
						token
					)
				}
				if (url !== `${origin}/large-http` && url !== `${origin}/large-openapi`) {
					return undefined
				}
				fetched.push({ url, token })
				if (url === `${origin}/large-http`) {
					await releaseHttp.promise
				}
				return "é".repeat(MAX_AUTOMATION_STORED_OUTPUT_BYTES / 2) + token
			},
		})
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(upstream.url, upstream.url, undefined, {
				oauthProviderUrl: upstream.url,
				signal,
				waitForApply: true,
				startupTimeoutMs: 720_000,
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
				connections: { tools: toolUrl },
				nodes: {
					echo: {
						...base,
						target: { type: "mcp", url: "connection:tools", name: "echo" },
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
			const scopedPreview = await api.apiJson("/v1/automations/test", {
				method: "POST",
				body: {
					...graph,
					nodes: {
						...graph.nodes,
						leak: { ...graph.nodes.leak, arguments: { text: "{{nodes.echo.output.0.text}}" } },
					},
					trigger: { body: {} },
					step: { node: "leak", samples: { echo: { output: [{ text: "sample text" }] } } },
				},
			})
			expect(scopedPreview).toMatchObject({
				status: 200,
				body: {
					verdict: "waiting",
					steps: [{ node: "leak", type: "tool", exit: null }],
					action: { type: "tool", node: "leak", name: "leak", arguments: { text: "sample text" } },
				},
			})
			expect(upstream.lists).toEqual([])
			expect(upstream.calls).toEqual([])
			const check = await api.apiJson("/v1/automations/test_tools", {
				method: "POST",
				body: {
					start: "echo",
					connections: graph.connections,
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
			const invalidUpdate = await api.apiJson<{ readonly error: { readonly message: string } }>(
				`/v1/automations/${automation.id}`,
				{ method: "POST", body: { connections: {} } },
			)
			expect(invalidUpdate.status).toBe(400)
			expect(invalidUpdate.body.error.message).toContain('echo: declare the connection "tools".')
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
				agent: null,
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

			const scripts = {
				start: "summarize",
				connections: { tools: toolUrl, rest: origin },
				nodes: {
					summarize: {
						type: "code",
						tools: {
							first: {
								target: { type: "mcp", url: "connection:tools", name: "echo" },
								vault_id: vault.id,
								credential_id: credential.id,
							},
							second: {
								target: { type: "mcp", url: "connection:tools", name: "echo" },
								vault_id: vault.id,
								credential_id: credential.id,
								idempotent: true,
							},
							details: {
								vault_id: vault.id,
								credential_id: credential.id,
								idempotent: true,
								target: {
									type: "openapi",
									url: "connection:rest",
									operation: {
										name: "readDetails",
										description: "Read a larger response.",
										method: "get",
										path: "/script-openapi",
										parameters: [],
										input_schema: {},
									},
								},
							},
						},
						script:
							'const a = await tools.first({text:"one"}); const [b, details] = await Promise.all([tools.second({text:"two"}), tools.details({})]); return { output: a[0].text + " + " + b[0].text, fetch: typeof fetch, require: typeof require, scrubbed: details.body.includes("[redacted]") }',
						then: { out: "finished", error: null },
					},
					finished: { type: "end", result: "{{nodes.summarize.output.output}}" },
				},
			}
			const scriptPreview = await api.apiJson("/v1/automations/test", {
				method: "POST",
				body: { ...scripts, trigger: { body: {} } },
			})
			expect(scriptPreview).toMatchObject({ status: 200, body: { verdict: "waiting" } })
			expect(upstream.calls).toHaveLength(2)
			const toolCheck = await api.apiJson("/v1/automations/test_tools", {
				method: "POST",
				body: {
					...scripts,
					nodes: {
						...scripts.nodes,
						summarize: {
							...scripts.nodes.summarize,
							tools: {
								...scripts.nodes.summarize.tools,
								missing: {
									vault_id: vault.id,
									credential_id: credential.id,
									target: { type: "mcp", url: toolUrl, name: "never_registered" },
								},
							},
						},
					},
				},
			})
			expect(toolCheck).toMatchObject({
				status: 200,
				body: {
					checked: 3,
					problems: [
						{ node: "summarize", problem: "missing: The selected MCP tool is unavailable." },
					],
				},
			})
			expect(upstream.calls).toHaveLength(2)
			const runScript = async (
				overrides: { script?: string; max_calls?: number; timeout?: number } = {},
			) => {
				const scriptAutomation = await api.createResource("/v1/automations", {
					...scripts,
					nodes: { ...scripts.nodes, summarize: { ...scripts.nodes.summarize, ...overrides } },
					name: "Script with declared tools",
				})
				const scriptRun = await api.apiJson<{ readonly id: string }>(
					`/v1/automations/${scriptAutomation.id}/run`,
					{ method: "POST" },
				)
				expect(scriptRun.status).toBe(201)
				return api.pollResourceReady<typeof AutomationRunResource.Encoded>(
					`/v1/automation_runs/${scriptRun.body.id}`,
					(resource) => !["queued", "running", "waiting"].includes(resource.status),
					30_000,
					signal,
				)
			}
			const scriptResult = await runScript()
			expect(scriptResult).toMatchObject({
				status: "succeeded",
				agent: null,
				result: "echo:one + echo:two",
				session_id: null,
				steps: [
					{
						node: "summarize",
						tool_calls: 3,
						output: { fetch: "undefined", require: "undefined", scrubbed: true },
						script_calls: [
							{ tool: "first", call: 1 },
							{ tool: "second", call: 2 },
							{ tool: "details", call: 3 },
						],
					},
					{ node: "finished" },
				],
			})
			expect(JSON.stringify(scriptResult)).not.toContain(token)
			expect(upstream.calls.slice(2)).toMatchObject([
				{ tool: "echo", arguments: { text: "one" } },
				{ tool: "echo", arguments: { text: "two" } },
			])
			const undeclared = await runScript({ script: "return await tools.undeclared({});" })
			expect(undeclared).toMatchObject({
				steps: [{ node: "summarize", exit: "error", error: { type: "code_failed" } }],
			})
			expect(upstream.calls).toHaveLength(4)
			const capped = await runScript({ max_calls: 1 })
			expect(capped).toMatchObject({
				steps: [
					{
						node: "summarize",
						exit: "error",
						error: { type: "code_call_limit" },
						script_calls: [{ tool: "first", call: 1 }],
					},
				],
			})
			expect(upstream.calls).toHaveLength(5)

			oversizedScriptResponse = true
			const oversized = await runScript({ script: "return await tools.details({});" })
			expect(oversized).toMatchObject({
				steps: [
					{
						node: "summarize",
						exit: "error",
						error: { type: "code_tool_result_too_large" },
						script_calls: [{ tool: "details", call: 1, error_type: "tool_result_too_large" }],
					},
				],
			})
			const timedOut = await runScript({ timeout: 1, script: "while (true) {}" })
			expect(timedOut).toMatchObject({
				steps: [{ node: "summarize", exit: "error", error: { type: "code_timeout" } }],
			})
			const retry = { max_attempts: 2, backoff_seconds: 1 }
			const operation = {
				...graph.nodes.large_openapi.target.operation,
				name: "read_status",
				path: "/retry-tool",
			}
			const retryAutomation = await api.createResource("/v1/automations", {
				name: "Retry transient status requests",
				start: "http",
				nodes: {
					http: {
						type: "http",
						method: "GET",
						url: `${origin}/retry-http`,
						retry,
						credential: { vault_id: vault.id, credential_id: credential.id },
						then: { out: "tool", error: null },
					},
					tool: {
						type: "tool",
						idempotent: true,
						retry,
						vault_id: vault.id,
						credential_id: credential.id,
						arguments: {},
						target: { type: "openapi", url: origin, operation },
						then: { out: "script", error: null },
					},
					script: {
						type: "code",
						timeout: 15,
						script: "return (await tools.read({})).body;",
						tools: {
							read: {
								vault_id: vault.id,
								credential_id: credential.id,
								idempotent: true,
								retry,
								target: {
									type: "openapi",
									url: origin,
									operation: { ...operation, path: "/retry-script" },
								},
							},
						},
						then: { out: "end", error: null },
					},
					end: { type: "end", result: "{{nodes.script.output}}" },
				},
			})
			const retryQueued = await api.apiJson<{ readonly id: string }>(
				`/v1/automations/${retryAutomation.id}/run`,
				{ method: "POST" },
			)
			expect(retryQueued.status, JSON.stringify(retryQueued.body)).toBe(201)
			const retried = await api.pollResourceReady<typeof AutomationRunResource.Encoded>(
				`/v1/automation_runs/${retryQueued.body.id}`,
				(resource) => !["queued", "running", "waiting"].includes(resource.status),
				30_000,
				signal,
			)
			const attempted = [{ attempt: 1, http_status: 503 }, { attempt: 2 }]
			expect(retried).toMatchObject({
				status: "succeeded",
				result: "Ready",
				steps: [
					{ node: "http", exit: "out", attempts: attempted },
					{ node: "tool", exit: "out", attempts: attempted, tool_calls: 1 },
					{
						node: "script",
						exit: "out",
						tool_calls: 1,
						script_calls: [{ tool: "read", attempts: attempted }],
					},
					{ node: "end" },
				],
			})
			expect([...retries]).toEqual(
				["http", "tool", "script"].map((type) => [`${origin}/retry-${type}`, 2]),
			)

			const [reportAgent, reportEnvironment] = await Promise.all([
				api.createResource("/v1/agents", { name: "Report reviewer", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Report environment" }),
			])
			const report = await api.createResource("/v1/automations", {
				name: "Review a complete MCP report",
				start: "report",
				nodes: {
					report: {
						...base,
						target: { type: "mcp", url: toolUrl, name: "get_issue" },
						arguments: { id: "large-report" },
						then: { out: "measure", error: null },
					},
					measure: {
						type: "code",
						script: "return nodes.report.output[0].text.length;",
						then: { out: "check", error: null },
					},
					check: {
						type: "if",
						cases: [
							{
								when: {
									all: [
										{ value: "{{nodes.measure.output}}", op: "equals", to: largeReport.length },
									],
								},
								then: "review",
							},
						],
						else: null,
					},
					review: {
						type: "agent",
						agent: { type: "agent", id: reportAgent.id, version: 1 },
						environment_id: reportEnvironment.id,
						prompt: "Review the {{nodes.measure.output}}-character report. It begins with catalog.",
					},
				},
			})
			const reportQueued = await api.apiJson<typeof AutomationRunQueued.Encoded>(
				`/v1/automations/${report.id}/run`,
				{ method: "POST", signal },
			)
			expect(reportQueued.status).toBe(201)
			const reportRun = await api.pollResourceReady<typeof AutomationRunResource.Encoded>(
				`/v1/automation_runs/${reportQueued.body.id}`,
				(resource) => !["queued", "running", "waiting"].includes(resource.status),
				30_000,
				signal,
			)
			expect(reportRun).toMatchObject({
				status: "started",
				steps: [
					{ node: "report", exit: "out" },
					{ node: "measure", output: largeReport.length },
					{ node: "check", exit: "case_1" },
					{ node: "review", type: "agent" },
				],
			})
			expect(reportRun.steps?.[0]?.stored_output?.size_bytes).toBeGreaterThan(100 * 1024)
			const reportEvents = await api.apiJson<{
				readonly data: Parameters<typeof historyMessages>[0]
			}>(`/v1/sessions/${reportRun.session_id}/events`, { signal })
			expect(historyMessages(reportEvents.body.data)[0]).toMatchObject({
				type: "user.message",
				content: [
					{
						type: "text",
						text: `Review the ${largeReport.length}-character report. It begins with catalog.`,
					},
				],
			})
			expect(upstream.calls.filter(({ tool }) => tool === "get_issue")).toHaveLength(1)

			const watch = await api.createResource("/v1/automations", {
				name: "Wake a fixer once for each new CI failure",
				start: "check",
				nodes: {
					check: {
						type: "code",
						timeout: 60,
						tools: {
							read: {
								target: { type: "mcp", url: toolUrl, name: "get_issue" },
								vault_id: vault.id,
								credential_id: credential.id,
								idempotent: true,
							},
						},
						script: `
							const last = load("last_failed_run");
							const [item] = await tools.read({ id: "ci-failure" });
							const failure = Number(item.text);
							if (failure === last) return false;
							store("last_failed_run", failure);
							return true;
						`,
						then: { out: "new_failure", error: null },
					},
					new_failure: {
						type: "if",
						cases: [
							{
								when: { all: [{ value: "{{nodes.check.output}}", op: "equals", to: true }] },
								then: "fix",
							},
						],
						else: null,
					},
					fix: {
						type: "agent",
						agent: { type: "agent", id: reportAgent.id, version: 1 },
						environment_id: reportEnvironment.id,
						prompt: "Investigate the new CI failure.",
					},
				},
			})
			const startCheck = async () => {
				const queued = await api.apiJson<typeof AutomationRunQueued.Encoded>(
					`/v1/automations/${watch.id}/run`,
					{ method: "POST", signal },
				)
				expect(queued.status).toBe(201)
				return queued.body.id
			}
			const readCheck = (id: string) =>
				api.pollResourceReady<typeof AutomationRunResource.Encoded>(
					`/v1/automation_runs/${id}`,
					({ status }) => !["queued", "running", "waiting"].includes(status),
					20_000,
					signal,
				)
			const readState = () => api.apiJson(`/v1/automations/${watch.id}/state`, { signal })
			const firstCheck = await startCheck()
			await expect.poll(() => failureReads, { timeout: 10_000 }).toBe(1)
			const secondCheck = await startCheck()
			await expect.poll(() => failureReads, { timeout: 10_000 }).toBe(2)
			expect(await readState()).toMatchObject({ body: { revision: 0, values: {} } })
			concurrentReads[0]?.resolve()
			const winner = await readCheck(firstCheck)
			expect(winner.status).toBe("started")
			expect(winner.session_id).toBeTruthy()
			concurrentReads[1]?.resolve()
			const stale = await readCheck(secondCheck)
			expect(stale).toMatchObject({
				status: "failed",
				session_id: null,
				steps: [{ node: "check", exit: "error", error: { type: "code_state_conflict" } }],
			})
			const repeated = await readCheck(await startCheck())
			expect(repeated).toMatchObject({
				status: "skipped",
				session_id: null,
				steps: [
					{ node: "check", output: false },
					{ node: "new_failure", exit: "else" },
				],
			})
			expect(await readState()).toMatchObject({
				body: { revision: 1, values: { last_failed_run: 42 } },
			})
			expect(failureReads).toBe(3)
			expect(
				[...(stale.steps ?? []), ...(repeated.steps ?? [])].some(
					({ input_tokens }) => input_tokens !== undefined,
				),
			).toBe(false)

			const archived = await api.apiJson(
				`/v1/vaults/${vault.id}/credentials/${credential.id}/archive`,
				{
					method: "POST",
				},
			)
			expect(archived).toMatchObject({ status: 200 })
			const callsBefore = upstream.calls.length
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
			expect(upstream.calls).toHaveLength(callsBefore)
			expect(upstream.lists).toHaveLength(listsBefore)
		} finally {
			releaseHttp.resolve()
			for (const pending of concurrentReads) {
				pending.resolve()
			}
			await worker?.stop()
			await upstream.close()
		}
	},
)

it.for(["tool", "script", "repeatable script"] as const)(
	"handles dispatch during a Worker restart for a %s",
	{ timeout: 1_620_000, tags: ["acceptance"] },
	async (kind, { signal }) => {
		const token = `workflow-write-${crypto.randomUUID()}`
		const origin = "https://tools.example.com"
		const release = Promise.withResolvers<void>()
		const writes: Array<string> = []
		const upstream = await startFakeMcpServer([token], {
			stateful: true,
			createIssue: async (title) => {
				const existing = writes.indexOf(title)
				if (kind === "repeatable script" && existing >= 0) {
					return existing + 1
				}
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
				startupTimeoutMs: 720_000,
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
			const vault = await api.createResource("/v1/vaults", {
				display_name: "Connector credentials",
			})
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
			const tool = {
				vault_id: vault.id,
				credential_id: credential.id,
				target: { type: "mcp", url: toolUrl, name: "create_issue" },
			}
			const action =
				kind === "tool"
					? {
							type: "tool",
							...tool,
							arguments: { title: "{{trigger.body.title}}" },
						}
					: {
							type: "code",
							timeout: 60,
							tools: { createIssue: { ...tool, idempotent: kind === "repeatable script" } },
							script: "return await tools.createIssue({title: trigger.body.title});",
						}
			const saved = await api.apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				headers: { "idempotency-key": crypto.randomUUID() },
				body: {
					name: "Record one issue",
					start: "write",
					nodes: {
						write: { ...action, then: { out: "saved", error: "review" } },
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
			try {
				await expect.poll(() => writes, { timeout: 75_000 }).toEqual(["Original issue"])
			} catch (error) {
				const { body } = await api.apiJson<typeof AutomationRunResource.Encoded>(
					`/v1/automation_runs/${interrupted}`,
					{ signal },
				)
				throw new Error(
					`The first write never arrived. Run status: ${body.status}. Step errors: ${(body.steps ?? []).map((step) => step.error?.type ?? step.exit).join(", ")}.`,
					{ cause: error },
				)
			}
			const stage = worker.stage
			await worker.crash()
			release.resolve()
			worker = await start(stage)

			const recovered = await read(interrupted)
			expect(writes).toEqual(["Original issue"])
			if (kind === "repeatable script") {
				expect(recovered).toMatchObject({
					id: interrupted,
					status: "succeeded",
					result: "Issue 1 created",
					steps: [{ node: "write", exit: "out" }, { node: "saved" }],
				})
			} else {
				expect(recovered).toMatchObject({
					id: interrupted,
					status: "succeeded",
					result: "Check the issue tracker",
					steps: [
						{ node: "write", exit: "error", error: { type: "tool_outcome_unconfirmed" } },
						{ node: "review" },
					],
				})
			}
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
				...(kind === "repeatable script"
					? [{ tool: "create_issue", arguments: { title: "Original issue" }, token }]
					: []),
				{ tool: "create_issue", arguments: { title: "New issue" }, token },
			])
		} finally {
			release.resolve()
			await worker?.stop()
			await upstream.close()
		}
	},
)

it(
	"applies the CI recipe and opens one Session when a five-minute alarm finds a new failure",
	{ timeout: 1_500_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const token = `workflow-ci-${crypto.randomUUID()}`
		const testRun = {
			id: 42,
			conclusion: "success",
			name: "CI",
			html_url: "https://ci.example.com/runs/42",
		}
		const upstream = await startFakeMcpServer([token], {
			listWorkflowRuns: () => [testRun],
		})
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		let installed: Awaited<ReturnType<typeof installCodingClients>> | undefined
		try {
			installed = await installCodingClients()
			worker = await startAlchemyDev(upstream.url, upstream.url, undefined, {
				oauthProviderUrl: upstream.url,
				signal,
				waitForApply: true,
				startupTimeoutMs: 720_000,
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
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "CI fixer", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "CI environment" }),
				api.createResource("/v1/vaults", { display_name: "CI tools" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				display_name: "CI access",
				auth: {
					type: "static_secret",
					scope: { match: "prefix", targets: ["https://tools.example.com/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token,
				},
			})
			const guide = await readFile(
				new URL("../../../docs/guides/wake-agent-on-ci-change.mdx", import.meta.url),
				"utf8",
			)
			const yaml = /^```yaml\n([\s\S]*?)^```$/mu.exec(guide)?.[1]
			if (yaml === undefined) {
				throw new Error("The CI guide has no YAML recipe.")
			}
			const file = join(installed.root, "ci-watch.yaml")
			await writeFile(
				file,
				yaml
					.replace("https://mcp.example.com/", "https://tools.example.com/")
					.replace("agent_example", agent.id)
					.replace("env_example", environment.id)
					.replace("vlt_example", vault.id)
					.replace("vcrd_example", credential.id),
			)
			const cli = installed.startCli(
				["--base-url", baseUrl, "--format", "json", "apply", "./ci-watch.yaml", "--yes"],
				{ CHECKFU_API_KEY: TEST_API_KEY },
				{ cwd: installed.root, signal },
			)
			const [completion, output, errors] = await Promise.all([
				once(cli, "close"),
				text(cli.stdout),
				text(cli.stderr),
			])
			const exit: unknown = completion[0]
			expect(exit, errors).toBe(0)
			const [{ id }] = Schema.decodeUnknownSync(
				Schema.Tuple([Schema.Struct({ action: Schema.Literal("create"), id: Schema.String })]),
			)(JSON.parse(output))
			const history = `/v1/automations/${id}/runs`
			type Run = typeof AutomationRunResource.Encoded
			const list = () =>
				api.apiJson<{ readonly data: ReadonlyArray<Run> }>(`${history}?order=asc`, { signal })
			const settled = ({ status }: Run) => !["queued", "running", "waiting"].includes(status)
			const runNow = async () => {
				const queued = await api.apiJson<typeof AutomationRunQueued.Encoded>(
					`/v1/automations/${id}/run`,
					{ method: "POST", signal },
				)
				expect(queued.status).toBe(201)
				return api.pollResourceReady<Run>(
					`/v1/automation_runs/${queued.body.id}`,
					settled,
					30_000,
					signal,
				)
			}
			const scheduled = async (index: number) => {
				const read = async () =>
					(await list()).body.data.filter(({ trigger }) => trigger.type === "schedule").at(index)
				await expect
					.poll(
						async () => {
							const run = await read()
							return run !== undefined && settled(run)
						},
						{ interval: 750, timeout: 320_000 },
					)
					.toBe(true)
				const run = await read()
				if (run?.trigger.type !== "schedule") {
					throw new Error("Expected a settled scheduled CI check.")
				}
				return { run, scheduledAt: Date.parse(String(run.trigger.scheduled_at)) }
			}

			const manualGreen = await runNow()
			const first = await scheduled(0)
			for (const run of [manualGreen, first.run]) {
				expect(run).toMatchObject({
					status: "skipped",
					session_id: null,
					steps: [
						{ node: "check", output: { broken: false } },
						{ node: "broken", exit: "else" },
					],
				})
				expect(run.steps?.some(({ input_tokens }) => input_tokens !== undefined)).toBe(false)
			}

			testRun.conclusion = "failure"
			const second = await scheduled(1)
			expect(second.scheduledAt - first.scheduledAt).toBe(300_000)
			const red = second.run
			expect(red).toMatchObject({
				status: "started",
				steps: [
					{ node: "check", output: { broken: true, name: "CI", url: testRun.html_url } },
					{ node: "broken", exit: "case_1" },
					{ node: "fix", type: "agent" },
				],
			})
			expect(red.session_id).toBeTruthy()
			const repeated = await runNow()
			expect(repeated).toMatchObject({ status: "skipped", session_id: null })
			const all = (await api.apiJson<{ readonly data: ReadonlyArray<Run> }>(history, { signal }))
				.body.data
			expect(all.flatMap(({ session_id }) => (session_id === null ? [] : [session_id]))).toEqual([
				red.session_id,
			])
			const events = await api.apiJson<{ readonly data: Parameters<typeof historyMessages>[0] }>(
				`/v1/sessions/${red.session_id}/events`,
				{ signal },
			)
			expect(events.status).toBe(200)
			expect(historyMessages(events.body.data)[0]).toMatchObject({
				type: "user.message",
				content: [
					{ type: "text", text: `CI is failing on main (CI). Investigate ${testRun.html_url}.` },
				],
			})
			expect(upstream.calls).toHaveLength(4)
			expect(upstream.calls.map(({ arguments: args }) => args)).toEqual(
				Array.from({ length: 4 }, () => ({ repo: "acme/api", branch: "main" })),
			)
		} finally {
			try {
				await worker?.stop()
			} finally {
				await Promise.all([upstream.close(), installed?.close()])
			}
		}
	},
)
