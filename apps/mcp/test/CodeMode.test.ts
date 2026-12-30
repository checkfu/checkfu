import { CheckfuApi } from "@checkfu/sdk/Api"
import * as OpenApi from "effect/http-api/OpenApi"
import { describe, expect, it } from "vitest"
import { CODE_MODE_TOOLS, findMatchingOperation, normalizeApiPath } from "../src/CodeMode.ts"
import { GENERATED_TOOLS } from "../src/generated/Tools.ts"
import { SEARCH_REQUESTS } from "./helpers/SearchRequests.ts"
import { callServedTool } from "./helpers/ServedTools.ts"

const errorText = (result: Awaited<ReturnType<typeof callServedTool>>["result"]) =>
	JSON.stringify(result.content)

describe("Code Mode MCP", () => {
	it("rejects every mutating tool before dispatch under an OAuth read grant", async () => {
		const token = "cfom_r_" + "x".repeat(43)
		for (const name of ["message", "execute_write", "delegate_task"]) {
			const { result, calls } = await callServedTool(name, {}, undefined, token)
			expect(errorText(result)).toContain("mcp:write")
			expect(calls).toEqual([])
		}
		expect(
			(await callServedTool("search", { query: "agents" }, undefined, token)).result.isError,
		).not.toBe(true)
	})
	it("exposes its 6 tools with total descriptor payload under 6 KB", () => {
		expect(CODE_MODE_TOOLS.map((t) => t.name)).toEqual([
			"search",
			"execute_read",
			"execute_write",
			"message",
			"delegate_task",
			"task_status",
		])
		expect(CODE_MODE_TOOLS[0]?.readOnly).toBe(true)
		expect(CODE_MODE_TOOLS[1]?.readOnly).toBe(true)
		expect(CODE_MODE_TOOLS[2]?.readOnly).toBe(false)

		const bytes = new TextEncoder().encode(JSON.stringify(CODE_MODE_TOOLS)).byteLength
		expect(bytes).toBeLessThan(6 * 1024)
	})

	it("tells a client to retry an unanswered message with its idempotency_key", async () => {
		const message = { agent_id: "agent_1", input: "Hello" }
		const lost = () => ({ status: 502, body: "" })
		const keyed = await callServedTool("message", { ...message, idempotency_key: "msg-1" }, lost)
		expect(keyed.calls).toEqual([
			{ method: "POST", path: "/v1/agents/agent_1/message", body: { input: "Hello" } },
		])
		expect(errorText(keyed.result)).toContain(
			"Retry this tool with the same arguments and idempotency_key.",
		)
		expect(errorText((await callServedTool("message", message, lost)).result)).toContain(
			"Read the resource to confirm the result before retrying.",
		)
		const refused = await callServedTool("message", { ...message, idempotency_key: "a\nb" })
		expect(errorText(refused.result)).toContain("invalid_request_error")
		expect(refused.calls).toEqual([])
	})

	it("says how to answer an agent that waits for an approval, and nothing more when it does not wait", async () => {
		const answered = async (status: string) => {
			const { result } = await callServedTool(
				"message",
				{ agent_id: "agent_1", input: "Close ticket 42" },
				() => ({
					status: 200,
					body: {
						type: "agent_message",
						session_id: "sess_1",
						run_id: "srun_1",
						status,
						text: null,
					},
				}),
			)
			return result.structuredContent as { readonly next?: string }
		}
		const { next } = await answered("requires_action")
		expect(next).toContain("GET /v1/sessions/sess_1/events")
		expect(next).toContain('order: "desc"')
		expect(next).toContain("next_page")
		expect(next).toContain("stop_reason.event_ids")
		expect(next).toContain("ask_user")
		expect(next).toContain("user.answer")
		expect(next).toContain("question_id")
		expect(next).toContain("selection")
		expect(next).toContain("user.custom_tool_result for other custom tools")
		expect(next).toContain("user.tool_confirmation")
		expect(next).toContain(
			"read what the agent says with GET /v1/sessions/sess_1/runs/srun_1 until",
		)
		expect(next).toContain("Another message ends the wait without running the call.")
		expect(await answered("completed")).not.toHaveProperty("next")
	})

	it.each(["queued", "running"])(
		"says how to read the answer of a %s message without paying for it twice",
		async (status) => {
			const answered = async (args: { readonly idempotency_key?: string }) => {
				const { result } = await callServedTool(
					"message",
					{ agent_id: "agent_1", input: "Close ticket 42", ...args },
					() => ({
						status: 200,
						body: {
							type: "agent_message",
							session_id: "sess_1",
							run_id: "srun_1",
							status,
							text: null,
						},
					}),
				)
				return (result.structuredContent as { readonly next?: string }).next
			}
			const unkeyed = await answered({})
			expect(unkeyed).toContain("GET /v1/sessions/sess_1/runs/srun_1")
			expect(unkeyed).toContain("held_by")
			expect(unkeyed).toContain("spend limit")
			expect(unkeyed).toContain("Sending the message again starts another paid run.")
			const keyed = await answered({ idempotency_key: "ticket-42" })
			expect(keyed).toContain("GET /v1/sessions/sess_1/runs/srun_1")
			expect(keyed).toContain("the same idempotency_key")
			expect(keyed).toContain("held_by")
			expect(keyed).toContain(
				"Without that key, sending the message again starts another paid run.",
			)
		},
	)

	it("delegates a coding task and collects its change with the named tools alone", async () => {
		const task = { type: "coding_task", id: "sess_task", status: "completed" }
		const args = {
			agent: "agent_1",
			repository: "https://github.com/acme/api",
			task: "Fix the typo.",
			budget_micro_usd: 500_000,
		}
		const delegated = await callServedTool("delegate_task", args, () => ({
			status: 201,
			body: { ...task, status: "queued", artifacts: "pending" },
		}))
		expect(delegated.calls).toEqual([
			{ method: "POST", path: "/v1/coding_tasks", body: { ...args, mode: "patch" } },
		])
		expect(delegated.result.structuredContent).toMatchObject({ id: "sess_task", status: "queued" })

		for (const refused of [{ mode: "pr" }, { credential: "ghp_secret" }]) {
			const { result, calls } = await callServedTool("delegate_task", { ...args, ...refused })
			expect(result.isError).toBe(true)
			expect(calls).toEqual([])
		}

		const change = "diff --git a/README.md b/README.md\n"
		const collected = await callServedTool(
			"task_status",
			{ task_id: "sess_task", changes: "diff" },
			({ path }) => ({
				status: 200,
				body: path.endsWith("/artifacts")
					? { data: [{ id: "file_1" }] }
					: path === "/v1/files/file_1/content"
						? change
						: { ...task, artifacts: "available" },
			}),
		)
		expect(collected.result.structuredContent).toMatchObject({ ...task, changes: change })
		expect(collected.queries[1]).toEqual([["kind", "diff"]])

		const merged = await callServedTool(
			"task_status",
			{ task_id: "sess_task", changes: "patch" },
			({ path }) => ({
				status: 200,
				body: path.endsWith("/artifacts") ? { data: [] } : { ...task, artifacts: "available" },
			}),
		)
		expect(merged.result.isError).toBe(true)
		expect(JSON.stringify(merged.result.content)).toContain("Ask for changes:")

		const pending = await callServedTool(
			"task_status",
			{ task_id: "sess_task", changes: "diff" },
			() => ({ status: 200, body: { ...task, artifacts: "pending" } }),
		)
		expect(pending.calls).toHaveLength(1)
		expect(pending.result.structuredContent).not.toHaveProperty("changes")
	})

	it("pages through every matching endpoint in stable order", async () => {
		const path_prefix = "/v1/sessions"
		const expected = GENERATED_TOOLS.filter((tool) => tool.path.startsWith(path_prefix)).map(
			(tool) => tool.name,
		)
		const collect = async (limit: number) => {
			const names: Array<string> = []
			let offset: number | undefined
			do {
				const { result } = await callServedTool("search", {
					path_prefix,
					limit,
					...(offset === undefined ? {} : { offset }),
				})
				const page = result.structuredContent as {
					total: number
					endpoints: Array<{ name: string }>
					next_offset?: number
				}
				expect(page.total).toBe(expected.length)
				expect(page.endpoints.length).toBeLessThanOrEqual(limit)
				names.push(...page.endpoints.map((endpoint) => endpoint.name))
				offset = page.next_offset
				if (offset !== undefined) {
					expect(offset).toBe(names.length)
					expect(offset).toBeLessThan(page.total)
					expect(page.endpoints.length).toBeGreaterThan(0)
				}
			} while (offset !== undefined)
			return names
		}
		const names = await collect(25)
		expect(names.toSorted()).toEqual(expected.toSorted())
		expect(await collect(10)).toEqual(names)
		expect((await callServedTool("search", { offset: -1 })).result.isError).toBe(true)
	})

	it("advertises key support for creating agents and omits it for archiving", async () => {
		const endpoint = async (name: string) => {
			const { result } = await callServedTool("search", { query: name, limit: 1 })
			const data = result.structuredContent as { endpoints: Array<{ name: string }> }
			expect(data.endpoints[0]?.name).toBe(name)
			return data.endpoints[0]
		}
		expect(await endpoint("agents_createAgent")).toHaveProperty("idempotencyKey", "optional")
		expect(await endpoint("agents_archiveAgent")).not.toHaveProperty("idempotencyKey")
	})

	it("says which query parameters and body each endpoint takes", async () => {
		const endpoint = async (name: string) => {
			const { result } = await callServedTool("search", { query: name, limit: 1 })
			return (result.structuredContent as { endpoints: Array<{ query?: string; body?: string }> })
				.endpoints[0]
		}
		expect((await endpoint("agents_listAgents"))?.query).toMatch(
			/^\{ .*limit\?: string, order\?: "asc" \| "desc"/u,
		)
		expect((await endpoint("sessions_getWorkspaceFile"))?.query).toBe(
			"{ path: string, at_commit?: string }",
		)
		const agent = await endpoint("agents_createAgent")
		expect(agent).not.toHaveProperty("query")
		expect(agent?.body).toMatch(/^\{ name: string, .*system\?: string \| null/u)
		expect(await endpoint("agents_archiveAgent")).not.toHaveProperty("body")
	})

	it("cuts a long body short in a list and shows it whole when searched by name", async () => {
		const body = async (query: string) => {
			const { result } = await callServedTool("search", { query, limit: 25 })
			const { endpoints } = result.structuredContent as {
				endpoints: Array<{ name: string; body?: string }>
			}
			return endpoints.find(({ name }) => name === "automations_createAutomation")?.body ?? ""
		}
		const listed = await body("create automation")
		expect(listed.length).toBeLessThanOrEqual(2000)
		expect(listed).toMatch(/^\{ name: string, .*\{\.\.\.\}.* \}$/u)
		const whole = await body("automations_createAutomation")
		expect(whole).not.toContain("{...}")
		expect(whole).toContain('type: "agent"')
	})

	it("says what each body field means when an endpoint is searched by name, and not in a list", async () => {
		const bodyFields = async (query: string, name: string) => {
			const { result } = await callServedTool("search", { query, limit: 25 })
			const { endpoints } = result.structuredContent as {
				endpoints: Array<{ name: string; bodyFields?: string }>
			}
			return endpoints.find((endpoint) => endpoint.name === name)?.bodyFields
		}
		const automation = await bodyFields(
			"automations_createAutomation",
			"automations_createAutomation",
		)
		expect(automation).toMatch(/^nodes: .*\{\{nodes\.review\.output\}\}/mu)
		expect(await bodyFields("create automation", "automations_createAutomation")).toBeUndefined()
		expect(await bodyFields("agents_archiveAgent", "agents_archiveAgent")).toBeUndefined()
	})

	it("says what each query parameter means when an endpoint is searched by name, and not in a list", async () => {
		const queryFields = async (query: string) => {
			const { result } = await callServedTool("search", { query, limit: 25 })
			const { endpoints } = result.structuredContent as {
				endpoints: Array<{ name: string; queryFields?: string }>
			}
			return endpoints.find((endpoint) => endpoint.name === "usage_listUsage")?.queryFields
		}
		expect(await queryFields("usage_listUsage")).toMatch(/^from: Inclusive start/mu)
		expect(await queryFields("list workspace usage")).toBeUndefined()
	})

	it("finds endpoints under a prefix that names a resource or leaves out /v1", async () => {
		const names = async (path_prefix: string) => {
			const { result } = await callServedTool("search", { path_prefix, limit: 25 })
			return (
				result.structuredContent as { readonly endpoints: ReadonlyArray<{ readonly name: string }> }
			).endpoints.map(({ name }) => name)
		}
		const versions = await names("/v1/agents/{agent_id}/versions")
		expect(versions).toEqual(["agents_listVersions"])
		expect(await names("/v1/agents/agent_1/versions")).toEqual(versions)
		expect(await names("agents/agent_1/versions/")).toEqual(versions)
		expect(await names("v1/agents")).toEqual(await names("/v1/agents"))
		expect(await names("/v1/zzznoentry")).toEqual([])
	})

	it("says to remove a slash at the end of a path", () => {
		expect(() => normalizeApiPath("/v1/agents/")).toThrow(
			'Remove the slash at the end of "/v1/agents/".',
		)
	})

	it("searches Forge-generated OpenAPI endpoints and returns compact descriptors", async () => {
		const { result } = await callServedTool("search", {
			query: "session",
			method: "POST",
			limit: 5,
		})
		const found = result.structuredContent as {
			readonly total: number
			readonly endpoints: ReadonlyArray<{ readonly method: string }>
		}
		expect(found.total).toBeGreaterThan(0)
		expect(found.endpoints.length).toBeLessThanOrEqual(5)
		expect(found.endpoints.every((e) => e.method === "POST")).toBe(true)
		expect(found.endpoints.every((e) => !("inputSchema" in e))).toBe(true)
	})

	it.each(GENERATED_TOOLS)(
		"finds $name by its exact name with a one-result limit",
		async ({ name, method, path }) => {
			const { result } = await callServedTool("search", { query: name, limit: 1 })
			expect(result.structuredContent).toMatchObject({ endpoints: [{ name, method, path }] })
		},
	)

	it("ranks the endpoint named by the query first", async () => {
		for (const [query, name] of [
			["list sessions", "sessions_listSessions"],
			["create session", "sessions_createSession"],
			["archive a session", "sessions_archiveSession"],
			["How do I create a webhook?", "webhooks_createWebhook"],
			["webhooks, delete.", "webhooks_deleteWebhook"],
		] as const) {
			const { result } = await callServedTool("search", { query, limit: 3 })
			const found = result.structuredContent as {
				readonly endpoints: ReadonlyArray<{ readonly name: string }>
			}
			expect(found.endpoints[0]?.name, query).toBe(name)
		}
	})

	it.each([
		["delete agent", "agents_archiveAgent"],
		["delete session", "sessions_deleteSession"],
		["edit agent", "agents_updateAgent"],
		["undo agent change", "agents_rollbackAgent"],
		["start a session", "sessions_createSession"],
		["session logs", "sessions_listEvents"],
		["create cron job", "automations_createAutomation"],
		["retry run", "automationRuns_rerun"],
		["add a secret", "vaults_createVault"],
		["set a spending limit", "budgets_getBudget"],
		["activity log", "audit_listAuditRecords"],
		["list users", "people_list"],
		["errors", "issues_list"],
	])("answers %s with %s", async (query, name) => {
		const { result } = await callServedTool("search", { query, limit: 1 })
		expect(result.structuredContent).toMatchObject({ endpoints: [{ name }] })
	})

	it.each([
		["repeat a message every day", "sessions_sendSessionEvents"],
		["send a recurring message to a session", "sessions_sendSessionEvents"],
		["see scheduled messages", "sessions_listInputs"],
		["cancel a scheduled message", "sessions_cancelInput"],
		["stop a repeating message", "sessions_cancelInput"],
		["hand a waiting message to the running turn", "sessions_steerInput"],
		["unpause with a new time", "automations_unpauseAutomation"],
		["pause a workspace", "workspaces_updateWorkspace"],
		["stop everything in a workspace", "workspaces_updateWorkspace"],
		["set the default model of a workspace", "workspaces_updateWorkspace"],
		["move a session to another agent version", "sessions_updateSession"],
		["run a prompt for each item in a list", "runs_batch"],
		["store an API credential for an agent", "vaults_createConnectSession"],
		["add a credential to a vault", "vaults_createConnectSession"],
		["build a workflow", "automations_createAutomation"],
		["create a workflow with parallel steps", "automations_createAutomation"],
		["why did the last run fail", "automationRuns_list"],
		["find failed automation runs", "automationRuns_list"],
		["give an agent a file", "artifacts_createArtifact"],
		["how much did a run cost", "runs_list"],
		["sessions waiting for approval", "sessions_listSessions"],
		["what needs my approval", "automationRuns_resolveApproval"],
		["approve a tool call", "sessions_sendSessionEvents"],
		["why is my webhook not sending", "webhooks_listWebhooks"],
		["turn a webhook back on", "webhooks_resumeWebhook"],
		["which credential was refused", "sessions_listEvents"],
		["a/b test", "agents_changeExperiment"],
		["ab test two prompts of an agent", "agents_changeExperiment"],
		["split traffic between two versions", "agents_changeExperiment"],
		["make room in a memory store", "memoryStores_createMemory"],
	])("lists the endpoint for %s among the first three", async (query, name) => {
		const { result } = await callServedTool("search", { query, limit: 3 })
		expect(result.structuredContent).toMatchObject({
			endpoints: expect.arrayContaining([expect.objectContaining({ name })]),
		})
	})

	it("refuses a body on an endpoint that takes none, before anything is sent", async () => {
		const pause = { method: "POST", path: "/v1/automations/auto_1/pause" }
		const send = (body: Record<string, string>) =>
			callServedTool("execute_write", { endpoints: [pause], calls: [{ ...pause, body }] })
		const refused = await send({ until: "2027-01-01T00:00:00Z" })
		expect(refused.result.isError).toBe(true)
		expect(JSON.stringify(refused.result)).toContain(
			"takes no body, so until would have no effect. Nothing was sent.",
		)
		expect(refused.calls).toEqual([])
		const empty = await send({})
		expect(empty.result.isError).not.toBe(true)
		expect(empty.calls.map(({ body }) => body)).toEqual([undefined])
	})

	it("guides qualified model IDs to catalog search without accepting slashes in path parameters", async () => {
		const id = "anthropic/claude-sonnet-5-5"
		const found = await callServedTool("search", { query: "models_getModel", limit: 1 })
		expect(found.result.structuredContent).toMatchObject({
			endpoints: [
				{
					name: "models_getModel",
					description: expect.stringContaining("GET /v1/models with query.search"),
				},
			],
		})
		for (const value of [id, encodeURIComponent(id)]) {
			const rejected = await callServedTool("execute_read", {
				calls: [{ path: "/v1/models/" + value }],
			})
			expect(rejected.result.isError).toBe(true)
			expect(errorText(rejected.result)).toContain("GET /v1/models with query.search")
			expect(rejected.calls).toEqual([])
		}
	})

	it("tells an endpoint left out of MCP from a path that MCP does not know", async () => {
		const read = async (path: string) => {
			const { result, calls } = await callServedTool("execute_read", { calls: [{ path }] })
			expect(calls).toEqual([])
			return errorText(result)
		}
		expect(await read("/v1/workspaces/ws_default/members")).toContain(
			"GET /v1/workspaces/ws_default/members (List workspace members) is not available over MCP. Use the CLI or HTTP API for it.",
		)
		expect(await read("/v1/runs/srun_sess_1_1")).toContain(
			"MCP has no endpoint GET /v1/runs/srun_sess_1_1. Find the right path with search.",
		)
	})

	it("names the archive endpoint of a resource that cannot be deleted", async () => {
		const remove = async (path: string) => {
			const { result, calls } = await callServedTool("execute_write", {
				endpoints: [{ method: "DELETE", path }],
				calls: [{ method: "DELETE", path }],
			})
			expect(calls).toEqual([])
			return errorText(result)
		}
		for (const path of ["/v1/agents/agent_1", "/v1/automations/auto_1"]) {
			expect(await remove(path)).toContain(
				`MCP has no endpoint DELETE ${path}. It can only be archived: POST ${path}/archive.`,
			)
		}
		expect(await remove("/v1/runs/srun_1")).toContain("Find the right path with search.")
	})

	it("names the methods a path does take when it is called with another", async () => {
		const path = "/v1/sessions/sess_1/workspace/files"
		const { result, calls } = await callServedTool("execute_write", {
			endpoints: [{ method: "PUT", path }],
			calls: [{ method: "PUT", path }],
		})
		expect(calls).toEqual([])
		const text = errorText(result)
		expect(text).toContain(`MCP has no endpoint PUT ${path}. This path takes GET (`)
		expect(text).toContain("POST (Write a file into a session's workspace)")
	})

	it("refuses a query parameter the endpoint does not take, before any call is sent", async () => {
		const agents = { method: "GET", path: "/v1/agents" }
		const refused = await callServedTool("execute_read", {
			calls: [agents, { ...agents, query: { model: "x", limit: 5 } }],
		})
		expect(refused.result.isError).toBe(true)
		expect(JSON.stringify(refused.result)).toContain(
			"GET /v1/agents takes no query parameter model. It takes { page?: string, limit?: string,",
		)
		expect(refused.calls).toEqual([])

		const pause = { method: "POST", path: "/v1/automations/auto_1/pause" }
		const write = await callServedTool("execute_write", {
			endpoints: [pause],
			calls: [{ ...pause, query: { until: "2027-01-01" } }],
		})
		expect(JSON.stringify(write.result)).toContain(
			"takes no query parameter until. It takes none. Nothing was sent.",
		)
		expect(write.calls).toEqual([])

		const listed = await callServedTool("execute_read", {
			calls: [{ method: "GET", path: "/v1/sessions", query: { "statuses[]": ["idle"] } }],
		})
		expect(listed.calls).toHaveLength(1)
	})

	it("sends every query parameter the API declares", async () => {
		const { paths } = OpenApi.fromApi(CheckfuApi)
		const methods = ["get", "post", "put", "patch", "delete"] as const
		const taking = GENERATED_TOOLS.flatMap((tool) => {
			const method = methods.find((each) => each.toUpperCase() === tool.method)
			const parameters = (method && paths[tool.path]?.[method]?.parameters) ?? []
			const names = parameters.flatMap((each) => (each.in === "query" ? [each.name] : []))
			return names.length > 0 ? [{ tool, names }] : []
		})
		expect(taking.filter(({ tool }) => tool.method === "GET").length).toBeGreaterThan(40)
		expect(taking.filter(({ tool }) => tool.method !== "GET").length).toBeGreaterThan(5)
		for (const { tool, names } of taking) {
			const endpoint = {
				method: tool.method,
				path: tool.path.replaceAll("{", "").replaceAll("}", ""),
			}
			const call = { ...endpoint, query: Object.fromEntries(names.map((name) => [name, "1"])) }
			const { calls } = await (tool.method === "GET"
				? callServedTool("execute_read", { calls: [call] })
				: callServedTool("execute_write", {
						endpoints: [endpoint],
						calls: [
							tool.idempotencyKey === "required" ? { ...call, idempotency_key: "key-1" } : call,
						],
					}))
			expect(calls, tool.name).toHaveLength(1)
		}
	}, 30_000)

	it.each([
		["remove a member from the workspace", "Remove a workspace member (DELETE /v1/workspaces/"],
		["delete workspace member", "Remove a workspace member (DELETE /v1/workspaces/"],
		["removeMember", "Remove a workspace member (DELETE /v1/workspaces/"],
		["invite a person to the workspace", "Invite a workspace member (POST /v1/workspaces/"],
		["revoke an API key", "Archive an API key (POST /v1/api_keys/{api_key_id}/archive)"],
		["archive a budget", "Archive a budget (POST /v1/budgets/{budget_id}/archive)"],
	])("names the operation left out of MCP for %s, and lists no removal", async (query, named) => {
		const { result } = await callServedTool("search", { query, limit: 25 })
		const { note, endpoints } = result.structuredContent as {
			readonly note?: string
			readonly endpoints: ReadonlyArray<{ readonly name: string; readonly method: string }>
		}
		expect(note).toContain("Not available over MCP")
		expect(note).toContain(named)
		expect(
			endpoints.filter(({ name, method }) => method === "DELETE" || name.includes("_archive")),
		).toEqual([])
	})

	it("does not put a removal first when it removes something other than what was named", async () => {
		const first = async (query: string) => {
			const { result } = await callServedTool("search", { query, limit: 1 })
			return (result.structuredContent as { endpoints: ReadonlyArray<{ name: string }> }).endpoints
				.map(({ name }) => name)
				.join()
		}
		expect(await first("remove a comment from the workspace")).not.toMatch(/delete|archive/iu)
		expect(await first("remove a file from the workspace")).toBe("sessions_deleteWorkspaceFile")
		expect(await first("delete the workspace")).toBe("workspaces_deleteWorkspace")
	})

	it("offers every endpoint by its own title, without calling it unavailable", async () => {
		for (const { title } of GENERATED_TOOLS) {
			const { result } = await callServedTool("search", { query: title, limit: 1 })
			expect(result.structuredContent, title).not.toHaveProperty("note")
		}
	}, 30_000)

	it.each([
		["createAgent", ["agents_createAgent"]],
		["archiveCredential", ["vaults_archiveCredential"]],
		["inbound_bindings", ["inbound_bindings_getBinding", "inbound_bindings_listBindings"]],
		["sessions events", ["sessions_listEvents", "sessions_sendSessionEvents"]],
		[
			"create update run automation",
			["automations_createAutomation", "automations_updateAutomation", "automations_runAutomation"],
		],
	])("lists every endpoint that %s names", async (query, names) => {
		const { result } = await callServedTool("search", { query, limit: 25 })
		const { endpoints } = result.structuredContent as {
			readonly endpoints: ReadonlyArray<{ readonly name: string }>
		}
		expect(endpoints.map(({ name }) => name)).toEqual(expect.arrayContaining(names))
	})

	it.each(SEARCH_REQUESTS)(
		"lists the endpoint among the first five for $found requests of the $set set",
		async ({ found, requests }) => {
			const missed: Array<string> = []
			for (const [query, names] of requests) {
				const { result } = await callServedTool("search", { query, limit: 5 })
				const { endpoints } = result.structuredContent as {
					readonly endpoints: ReadonlyArray<{ readonly name: string }>
				}
				if (!endpoints.some(({ name }) => names.includes(name))) {
					missed.push(query)
				}
			}
			expect(requests.length - missed.length, missed.join("; ")).toBeGreaterThanOrEqual(found)
		},
		30_000,
	)

	it.each([
		["automation_runs_list", {}, "automationRuns_list"],
		["agents_createAgent", { method: "GET" }, "agents_getAgent"],
	])(
		"says there is no endpoint named %s with %o and lists the nearest",
		async (query, filters, near) => {
			const { result } = await callServedTool("search", { query, ...filters, limit: 5 })
			expect(result.structuredContent).toMatchObject({
				note: `This search has no endpoint named ${query}. The nearest are listed. Some endpoints exist only in the dashboard, CLI or HTTP API.`,
				endpoints: expect.arrayContaining([expect.objectContaining({ name: near })]),
			})
		},
	)

	it("names the operation left out of MCP for its own name, next to the nearest endpoint", async () => {
		const { result } = await callServedTool("search", {
			query: "vaults_createCredential",
			limit: 5,
		})
		expect(result.structuredContent).toMatchObject({
			note: expect.stringContaining(
				"Create a credential (POST /v1/vaults/{vault_id}/credentials). Use the CLI or HTTP API for it.",
			),
			endpoints: expect.arrayContaining([
				expect.objectContaining({ name: "vaults_createConnectSession" }),
			]),
		})
	})

	it.each([
		["createAgent", "agents_createAgent"],
		["automationRuns", "automationRuns_list"],
	])("finds an endpoint by the half %s of its name", async (query, name) => {
		const { result } = await callServedTool("search", { query })
		expect(result.structuredContent).toMatchObject({
			endpoints: expect.arrayContaining([expect.objectContaining({ name })]),
		})
	})

	it("adds no note when a search names no endpoint or finds the one it names", async () => {
		for (const query of ["agents_createAgent", "agents_create", "inbound_bindings", "zzznoentry"]) {
			const { result } = await callServedTool("search", { query, limit: 1 })
			expect(result.structuredContent, query).not.toHaveProperty("note")
		}
	})

	it("keeps an endpoint that matches only some of a plain request's words, best first", async () => {
		const names = async (query: string, path_prefix = "") => {
			const { result } = await callServedTool("search", { query, path_prefix, limit: 10 })
			return (
				result.structuredContent as { readonly endpoints: ReadonlyArray<{ readonly name: string }> }
			).endpoints.map(({ name }) => name)
		}
		const agents = await names("agents")
		expect(await names("agents zzznoentry")).toEqual(agents)
		expect(agents).not.toContain("webhooks_listWebhooks")
		const broader = await names("agents list webhooks")
		expect(broader).toContain("webhooks_listWebhooks")
		expect(broader).toContain("agents_listAgents")
		expect(await names("agents list webhooks", "/v1/agents")).not.toContain("webhooks_listWebhooks")
		const stop = await names("stop the running turn")
		expect(stop).toContain("sessions_sendSessionEvents")
		expect(stop.indexOf("sessions_sendSessionEvents")).toBeLessThan(
			stop.includes("sessions_deleteSession") ? stop.indexOf("sessions_deleteSession") : 10,
		)
		expect(await names("verify run command")).toContain("sessions_createRun")
		expect(await names("upload file to workspace")).toContain("sessions_writeWorkspaceFile")
		expect(await names("schedule a message for later")).toContain("sessions_sendSessionEvents")
	})

	it("permits GET on execute_read and strictly rejects writes", async () => {
		const ok = await callServedTool(
			"execute_read",
			{ calls: [{ method: "GET", path: "/v1/sessions", query: { limit: 10 } }] },
			() => ({ status: 200, body: { ok: true } }),
		)
		expect(ok.result.structuredContent).toEqual({
			results: [{ method: "GET", path: "/v1/sessions", status: 200, body: { ok: true } }],
		})
		const unnamed = await callServedTool("execute_read", { calls: [{ path: "/v1/sessions" }] })
		expect(unnamed.calls).toEqual([{ method: "GET", path: "/v1/sessions" }])
		for (const writeMethod of ["POST", "PUT", "PATCH", "DELETE", "HEAD"]) {
			const refused = await callServedTool("execute_read", {
				calls: [{ method: writeMethod, path: "/v1/sessions" }],
			})
			expect(refused.result.isError).toBe(true)
			expect(errorText(refused.result)).toMatch(/execute_read refuses non-read method/)
			expect(refused.calls).toEqual([])
		}
	})

	it("forwards separate scalar and repeated query values", async () => {
		const read = await callServedTool("execute_read", {
			calls: [{ method: "GET", path: "/v1/sessions", query: { statuses: ["idle", "running"] } }],
		})
		expect(read.queries).toEqual([
			[
				["statuses", "idle"],
				["statuses", "running"],
			],
		])
		const archive = { method: "POST", path: "/v1/agents/agnt_1/archive" }
		const write = await callServedTool(
			"execute_write",
			{ endpoints: [archive], calls: [{ ...archive, query: { version: 7 } }] },
			() => ({
				status: 409,
				body: { type: "error", error: { type: "conflict_error", message: "Stale version." } },
			}),
		)
		expect(write.queries).toEqual([[["version", "7"]]])
		expect(write.result.isError).toBe(true)
		expect(errorText(write.result)).toContain("Stale version.")
	})

	it.each([
		["?version=7", ""],
		["", "?version=7"],
		["?version=7", "?version=7"],
		["", "#hidden"],
		["?", ""],
		["", "#"],
	])(
		"rejects malformed archive declaration %s or call %s before any write",
		async (declaration, call) => {
			const create = { method: "POST", path: "/v1/sessions" }
			const archive = { method: "POST", path: "/v1/agents/agnt_1/archive" }
			const refused = await callServedTool("execute_write", {
				endpoints: [create, { ...archive, path: archive.path + declaration }],
				calls: [create, { ...archive, path: archive.path + call, query: { version: 8 } }],
			})
			expect(refused.result.isError).toBe(true)
			expect(errorText(refused.result)).toContain("non-canonical API path")
			expect(errorText(refused.result)).toContain("query")
			expect(errorText(refused.result)).not.toMatch(/version=7|hidden/)
			expect(refused.calls).toEqual([])
		},
	)

	it("blocks reads with embedded filters before any request", async () => {
		const refused = await callServedTool("execute_read", {
			calls: [
				{ method: "GET", path: "/v1/agents" },
				{ method: "GET", path: "/v1/sessions?limit=10" },
			],
		})
		expect(refused.result.isError).toBe(true)
		expect(refused.calls).toEqual([])
	})

	it("enforces declared { method, path }[] manifest at runtime on execute_write before issuing any call", async () => {
		const created = await callServedTool(
			"execute_write",
			{
				endpoints: [{ method: "POST", path: "/v1/sessions" }],
				calls: [{ method: "POST", path: "/v1/sessions", body: { agent: "agnt_1" } }],
			},
			() => ({ status: 201, body: { id: "sess_1" } }),
		)
		expect(created.result.structuredContent).toEqual({
			results: [{ method: "POST", path: "/v1/sessions", status: 201, body: { id: "sess_1" } }],
		})
		expect(created.calls).toHaveLength(1)

		const undeclared = await callServedTool("execute_write", {
			endpoints: [{ method: "POST", path: "/v1/sessions" }],
			calls: [
				{ method: "POST", path: "/v1/sessions", body: { agent: "agnt_1" } },
				{ method: "DELETE", path: "/v1/sessions/sess_1" },
			],
		})
		expect(errorText(undeclared.result)).toMatch(/Undeclared write call blocked/)
		expect(undeclared.calls).toEqual([])

		const disguised = await callServedTool("execute_write", {
			endpoints: [{ method: "POST", path: "/v1/sessions" }],
			calls: [{ method: "POST", path: "/v1/sessions/../agents" }],
		})
		expect(errorText(disguised.result)).toMatch(/non-canonical API path/)
		expect(disguised.calls).toEqual([])
	})

	it("lets a script find the decision model and ask it through execute_write", async () => {
		const { result } = await callServedTool("search", { query: "decision model", limit: 3 })
		const found = result.structuredContent as {
			readonly endpoints: ReadonlyArray<{ readonly name: string; readonly path: string }>
		}
		expect(found.endpoints[0]).toMatchObject({
			name: "decisions_createDecisions",
			path: "/v1/decisions",
		})
		const decisions = [
			{ input: "Refund my order.", question: { type: "yes_no", ask: "Is this a refund request?" } },
		]
		const asked = await callServedTool(
			"execute_write",
			{
				endpoints: [{ method: "POST", path: "/v1/decisions" }],
				calls: [{ method: "POST", path: "/v1/decisions", body: { decisions } }],
			},
			() => ({
				status: 200,
				body: { type: "decision_list", decisions: [{ answer: "yes", probability: 0.96 }] },
			}),
		)
		expect(asked.calls).toEqual([{ method: "POST", path: "/v1/decisions", body: { decisions } }])
		expect(asked.result.structuredContent).toMatchObject({
			results: [{ status: 200, body: { decisions: [{ answer: "yes" }] } }],
		})
	})

	it("rejects backslash traversal, encoded path delimiters/dots, semicolons, control characters, and non-canonical URLs", () => {
		const badPaths = [
			"/v1/agents?",
			"/v1/agents#",
			"/v1/agents?limit=10",
			"/v1/agents#fragment",
			String.raw`/v1/agents/x\..\..\sessions`,
			String.raw`/v1/agents/x\..\..\..\internal`,
			"/v1/agents/foo%2fbar",
			"/v1/agents/foo%2Fbar",
			"/v1/agents/foo%5cbar",
			"/v1/agents/foo%5Cbar",
			"/v1/agents/%2e%2e/sessions",
			"/v1/agents/x%2e/y",
			"/v1/agents/%2E",
			"/v1/agents/foo;bar=1",
			"/v1/agents/foo%3bbar=1",
			"/v1/agents/foo%3Bbar=1",
			"/v1/agents/foo%00bar",
			"/v1/agents/foo\u0000bar",
			"/v1/agents/foo\nbar",
			"/v1/agents/foo bar",
		]

		for (const badPath of badPaths) {
			expect(
				() => normalizeApiPath(badPath),
				`normalizeApiPath(${JSON.stringify(badPath)})`,
			).toThrow(/Invalid or non-canonical API path/)
		}
	})

	it("asks for a value when a path still holds a parameter from search", () => {
		expect(() => normalizeApiPath("/v1/sessions/{session_id}/fork")).toThrow(
			'Replace {session_id} in "/v1/sessions/{session_id}/fork" with its value.',
		)
	})

	it("matches catalog operation templates by preferring literal segments over wildcards regardless of order", () => {
		const catalog = [
			{ method: "DELETE", path: "/v1/api-keys/{api_key_id}" },
			{ method: "POST", path: "/v1/automations/{automation_id}" },
			{ method: "POST", path: "/v1/automations/test" },
			{ method: "GET", path: "/v1/{section}/items" },
			{ method: "GET", path: "/v1/agents/{item_id}" },
		] as const

		expect(findMatchingOperation(catalog, "DELETE", "/v1/api-keys/key_123")).toEqual({
			method: "DELETE",
			path: "/v1/api-keys/{api_key_id}",
		})
		expect(findMatchingOperation(catalog, "POST", "/v1/automations/test")).toEqual({
			method: "POST",
			path: "/v1/automations/test",
		})
		expect(findMatchingOperation(catalog, "POST", "/v1/automations/auto_123")).toEqual({
			method: "POST",
			path: "/v1/automations/{automation_id}",
		})
		// Equal literal count tie-breaks left-to-right (earlier literal beats earlier wildcard).
		expect(findMatchingOperation(catalog, "GET", "/v1/agents/items")).toEqual({
			method: "GET",
			path: "/v1/agents/{item_id}",
		})
	})
})
