import { SCRIPT_OUTPUT } from "../src/Workspace/WorkspacePolicy.ts"
import type { AgentToolInput } from "@checkfu/sdk/Api"
import { MAX_TOOL_INPUT_JSON_LENGTH } from "@checkfu/domain/Session"
import type { AssistantMessage, Api, Model, TranscriptContext } from "@earendil-works/pi-ai"
import { CodemodeSandbox } from "@earendil-works/pi-codemode"
import type { Extension } from "@earendil-works/pi-durable"
import { afterEach, describe, expect, it, vi } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Duration from "effect/Duration"
import * as Layer from "effect/Layer"
import type * as Schema from "effect/Schema"
import { HarnessTurnDeadlineMargin, HarnessTurnTimeout } from "../src/Harness/SessionHarness.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	SCRIPT_DEADLINE,
	SCRIPT_LIMITS,
	STORAGE_ROW_BYTES,
	actionsExtension,
	createPiTestRegistry,
	customToolsExtension,
	deadlineBeforeTurnEnds,
	loadWebTools,
	webExtension,
	loadToolSurface,
	mcpExtension,
	mcpRegistry,
	scriptOutputEnv,
	storedWrites,
} from "@checkfu/pi/testing/pi"
import { decodeAgentTools } from "@checkfu/pi/session-protocol"
import { withScriptBounds } from "@checkfu/pi/pi"
import type { PiWebBindings } from "@checkfu/pi/pi"
import type { ScriptDeadline, ScriptLimits } from "@checkfu/pi/testing/pi"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const lookup: Extension = {
	name: "probe",
	tools: [
		{
			name: "lookup",
			description: "Look a key up.",
			parameters: { type: "object", properties: { key: { type: "string" } } },
			replay: "safe",
			execute: (args) =>
				Promise.resolve({ output: [{ type: "text", text: `value of ${JSON.stringify(args)}` }] }),
		},
		{
			name: "cut",
			description: "Return output its own bounds already cut.",
			parameters: { type: "object", properties: {} },
			replay: "safe",
			execute: () =>
				Promise.resolve({
					output: [{ type: "text", text: "the beginning" }],
					diagnostics: [{ severity: "warn", code: "truncated", message: "Output truncated." }],
				}),
		},
		{
			name: "stall",
			description: "Never answers.",
			parameters: { type: "object", properties: {} },
			execute: (_args, _api, context) =>
				new Promise((_resolve, reject) => {
					context.abortSignal?.addEventListener("abort", () => reject(new Error("stopped")))
				}),
		},
	],
}

const tickets: Extension = {
	name: "tickets",
	namespace: { name: "tickets", description: "The support desk." },
	tools: [
		{
			name: "ticket_lookup",
			description: "Read a support ticket by its id.",
			parameters: { type: "object", properties: { id: { type: "string" } } },
			deferred: true,
			replay: "safe",
			execute: (args) =>
				Promise.resolve({ output: [{ type: "text", text: `ticket ${JSON.stringify(args)}` }] }),
		},
	],
}

const withToolSurface = await loadToolSurface()

const withSandbox = (
	extensions: ReadonlyArray<Extension>,
	deadline?: ScriptDeadline | (() => ScriptDeadline),
	failWrites = false,
	limits: ScriptLimits = SCRIPT_LIMITS,
) => {
	const sandboxes: Array<CodemodeSandbox> = []
	const files = new Map<string, string | Uint8Array>()
	const write = (path: string, content: string | Uint8Array) => {
		if (failWrites) {
			return Promise.reject(new Error("/workspace/.scripts is not a directory"))
		}
		files.set(path, content)
		return Promise.resolve(undefined)
	}
	return {
		files,
		env: scriptOutputEnv(SCRIPT_OUTPUT, write),
		registry: () => {
			const sandbox = withScriptBounds(new CodemodeSandbox(), limits)
			sandboxes.push(sandbox)
			const surface = withToolSurface(
				sandbox,
				extensions,
				deadline === undefined ? { limits } : { deadline, limits },
			)
			const registry = createPiTestRegistry()
			for (const extension of surface) {
				registry.install(extension)
			}
			return registry
		},
		close: () => Promise.all(sandboxes.map((sandbox) => sandbox.close())),
	}
}

const call = (model: Model<Api>, name: string, args: Schema.JsonObject): AssistantMessage => ({
	...makeAssistantReply(model, null, "", 3, 2),
	content: [{ type: "toolCall" as const, id: `call-${name}`, name, arguments: args }],
	stopReason: "toolUse",
})

const toolResults = (context: TranscriptContext) =>
	context.messages.filter((message) => message.role === "toolResult")

const runTurn = async (
	handler: (model: Model<Api>, context: TranscriptContext) => AssistantMessage,
	surface: ReturnType<typeof withSandbox>,
	agentFields?: { readonly tools?: ReadonlyArray<AgentToolInput> },
	turnLimit?: Duration.Input,
): Promise<ReadonlyArray<Schema.JsonObject>> => {
	const { layer, closeAll } = makePiDurableTestLayer(
		(model, context) => Promise.resolve(handler(model, context)),
		{ registry: surface.registry, executionEnv: surface.env },
	)
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const session = yield* createIdleSession(apiFetch, undefined, agentFields)
				yield* sendAndSettle(apiFetch, session.id, ["go"], 1)
				const events: Array<Schema.JsonObject> = []
				let token: string | null = null
				while (true) {
					const res = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events?limit=100${token === null ? "" : `&page=${encodeURIComponent(token)}`}`,
						headers: AUTH_HEADERS,
					})
					const body = (yield* Effect.promise(() => res.json())) as {
						readonly data: ReadonlyArray<Schema.JsonObject>

						readonly next_page: string | null
					}
					events.push(...body.data)
					if (body.next_page === null) {
						break
					}
					token = body.next_page
				}
				return events.filter((event) => String(event["type"]).startsWith("agent."))
			}).pipe(
				Effect.scoped,
				Effect.provide(
					turnLimit === undefined
						? layer
						: Layer.mergeAll(
								Layer.succeed(HarnessTurnTimeout, turnLimit),
								Layer.succeed(HarnessTurnDeadlineMargin, "0 millis"),
							).pipe(Layer.provideMerge(layer)),
				),
			),
		)
	} finally {
		await closeAll()
		await surface.close()
	}
}

const resultText = (event: Schema.JsonObject | undefined): string =>
	((event?.["content"] ?? []) as ReadonlyArray<{ readonly text: string }>)
		.map((block) => block.text)
		.join("")

const RATES = {
	rows: [
		{ code: "EUR", rate: 0.9 },
		{ code: "JPY", rate: 150 },
	],
}

const webSurface = async () => {
	const saved = new Map<string, string>()
	const fetched: Array<string> = []
	vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
		const url = typeof input === "string" ? input : "href" in input ? input.href : input.url
		fetched.push(url)
		return Promise.resolve(
			new Response(JSON.stringify(RATES), { headers: { "content-type": "application/json" } }),
		)
	})
	const ai = {
		toMarkdown: () => Promise.reject(new Error("not for JSON")),
	} as unknown as PiWebBindings["ai"]
	const web = await loadWebTools({ ai }, () => ({
		type: "limited",
		allow_mcp_servers: false,
		allow_package_managers: false,
		allowed_hosts: ["data.example.com"],
	}))
	const files: Extension = {
		name: "files",
		tools: [
			{
				name: "write",
				description: "Write a workspace file.",
				parameters: {
					type: "object",
					properties: { path: { type: "string" }, content: { type: "string" } },
				},
				execute: (args) => {
					const { path, content } = args as { readonly path: string; readonly content: string }
					saved.set(path, content)
					return Promise.resolve({ output: [{ type: "text", text: "saved" }] })
				},
			},
			{
				name: "deploy",
				description: "Deploy the site.",
				parameters: { type: "object", properties: {} },
				execute: () => Promise.resolve({ output: [{ type: "text", text: "deployed" }] }),
			},
		],
	}
	const gate = actionsExtension((name) =>
		name === "deploy" ? { server: "ops", tool: "deploy", permission: "ask" } : undefined,
	)
	return { saved, fetched, extensions: [webExtension(web, []), files, gate] }
}

describe("Code mode and tool search", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("downloads JSON, saves a changed copy, and stays inside the environment's hosts and approvals, in one script", async () => {
		const { saved, fetched, extensions } = await webSurface()
		let modelCalls = 0
		const events = await runTurn(
			(model, context) => {
				modelCalls += 1
				return toolResults(context).length === 0
					? call(model, "codemode", {
							code: [
								'const page = await tools.web_fetch({ url: "https://data.example.com/rates.json", format: "raw" });',
								'const body = page.content.slice(page.content.indexOf("{"), page.content.lastIndexOf("}") + 1);',
								"const rows = JSON.parse(body).rows.map((row) => `${row.code},${row.rate}`);",
								String.raw`await tools.write({ path: "/workspace/rates.csv", content: rows.join("\n") });`,
								'const blocked = await tools.web_fetch({ url: "https://other.example.org/x.json" }).then(() => "reached", (error) => String(error.message ?? error));',
								'const deploy = await tools.deploy({}).then(() => "ran", (error) => String(error.message ?? error));',
								"return { blocked, deploy };",
							].join("\n"),
						})
					: makeAssistantReply(model, null, "done", 3, 2)
			},
			withSandbox(extensions),
			{ tools: [{ type: "agent_toolset", configs: [{ name: "web_fetch", enabled: true }] }] },
		)
		expect(modelCalls).toBe(2)
		expect(fetched).toEqual(["https://data.example.com/rates.json"])
		expect(saved.get("/workspace/rates.csv")).toBe("EUR,0.9\nJPY,150")
		const result = resultText(events.find((event) => event["type"] === "agent.tool_result"))
		expect(result).toContain("does not let web_fetch reach other.example.org")
		expect(result).toContain("needs a person's approval, which a script cannot wait for")
		expect(result).not.toContain("ran")
	})

	it.each(["", '// @options: {"timeout_ms":5000}'])(
		"points to the submitted line and suggests a mistyped tool with header %s",
		async (header) => {
			const code = [header, 'const key = "alpha";', "return await tools.lookpu({ key });"]
				.filter(Boolean)
				.join("\n")
			const events = await runTurn(
				(model, context) =>
					toolResults(context).length === 0
						? call(model, "codemode", { code })
						: makeAssistantReply(model, null, "Done.", 5, 4),
				withSandbox([lookup]),
			)
			expect(events[1]).toMatchObject({ is_error: true })
			expect(resultText(events[1])).toContain("tools.lookup")
			expect(resultText(events[1])).toContain(
				header === "" ? "codemode.js:2:14" : "codemode.js:3:14",
			)
		},
	)

	it.each([
		{ schema: true, structured: true },
		{ schema: false, structured: true },
		{ schema: false, structured: false },
	])(
		"reads MCP results in a script (schema=$schema, structured=$structured)",
		async ({ schema, structured }) => {
			const binding = {
				name: "books",
				url: "https://example.org/mcp",
				credential_id: null,
				vault_id: null,
				catalog: true,
			}
			const tools = {
				status: "listed" as const,
				tools: [
					{
						name: "count",
						description: "Count pages",
						inputSchema: { type: "object" },
						annotations: { readOnlyHint: true },
						...(schema
							? { outputSchema: { type: "object", properties: { pages: { type: "integer" } } } }
							: {}),
					},
				],
			}
			const mcp = mcpExtension(binding, tools, mcpRegistry([{ binding, tools }]), async () => ({
				ok: true,
				content: [{ type: "text", text: "Two pages." }],
				...(structured ? { structuredContent: { pages: 2 } } : {}),
				isError: false,
			}))
			const code =
				'const book = await tools.mcp__books__count({}); return typeof book === "string" ? book : "Next page: " + (book.pages + 1);'
			const events = await runTurn(
				(model, context) =>
					toolResults(context).length === 0
						? call(model, "codemode", { code })
						: makeAssistantReply(model, null, "Done.", 5, 4),
				withSandbox([mcp]),
			)
			expect(resultText(events[1])).toContain(structured ? "Next page: 3" : "Two pages.")
		},
	)

	it("runs a script that calls the session's tools and logs it as one call", async () => {
		const code = [
			'const a = await tools.lookup({ key: "alpha" });',
			'const b = await tools.lookup({ key: "beta" });',
			'return [a, b].join(" + ");',
		].join("\n")
		const events = await runTurn(
			(model, context) =>
				toolResults(context).length === 0
					? call(model, "codemode", { code })
					: makeAssistantReply(model, null, "Done.", 5, 4),
			withSandbox([lookup]),
		)

		expect(events.map((event) => event["type"])).toEqual([
			"agent.tool_use",
			"agent.tool_result",
			"agent.message",
		])
		expect(events[0]).toMatchObject({ name: "codemode", input: { code } })
		expect(events[1]).toMatchObject({ tool_use_id: events[0]?.["tool_use_id"], is_error: false })
		expect(resultText(events[1])).toContain('value of {"key":"alpha"} + value of {"key":"beta"}')
		expect(events[1]?.["machine"]).toBeUndefined()
	})

	it("reports the machine time of a script's calls that ran in the machine, from the first start, in all", async () => {
		const ran: Extension = {
			name: "machine",
			tools: [
				{
					name: "bash",
					description: "Run a command in the machine.",
					parameters: {
						type: "object",
						properties: { at: { type: "string" }, ms: { type: "number" } },
					},
					execute: (args) => {
						const { at, ms } = args as { readonly at: string; readonly ms: number }
						return Promise.resolve({
							output: [{ type: "text", text: "ran" }],
							details: { checkfu_machine: { started_at: at, duration_ms: ms } },
						})
					},
				},
			],
		}
		const code = [
			'await tools.bash({ at: "2026-01-01T00:00:02.000Z", ms: 30 });',
			'await tools.lookup({ key: "between" });',
			'await tools.bash({ at: "2026-01-01T00:00:01.000Z", ms: 7 });',
			'return "done";',
		].join("\n")
		const events = await runTurn(
			(model, context) =>
				toolResults(context).length === 0
					? call(model, "codemode", { code })
					: makeAssistantReply(model, null, "Done.", 5, 4),
			withSandbox([lookup, ran]),
		)
		const [result] = events.filter((event) => event["type"] === "agent.tool_result")
		expect(result).toMatchObject({
			is_error: false,
			machine: { started_at: "2026-01-01T00:00:01.000Z", duration_ms: 37 },
		})
	})

	const answering =
		(seen: Array<string>, code: string) => (model: Model<Api>, context: TranscriptContext) => {
			const results = toolResults(context)
			if (results.length === 0) {
				return call(model, "codemode", { code })
			}
			for (const message of results) {
				seen.push(message.content.map((part) => (part.type === "text" ? part.text : "")).join(""))
			}
			return makeAssistantReply(model, null, "Done.", 5, 4)
		}

	const settlesWithin = async (code: string, surface = withSandbox([lookup])) => {
		const written = storedWrites.length
		const seen: Array<string> = []
		const events = await runTurn(answering(seen, code), surface)
		expect(events.at(-1)?.["type"]).toBe("agent.message")
		for (const write of storedWrites.slice(written)) {
			expect(write.bytes, write.kind).toBeLessThanOrEqual(STORAGE_ROW_BYTES)
		}
		return { events, seen: seen.join("") }
	}

	const over = SCRIPT_LIMITS.resultBytes + 1024

	it.each([
		["text", `text("x".repeat(${over})); return "ok"`],
		["value", `return "x".repeat(${over})`],
		["error", `throw new Error("\\u0001".repeat(${over}))`],
		["image", `image("data:image/png;base64,iVBORw0KGgoA" + "A".repeat(${over})); return "drew"`],
	])(
		"replaces a script result whose %s is past the budget with one error, and the turn settles",
		async (_kind, code) => {
			const { events, seen } = await settlesWithin(code)
			const [ran] = events.filter((event) => event["type"] === "agent.tool_result")
			expect(ran).toMatchObject({ is_error: true })
			expect(seen).toContain(`the limit is ${SCRIPT_LIMITS.resultBytes}`)
			expect(seen).toContain("Write large output to a file in /workspace")
		},
	)

	it.each([
		[
			"passes too many argument bytes in one call",
			`await tools.lookup({ key: "x".repeat(${SCRIPT_LIMITS.callArgumentBytes + 1}) })\nreturn "finished"`,
			String(SCRIPT_LIMITS.callArgumentBytes),
		],
		[
			"passes too many argument bytes in total",
			`for (let index = 0; index < 3; index++) await tools.lookup({ key: "x".repeat(${SCRIPT_LIMITS.callArgumentBytes - 64}) })\nreturn "finished"`,
			String(SCRIPT_LIMITS.argumentBytes),
		],
		[
			"makes too many tool calls",
			`for (let index = 0; index < ${SCRIPT_LIMITS.toolCalls + 6}; index++) await tools.lookup({ key: String(index) })\nreturn "finished"`,
			`${SCRIPT_LIMITS.toolCalls} tool calls`,
		],
	])("ends a script that %s with its error, and the turn settles", async (_name, code, limit) => {
		const { events, seen } = await settlesWithin(code)
		const [ran] = events.filter((event) => event["type"] === "agent.tool_result")
		expect(ran).toMatchObject({ is_error: true })
		expect(seen).toContain("The script was stopped")
		expect(seen).toContain(limit)
		expect(seen).not.toContain("finished")
		expect(events.filter((event) => event["type"] === "agent.tool_use")).toHaveLength(1)
	})

	it("caps the output budget a script asks for, so Pi cuts and saves its text within one row", async () => {
		const code = `// @options: {"max_output_tokens": 1000000}\ntext("é".repeat(${4 * SCRIPT_LIMITS.maxOutputTokens + 50_000})); return "ok"`
		const surface = withSandbox([lookup])
		const { events, seen } = await settlesWithin(code, surface)
		expect(seen).toContain("[Full output: /workspace/.scripts/")
		const [ran] = events.filter((event) => event["type"] === "agent.tool_result")
		expect(ran?.["truncated"]).toBe(true)
		expect(
			[...surface.files.values()].some(
				(content) => typeof content === "string" && content.includes("é".repeat(1000)),
			),
		).toBe(true)
	})

	it("keeps a script's result when its full output cannot be saved", async () => {
		const code = `text("x".repeat(${4 * SCRIPT_LIMITS.maxOutputTokens + 50_000})); return "ok"`
		const seen: Array<string> = []
		const events = await runTurn(answering(seen, code), withSandbox([lookup], undefined, true))
		expect(events.at(-1)?.["type"]).toBe("agent.message")
		expect(seen.join("")).toContain("Could not save the full output")
		expect(seen.join("")).toContain("x".repeat(1000))
	})

	it("runs the code tool on its own in a round, so two scripts never race on the store", async () => {
		const surface = withSandbox([lookup])
		const tool = surface
			.registry()
			.snapshot()
			.tools()
			.find(({ tool: registered }) => registered.name === "codemode")
		expect(tool?.tool.executionMode).toBe("sequential")
		await surface.close()
	})

	it("keeps no store writes of multibyte text that would pass the store's budget", async () => {
		const half = Math.ceil(SCRIPT_LIMITS.storeBytes / 6) + 1
		const code = `store("a", "漢".repeat(${half})); store("b", "漢".repeat(${half})); return "kept"`
		const { events, seen } = await settlesWithin(code)
		const [ran] = events.filter((event) => event["type"] === "agent.tool_result")
		expect(ran).toMatchObject({ is_error: true })
		expect(seen).toContain("store() writes were not kept")
	})

	it("saves a small image to a file the script's result names", async () => {
		const code = `image("data:image/png;base64,iVBORw0KGgo="); return "drew"`
		const surface = withSandbox([lookup])
		const seen: Array<string> = []
		const events = await runTurn(answering(seen, code), surface)
		expect(events.at(-1)?.["type"]).toBe("agent.message")
		expect(seen.join("")).toContain("[Image saved to /workspace/.scripts/")
		const saved = [...surface.files.entries()].find(([path]) => path.endsWith(".png"))
		expect(saved?.[1]).toBeInstanceOf(Uint8Array)
	})

	it("runs a script longer than the log keeps and marks the logged input cut", async () => {
		const code = `const pad = "${"x".repeat(MAX_TOOL_INPUT_JSON_LENGTH)}";\nreturn pad.length;`
		const events = await runTurn(
			(model, context) =>
				toolResults(context).length === 0
					? call(model, "codemode", { code })
					: makeAssistantReply(model, null, "Done.", 5, 4),
			withSandbox([lookup]),
		)

		expect(events[0]).toMatchObject({ name: "codemode", input: {}, truncated: true })
		expect(events[1]).toMatchObject({ is_error: false })
		expect(resultText(events[1])).toContain(String(MAX_TOOL_INPUT_JSON_LENGTH))
	})

	it("does not offer tool search when no tool is deferred", async () => {
		const events = await runTurn(
			(model, context) =>
				toolResults(context).length === 0
					? call(model, "tool_search", { query: "ticket" })
					: makeAssistantReply(model, null, "Done.", 5, 4),
			withSandbox([lookup]),
		)

		expect(events[1]).toMatchObject({ is_error: true })
	})

	it("keeps a deferred tool from the model until tool search loads it", async () => {
		const events = await runTurn(
			(model, context) => {
				switch (toolResults(context).length) {
					case 0:
						return call(model, "ticket_lookup", { id: "T-1" })
					case 1:
						return call(model, "tool_search", { query: "support ticket" })
					case 2:
						return call(model, "ticket_lookup", { id: "T-1" })
					default:
						return makeAssistantReply(model, null, "Done.", 5, 4)
				}
			},
			withSandbox([lookup, tickets]),
		)

		const results = events.filter((event) => event["type"] === "agent.tool_result")
		expect(results[0]).toMatchObject({ is_error: true })
		expect(resultText(results[0])).toContain(
			"ticket_lookup is not loaded yet. Call tool_search with words from its name or description to load it",
		)
		expect(results[1]).toMatchObject({ is_error: false })
		expect(resultText(results[1])).toContain("ticket_lookup")
		expect(results[2]).toMatchObject({ is_error: false })
		expect(resultText(results[2])).toContain('ticket {"id":"T-1"}')
	})

	it("declares a deferred custom tool only once tool search has loaded it", async () => {
		const declared: Array<ReadonlyArray<string>> = []
		const saved = Array.from({ length: 64 }, (_, index) => ({
			type: "custom",
			name: `crm_${index}`,
			description: index === 7 ? "Refund an invoice." : "Read a record.",
			input_schema: { type: "object", description: "x".repeat(15_000) },
			deferred: index > 0,
		}))
		await runTurn(
			(model, context) => {
				const names = context.messages.flatMap((message) =>
					message.role === "system" ? (message.toolsAdded ?? []).map(({ name }) => name) : [],
				)
				declared.push(names.filter((name) => name.startsWith("crm_")))
				return declared.length === 1
					? call(model, "tool_search", { query: "refund invoice", limit: 1 })
					: makeAssistantReply(model, null, "Done.", 5, 4)
			},
			withSandbox([
				customToolsExtension(
					decodeAgentTools(JSON.stringify(saved)).filter((tool) => tool.type === "custom"),
				),
			]),
		)

		expect(declared).toEqual([["crm_0"], ["crm_0", "crm_7"]])
	})

	it("lets a script find and call a deferred tool that was never loaded", async () => {
		const code = [
			'const [found] = await searchTools("support ticket");',
			'return found.name + ": " + (await tools.ticket_lookup({ id: "T-2" }));',
		].join("\n")
		const events = await runTurn(
			(model, context) =>
				toolResults(context).length === 0
					? call(model, "codemode", { code })
					: makeAssistantReply(model, null, "Done.", 5, 4),
			withSandbox([lookup, tickets]),
		)

		expect(events[1]).toMatchObject({ is_error: false })
		expect(resultText(events[1])).toContain('ticket_lookup: ticket {"id":"T-2"}')
	})

	it.each([
		[
			"a script that names no deadline",
			"await tools.stall({});",
			{ defaultMs: 200, maxMs: 60_000 },
		],
		[
			"a script that asks for more than the cap",
			'// @options: {"timeout_ms": 600000}\nawait tools.stall({});',
			{ defaultMs: 60_000, maxMs: 200 },
		],
	])("ends %s at the deadline", async (_name, code, deadline) => {
		const events = await runTurn(
			(model, context) =>
				toolResults(context).length === 0
					? call(model, "codemode", { code })
					: makeAssistantReply(model, null, "Done.", 5, 4),
			withSandbox([lookup], deadline),
		)

		expect(events[1]).toMatchObject({ is_error: true })
		expect(resultText(events[1])).toContain("timed out")
		expect(events[2]).toMatchObject({ content: [{ type: "text", text: "Done." }] })
	})

	it("ends a script that asks for fifteen minutes when its turn has only a moment left", async () => {
		const turnEndsAt = Date.now() + 300
		const events = await runTurn(
			(model, context) =>
				toolResults(context).length === 0
					? call(model, "codemode", {
							code: '// @options: {"timeout_ms": 900000}\nawait tools.stall({});',
						})
					: makeAssistantReply(model, null, "Done.", 5, 4),
			withSandbox([lookup], () => deadlineBeforeTurnEnds(SCRIPT_DEADLINE, turnEndsAt, Date.now())),
		)

		expect(events[1]).toMatchObject({ is_error: true })
		expect(resultText(events[1])).toContain("timed out")
	})

	it("ends a script its turn's time limit cuts short early enough for the turn to answer", async () => {
		// Past the turn's abort at three seconds: only the time kept for the answer stops the script first.
		const turnEndsAt = Date.now() + 5000
		const events = await runTurn(
			(model, context) =>
				toolResults(context).length === 0
					? call(model, "codemode", {
							code: '// @options: {"timeout_ms": 900000}\nawait tools.stall({});',
						})
					: makeAssistantReply(model, null, "Done.", 5, 4),
			withSandbox([lookup], () => deadlineBeforeTurnEnds(SCRIPT_DEADLINE, turnEndsAt, Date.now())),
			undefined,
			"3 seconds",
		)

		expect(events[1]).toMatchObject({ is_error: true })
		expect(resultText(events[1])).toContain("Script timed out")
		expect(events[2]).toMatchObject({ content: [{ type: "text", text: "Done." }] })
	})
})

describe("a script's deadline", () => {
	it("is five minutes by default and up to fifteen minutes when the turn lasts that long", () => {
		const now = 1_000_000
		expect(SCRIPT_DEADLINE).toEqual({ defaultMs: 300_000, maxMs: 900_000 })
		expect(deadlineBeforeTurnEnds(SCRIPT_DEADLINE, undefined, now)).toEqual(SCRIPT_DEADLINE)
		expect(deadlineBeforeTurnEnds(SCRIPT_DEADLINE, now + 3_600_000, now)).toEqual(SCRIPT_DEADLINE)
	})

	it("never runs past the end of its turn", () => {
		const now = 1_000_000
		// A quarter of the turn's last minute is kept for the model to answer after the script.
		expect(deadlineBeforeTurnEnds(SCRIPT_DEADLINE, now + 60_000, now)).toEqual({
			defaultMs: 45_000,
			maxMs: 45_000,
		})
		expect(deadlineBeforeTurnEnds(SCRIPT_DEADLINE, now + 600_000, now)).toEqual({
			defaultMs: 300_000,
			maxMs: 540_000,
		})
		expect(deadlineBeforeTurnEnds(SCRIPT_DEADLINE, now + 8000, now)).toEqual({
			defaultMs: 3000,
			maxMs: 3000,
		})
		expect(deadlineBeforeTurnEnds(SCRIPT_DEADLINE, now - 5, now)).toEqual({
			defaultMs: 1000,
			maxMs: 1000,
		})
	})
})
