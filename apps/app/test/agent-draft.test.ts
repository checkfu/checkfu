import { duplicateJsonMember } from "@checkfu/authoring/json-members"
import { bodyOf, changesFrom, editSourceBody } from "../src/agent-draft-write.ts"
import { rebase } from "../src/agent-rebase.ts"
import { AgentTool } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import type { JsonAgent } from "@checkfu/sdk/client"
import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import {
	draftOf,
	emptyDraft,
	hasProblems,
	newServer,
	problemsOf,
	withoutServer,
	withServer,
} from "../src/agent-draft.ts"
import type { AgentDraft, ServerDraft } from "../src/agent-draft.ts"
import { Draft } from "../src/effect-ui/AgentData.ts"

const savedTools = Schema.decodeUnknownSync(Schema.Array(AgentTool))

const agent = (
	version: number,
	fields: Partial<
		Pick<JsonAgent, "name" | "system" | "description" | "metadata" | "mcp_servers" | "tools">
	>,
): JsonAgent => ({
	type: "agent",
	metadata: {},
	draft: null,
	id: "agent_1",
	version,
	name: " Padded ",
	model: { id: "claude-sonnet-5-5" },
	system: "Be brief.",
	description: null,
	mcp_servers: [],
	skills: [],
	subagents: null,
	tools: [],
	created_at: "2026-11-24T00:00:00.000Z",
	updated_at: "2026-11-24T00:00:00.000Z",
	archived_at: null,
	...fields,
})

describe("agent drafts", () => {
	const tool = (name: string, description = name) => ({
		type: "custom" as const,
		name,
		description,
		input_schema: { type: "object", properties: { details: { type: "string" } } },
	})

	it("merges independent edits, additions and removals of custom tools", () => {
		const first = tool("first")
		const second = tool("second")
		const current = [tool("new"), { ...second, description: "remote" }, first]
		const base = agent(1, { tools: [first, second, tool("deleted")] })
		const draft = draftOf(base)
		const mine = {
			...draft,
			customTools: draft.customTools.map((value) =>
				value.name === first.name ? { ...value, description: "local" } : value,
			),
		}
		const latest = agent(2, { tools: current })
		const result = rebase(base, mine, latest)
		expect(result.overlapping).toEqual([])
		expect(changesFrom(latest, result.draft)).toEqual({
			mcp_servers: [],
			tools: [...current.slice(0, 2), { ...first, description: "local" }],
		})
		expect(changesFrom(latest, rebase(base, draft, latest).draft)).toEqual({})
	})

	it("keeps a concurrent reasoning effort when an older draft edits the model ID", () => {
		const base = agent(1, {})
		const latest = { ...base, version: 2, model: { ...base.model, effort: "medium" as const } }
		const draft = { ...draftOf(base), model: "review-model" }
		const merged = rebase(base, draft, latest)
		expect(merged.overlapping).toEqual([])
		expect(changesFrom(latest, merged.draft)).toEqual({
			model: { id: "review-model", effort: "medium" },
		})

		const competing = rebase(base, { ...draft, modelEffort: "high" }, latest)
		expect(competing.overlapping).toEqual(["reasoning effort"])
		expect(changesFrom(latest, competing.draft)).toEqual({
			model: { id: "review-model", effort: "high" },
		})
	})

	it("preserves a saved rename while merging a remote field and reports competing definitions", () => {
		const first = tool("first")
		const base = agent(1, { tools: [first] })
		const draft = draftOf(base)
		const mine = { ...draft, customTools: [{ ...draft.customTools[0]!, name: "renamed" }] }
		const latest = agent(2, { tools: [{ ...first, description: "remote" }] })
		const result = rebase(base, mine, latest)
		expect(result.overlapping).toEqual([])
		expect(changesFrom(latest, result.draft)).toEqual({
			mcp_servers: [],
			tools: [{ ...first, name: "renamed", description: "remote" }],
		})
		const competing = agent(2, { tools: [{ ...first, name: "other" }] })
		expect(rebase(base, mine, competing).overlapping).toEqual(["custom tool first"])
		expect(rebase(base, mine, agent(2, { tools: [] })).overlapping).toEqual(["custom tool first"])
	})

	it.each(["{", '{ "type": "object", "additionalProperties": false }'])(
		"retains the locally entered schema text through a concurrent description edit (%s)",
		(schema) => {
			const first = tool("first")
			const base = agent(1, { tools: [first] })
			const draft = draftOf(base)
			const edited = { ...draft, customTools: [{ ...draft.customTools[0]!, schema }] }
			const latest = agent(2, { tools: [{ ...first, description: "Remote change" }] })
			const result = rebase(base, edited, latest)
			expect(result.overlapping).toEqual([])
			expect(result.draft.customTools).toMatchObject([
				{ name: "first", description: "Remote change", schema },
			])
		},
	)

	it.each([false, true])(
		"keeps the local text when a rebase selects the same schema value (%s)",
		(bothEdited) => {
			const first = tool("first")
			const base = agent(1, { tools: [first] })
			const draft = draftOf(base)
			const input_schema = bothEdited
				? { ...first.input_schema, additionalProperties: false }
				: first.input_schema
			const schema = JSON.stringify(input_schema)
			const mine = { ...draft, customTools: [{ ...draft.customTools[0]!, schema }] }
			const latest = agent(2, { tools: [{ ...first, description: "Remote change", input_schema }] })
			const result = rebase(base, mine, latest)
			expect(result.overlapping).toEqual([])
			expect(result.draft.customTools).toMatchObject([{ description: "Remote change", schema }])
			expect(changesFrom(latest, result.draft)).toEqual({})
		},
	)

	it("keeps every invalid draft row when several tools have the same name", () => {
		const base = agent(1, { tools: [tool("first"), tool("second")] })
		const draft = draftOf(base)
		const edited = {
			...draft,
			customTools: [
				{ ...draft.customTools[0]!, name: "second" },
				draft.customTools[1]!,
				{ name: "second", schema: "{}", description: "unsaved" },
			],
		}
		const latest = agent(2, { tools: [tool("first"), tool("second", "Teammate edit")] })
		const result = rebase(base, edited, latest)
		expect(result.draft.customTools).toEqual(edited.customTools)
		expect(result.overlapping).toEqual(["custom tool second"])
		expect(hasProblems(problemsOf(result.draft, duplicateJsonMember))).toBe(true)
	})

	it("keeps both definitions when independent renames converge on one name", () => {
		const first = tool("first")
		const second = tool("second")
		const base = agent(1, { tools: [first, second] })
		const draft = draftOf(base)
		const mine = {
			...draft,
			customTools: [
				{ ...draft.customTools[0]!, name: "shared" },
				{ ...draft.customTools[1]!, description: "Local second description" },
			],
		}
		const latest = agent(2, { tools: [first, { ...second, name: "shared" }] })
		const result = rebase(base, mine, latest)
		expect(result.conflictingToolNames).toEqual(["shared"])
		expect(result.draft.customTools).toMatchObject([
			{ name: "shared", description: "first" },
			{ name: "shared", description: "Local second description" },
		])
		expect(hasProblems(problemsOf(result.draft, duplicateJsonMember))).toBe(true)
	})

	it("preserves a quoted YAML description when a teammate changes its input schema", () => {
		const first = tool("first")
		const base = agent(1, { tools: [first] })
		const description = "  Keep this wording.  "
		const mine = draftOf(agent(1, { tools: [{ ...first, description }] }))
		const input_schema = { type: "object", additionalProperties: false }
		const latest = agent(2, { tools: [{ ...first, input_schema }] })
		const result = rebase(base, mine, latest)
		expect(result.overlapping).toEqual([])
		expect(changesFrom(latest, result.draft)).toEqual({
			mcp_servers: [],
			tools: [{ ...first, description, input_schema }],
		})
	})

	it("keeps an OpenAPI toolset it cannot edit through an edit and a concurrent change", () => {
		const billing = {
			type: "openapi_toolset" as const,
			name: "billing",
			base_url: "https://billing.example.com/v1",
			operations: [
				{
					name: "getInvoice",
					description: "Read one invoice",
					method: "get" as const,
					path: "/invoices",
					parameters: [],
					input_schema: { type: "object" },
				},
			],
		}
		const saved = agent(1, { tools: [billing] })
		const draft = { ...draftOf(saved), name: "Renamed" }
		expect(editSourceBody(draft).tools).toEqual([billing])
		expect(changesFrom(saved, draft)).toEqual({ name: "Renamed" })
		const latest = agent(2, { system: "Be thorough.", tools: [billing] })
		expect(editSourceBody(rebase(saved, draft, latest).draft).tools).toEqual([billing])
	})

	it("writes only changed metadata keys, including explicit clears", () => {
		const saved = agent(1, { metadata: { team: "reports", remove: "old" } })
		const base = draftOf(saved)
		expect(changesFrom(saved, base)).toEqual({})
		expect(changesFrom(saved, { ...base, metadata: { team: "reports", add: "new" } })).toEqual({
			metadata: { remove: null, add: "new" },
		})
		expect(changesFrom(saved, { ...base, metadata: {} })).toEqual({
			metadata: { team: null, remove: null },
		})
		expect(changesFrom(agent(1, {}), { ...base, metadata: {} })).toEqual({})
	})

	it("keeps authored OpenAPI changes and merges unrelated latest metadata", () => {
		const saved = agent(1, { metadata: { team: "reports", clear: "old" } })
		const tools = [
			{
				type: "openapi_toolset",
				name: "reports",
				document_url: "https://reports.example/openapi.json",
			},
		] as const
		const mine = draftOf({
			...editSourceBody(draftOf(saved)),
			metadata: { team: "support" },
			tools,
		})
		const latest = agent(2, { metadata: { team: "reports", clear: "old", region: "eu" } })
		const rebased = rebase(saved, mine, latest)
		expect(rebased.overlapping).toEqual([])
		expect(changesFrom(latest, rebased.draft)).toEqual({
			metadata: { team: "support", clear: null },
			mcp_servers: [],
			tools,
		})
		expect(editSourceBody(rebased.draft).metadata).toEqual({ team: "support", region: "eu" })
	})

	it("reports conflicting metadata changes on the same key and preserves matching edits", () => {
		const saved = agent(1, { metadata: { team: "reports", owner: "Sam" } })
		const base = draftOf(saved)
		const mine = { ...base, metadata: { owner: "Pat" } }
		const latest = agent(2, { metadata: { team: "support", owner: "Pat" } })
		const rebased = rebase(saved, mine, latest)
		expect(rebased.overlapping).toEqual(["metadata"])
		expect(changesFrom(latest, rebased.draft)).toEqual({ metadata: { team: null } })
	})

	it("rebases an authored import while preserving other additions and removals", () => {
		const compiled = (name: string) =>
			({
				type: "openapi_toolset",
				name,
				base_url: "https://reports.example",
				operations: [
					{
						name: "listReports",
						description: "List reports.",
						method: "get",
						path: "/reports",
						parameters: [],
						input_schema: { type: "object" },
					},
				],
			}) as const
		const first = compiled("first")
		const removed = compiled("removed")
		const added = compiled("added")
		const base = agent(1, { tools: [first, removed] })
		const latest = agent(2, { tools: [first, added] })
		const original = editSourceBody(draftOf(base))
		const authored = {
			type: "openapi_toolset",
			name: first.name,
			document_url: "https://reports.example/openapi.json",
		} as const
		const mine = draftOf({ ...original, tools: [removed, authored] })
		const rebased = rebase(base, mine, latest)
		expect(rebased.overlapping).toEqual([])
		expect(changesFrom(latest, rebased.draft).tools).toEqual([authored, added])

		const overlapping = agent(2, { tools: [{ ...first, base_url: "https://example.org" }, added] })
		expect(rebase(base, mine, overlapping).overlapping).toEqual(["OpenAPI tool first"])
	})

	it("keeps the built-in tool configuration through an edit and a concurrent change", () => {
		const lookup = tool("lookup")
		const builtins = {
			type: "agent_toolset" as const,
			configs: [{ name: "bash" as const, enabled: false }],
		}
		const saved = agent(1, { tools: [builtins, lookup] })
		const decoded = Schema.decodeUnknownSync(Draft)
		const draft = decoded({ ...draftOf(saved), name: "Renamed" })
		expect(editSourceBody(draft).tools).toEqual([builtins, lookup])
		expect(changesFrom(saved, draft)).toEqual({ name: "Renamed" })
		const moved = {
			...builtins,
			default_config: { permission_policy: { type: "always_ask" as const } },
		}
		const latest = agent(2, { system: "Be thorough.", tools: [moved, lookup] })
		expect(editSourceBody(rebase(saved, draft, latest).draft).tools).toEqual([moved, lookup])
	})

	it("keeps a browser toolset it cannot edit through an edit and a concurrent change", () => {
		const lookup = tool("lookup")
		const browser = {
			type: "browser_toolset" as const,
			configs: [{ name: "browser" as const, permission_policy: { type: "always_ask" as const } }],
		}
		const saved = agent(1, { tools: [lookup, browser] })
		const decoded = Schema.decodeUnknownSync(Draft)
		const draft = decoded({ ...draftOf(saved), name: "Renamed" })
		expect(editSourceBody(draft).tools).toEqual([lookup, browser])
		expect(changesFrom(saved, draft)).toEqual({ name: "Renamed" })
		const moved = { type: "browser_toolset" as const }
		const latest = agent(2, { system: "Be thorough.", tools: [lookup, moved] })
		expect(editSourceBody(rebase(saved, draft, latest).draft).tools).toEqual([lookup, moved])
	})

	it("keeps a workspace tool policy edit on rebase and names a competing policy change", () => {
		const initial = {
			type: "agent_toolset",
			configs: [{ name: "bash", enabled: false }],
		} as const
		const original = agent(1, { tools: [initial] })
		const policy = {
			...initial,
			configs: [...initial.configs, { name: "write", permission_policy: { type: "always_ask" } }],
		} as const
		const mine = { ...draftOf(original), builtins: policy }
		const latest = agent(2, { system: "Confirm before publishing.", tools: [initial] })
		const rebased = rebase(original, mine, latest)
		expect(rebased.overlapping).toEqual([])
		expect(rebased.draft.system).toBe(latest.system)
		expect(changesFrom(latest, rebased.draft)).toEqual({ mcp_servers: [], tools: [policy] })

		const moved = agent(2, {
			tools: [{ ...initial, default_config: { enabled: false } }],
		})
		expect(rebase(original, mine, moved).overlapping).toEqual(["workspace tool policies"])
	})

	it("keeps built-in tool settings the form has no editor for through a saved draft", () => {
		const base = agent(1, {})
		// A setting this dashboard does not know, as a newer API could return it.
		const builtins = {
			type: "agent_toolset",
			configs: [{ name: "read", enabled: false, future_setting: ["example.com"] }],
		}
		const draft = Schema.decodeUnknownSync(Draft)({ ...draftOf(base), builtins })
		expect(editSourceBody(draft).tools).toEqual([builtins])
	})

	it("sends nothing for an unedited agent, even with padding in its name", () => {
		const base = agent(1, {})
		expect(changesFrom(base, draftOf(base))).toEqual({})
	})

	it("normalizes only the fields the user changed", () => {
		const base = agent(1, {})
		expect(changesFrom(base, { ...draftOf(base), description: "Helps" })).toEqual({
			description: "Helps",
		})
		expect(changesFrom(base, { ...draftOf(base), name: "  Renamed  " })).toEqual({
			name: "Renamed",
		})
	})

	it("sets, keeps and clears the agent's commit author", () => {
		const base = agent(1, {})
		const author = { name: "Release Bot", email: "release-bot@example.com" }
		expect(
			changesFrom(base, {
				...draftOf(base),
				gitIdentity: { name: " Release Bot ", email: author.email },
			}),
		).toEqual({ git_identity: author })
		const withAuthor = { ...agent(2, {}), git_identity: author }
		expect(draftOf(withAuthor).gitIdentity).toEqual(author)
		expect(changesFrom(withAuthor, draftOf(withAuthor))).toEqual({})
		expect(editSourceBody(draftOf(withAuthor)).git_identity).toEqual(author)
		expect(
			changesFrom(withAuthor, { ...draftOf(withAuthor), gitIdentity: { name: "", email: "" } }),
		).toEqual({ git_identity: null })
		expect(bodyOf({ ...emptyDraft, name: "Bot", model: "m" })).not.toHaveProperty("git_identity")
		expect(Schema.decodeSync(Draft)(draftOf(withAuthor)).gitIdentity).toEqual(author)
	})

	it("keeps a commit author edit on rebase and names a competing one", () => {
		const base = agent(1, {})
		const mine = { name: "Mine", email: "mine@example.com" }
		const draft = { ...draftOf(base), gitIdentity: mine }
		const rebased = rebase(base, draft, agent(2, { name: "Theirs" }))
		expect(rebased.draft.gitIdentity).toEqual(mine)
		expect(changesFrom(agent(2, { name: "Theirs" }), rebased.draft)).toEqual({ git_identity: mine })
		const competing = rebase(base, draft, {
			...agent(2, {}),
			git_identity: { name: "Theirs", email: "theirs@example.com" },
		})
		expect(competing.overlapping).toEqual(["commit author"])
	})

	it("applies the user's edits to a newer version and names the fields both changed", () => {
		const base = agent(1, {})
		const draft = { ...draftOf(base), system: "Be thorough.", description: "Mine" }
		const latest = agent(2, { system: "Be kind.", name: "Theirs" })
		const rebased = rebase(base, draft, latest)
		expect(rebased.draft).toEqual({
			...draftOf(latest),
			system: "Be thorough.",
			description: "Mine",
		})
		expect(rebased.overlapping).toEqual(["system prompt"])
		expect(rebased.orphaned).toEqual([])
		expect(changesFrom(latest, rebased.draft)).toEqual({
			system: "Be thorough.",
			description: "Mine",
		})
	})
})

const rowNamed = (draft: AgentDraft, name: string): ServerDraft => {
	const found = draft.servers.find((server) => server.name === name)
	if (found === undefined) {
		throw new Error(`No server row named ${name}.`)
	}
	return found
}

const tooled = agent(4, {
	mcp_servers: [
		{ type: "url", name: "github", url: "https://mcp.github.com/mcp" },
		{ type: "url", name: "linear", url: "https://mcp.linear.app/mcp" },
	],
	tools: [
		{
			type: "mcp_toolset",
			mcp_server_name: "github",
			default_config: { permission_policy: { type: "always_ask" } },
			configs: [{ name: "search_code", permission_policy: { type: "always_allow" } }],
		},
		{
			type: "custom",
			name: "lookup_customer",
			description: "Find a customer by email.",
			input_schema: { type: "object", properties: { email: { type: "string" } } },
		},
	],
})

const reportsServer = { type: "url", name: "reports", url: "https://reports.example/mcp" } as const
const reportsToolset = {
	type: "mcp_toolset",
	mcp_server_name: "reports",
	default_config: { permission_policy: { type: "always_ask" } },
	configs: [
		{ name: "read", permission_policy: { type: "always_allow" } },
		{ name: "delete", enabled: false },
	],
} as const satisfies JsonAgent["tools"][number]

describe("agent drafts with MCP servers and tools", () => {
	it("keeps allow_read_only through a load and save", () => {
		const toolset = {
			...reportsToolset,
			default_config: { permission_policy: { type: "allow_read_only" } },
			configs: [{ name: "delete", permission_policy: { type: "allow_read_only" } }],
		} as const satisfies JsonAgent["tools"][number]
		const draft = draftOf(agent(1, { mcp_servers: [reportsServer], tools: [toolset] }))
		expect(rowNamed(draft, "reports").fallback).toBe("allow_read_only")
		expect(bodyOf(draft).tools).toEqual([toolset])
	})

	it("retains visibility when clearing permissions, renaming and reordering named rules", () => {
		const stored = agent(1, {
			mcp_servers: [reportsServer],
			tools: [
				{
					...reportsToolset,
					default_config: { enabled: false, permission_policy: { type: "always_ask" } },
				},
			],
		})
		const draft = draftOf(stored)
		const server = rowNamed(draft, "reports")
		expect(changesFrom(stored, draft)).toEqual({})
		const overrides = server.overrides
			.toReversed()
			.map((rule) =>
				rule.name === "delete" ? { ...rule, name: "archive", policy: "always_ask" as const } : rule,
			)
		const edited = withServer(draft, { ...server, fallback: "", overrides })
		expect(changesFrom(stored, edited).tools).toEqual([
			{
				...reportsToolset,
				default_config: { enabled: false },
				configs: [
					{ name: "archive", enabled: false, permission_policy: { type: "always_ask" } },
					reportsToolset.configs[0],
				],
			},
		])
		const removed = withServer(draft, {
			...server,
			overrides: server.overrides.filter(({ name }) => name !== "delete"),
		})
		expect(changesFrom(stored, removed).tools?.[0]).toMatchObject({
			configs: [reportsToolset.configs[0]],
		})
	})

	it("flags a concurrent retry change before saving a permission edit", () => {
		const saved = (version: number, idempotent: boolean) =>
			agent(version, {
				mcp_servers: [reportsServer],
				tools: [{ ...reportsToolset, default_config: { idempotent } }],
			})
		const base = saved(1, false)
		const draft = draftOf(base)
		const mine = withServer(draft, { ...rowNamed(draft, "reports"), fallback: "always_ask" })
		expect(rebase(base, mine, saved(2, true)).overlapping).toEqual(["MCP server reports"])
		expect(rebase(base, mine, saved(2, false)).overlapping).toEqual([])
	})

	it("keeps the latest visibility alongside a concurrent form permission edit", () => {
		const base = agent(1, { mcp_servers: [reportsServer], tools: [reportsToolset] })
		const draft = draftOf(base)
		const server = rowNamed(draft, "reports")
		const mine = withServer(draft, {
			...server,
			fallback: "always_allow",
			overrides: server.overrides.map((rule) =>
				rule.name === "read" ? { ...rule, policy: "" } : rule,
			),
		})
		const latest = agent(2, {
			mcp_servers: [reportsServer],
			tools: [
				{
					...reportsToolset,
					default_config: { ...reportsToolset.default_config, enabled: false },
					configs: [
						{ ...reportsToolset.configs[0], enabled: false },
						{ name: "delete", enabled: true },
					],
				},
			],
		})
		const rebased = rebase(base, mine, latest)
		expect(rebased.overlapping).toEqual([])
		expect(changesFrom(latest, rebased.draft).tools).toEqual([
			{
				...reportsToolset,
				default_config: { enabled: false, permission_policy: { type: "always_allow" } },
				configs: [
					{ name: "read", enabled: false },
					{ name: "delete", enabled: true },
				],
			},
		])
	})

	it("flags conflicting YAML visibility changes while preserving the editor's value for review", () => {
		const base = agent(1, { mcp_servers: [reportsServer], tools: [reportsToolset] })
		const withEnabled = (version: number, enabled: boolean) =>
			agent(version, {
				mcp_servers: [reportsServer],
				tools: [
					{
						...reportsToolset,
						configs: [{ ...reportsToolset.configs[0], enabled }, reportsToolset.configs[1]],
					},
				],
			})
		const latest = withEnabled(2, false)
		const rebased = rebase(base, draftOf(withEnabled(1, true)), latest)
		expect(rebased.overlapping).toEqual(["MCP server reports"])
		expect(changesFrom(latest, rebased.draft).tools?.[0]).toMatchObject({
			configs: [{ ...reportsToolset.configs[0], enabled: true }, reportsToolset.configs[1]],
		})
	})

	it("preserves newly disabled tools and follows deleted visibility rules on an unrelated policy edit", () => {
		const base = agent(1, { mcp_servers: [reportsServer], tools: [reportsToolset] })
		const draft = draftOf(base)
		const mine = withServer(draft, { ...rowNamed(draft, "reports"), fallback: "always_allow" })
		const configs = [reportsToolset.configs[0], { name: "rename", enabled: false }]
		const latest = agent(2, {
			mcp_servers: [reportsServer],
			tools: [{ ...reportsToolset, configs }],
		})
		const rebased = rebase(base, mine, latest)
		expect(rebased.overlapping).toEqual([])
		expect(changesFrom(latest, rebased.draft).tools?.[0]).toMatchObject({ configs })
	})

	it("flags removing a rule whose visibility changed in the meantime", () => {
		const base = agent(1, { mcp_servers: [reportsServer], tools: [reportsToolset] })
		const draft = draftOf(base)
		const server = rowNamed(draft, "reports")
		const mine = withServer(draft, {
			...server,
			overrides: server.overrides.filter(({ name }) => name !== "delete"),
		})
		const latest = agent(2, {
			mcp_servers: [reportsServer],
			tools: [
				{
					...reportsToolset,
					configs: [reportsToolset.configs[0], { name: "delete", enabled: true }],
				},
			],
		})
		expect(rebase(base, mine, latest).overlapping).toEqual(["MCP server reports"])
	})

	it("accepts matching renames of a disabled rule", () => {
		const base = agent(1, { mcp_servers: [reportsServer], tools: [reportsToolset] })
		const draft = draftOf(base)
		const server = rowNamed(draft, "reports")
		const mine = withServer(draft, {
			...server,
			overrides: server.overrides.map((rule) =>
				rule.name === "delete" ? { ...rule, name: "archive" } : rule,
			),
		})
		const configs = [reportsToolset.configs[0], { name: "archive", enabled: false }]
		const latest = agent(2, {
			mcp_servers: [reportsServer],
			tools: [{ ...reportsToolset, configs }],
		})
		const rebased = rebase(base, mine, latest)
		expect(rebased.overlapping).toEqual([])
		expect(hasProblems(problemsOf(rebased.draft, duplicateJsonMember))).toBe(false)
		expect(changesFrom(latest, rebased.draft)).toEqual({})
		const permission = withServer(mine, { ...rowNamed(mine, "reports"), fallback: "always_allow" })
		const withPermission = rebase(base, permission, latest)
		expect(withPermission.overlapping).toEqual([])
		expect(changesFrom(latest, withPermission.draft).tools?.[0]).toMatchObject({ configs })
	})

	it("keeps a concurrent disable when the renamed rule collides with a new rule", () => {
		const base = agent(1, {
			mcp_servers: [reportsServer],
			tools: [{ ...reportsToolset, configs: [{ name: "delete", enabled: true }] }],
		})
		const draft = draftOf(base)
		const server = rowNamed(draft, "reports")
		const mine = withServer(draft, {
			...server,
			overrides: server.overrides.map((rule) => ({ ...rule, name: "archive" })),
		})
		const latest = agent(2, {
			mcp_servers: [reportsServer],
			tools: [
				{
					...reportsToolset,
					configs: [
						{ name: "delete", enabled: false },
						{ name: "archive", enabled: true },
					],
				},
			],
		})
		const rebased = rebase(base, mine, latest)
		expect(rebased.overlapping).toEqual(["MCP server reports"])
		expect(changesFrom(latest, rebased.draft).tools?.[0]).toMatchObject({
			configs: [{ name: "archive", enabled: false }],
		})
		const afterReview = agent(3, {
			mcp_servers: [reportsServer],
			tools: [{ ...reportsToolset, configs: [{ name: "archive", enabled: true }] }],
		})
		const updated = rebase(latest, rebased.draft, afterReview)
		expect(updated.overlapping).toEqual([])
		expect(changesFrom(afterReview, updated.draft).tools?.[0]).toMatchObject({
			configs: [{ name: "archive", enabled: false }],
		})
	})

	it("keeps visibility on both named rules when their names are swapped", () => {
		const tools = [
			{
				...reportsToolset,
				configs: [
					{ name: "alpha", enabled: false },
					{ name: "beta", enabled: true },
				],
			},
		]
		const base = agent(1, { mcp_servers: [reportsServer], tools })
		const draft = draftOf(base)
		const server = rowNamed(draft, "reports")
		const mine = withServer(draft, {
			...server,
			overrides: server.overrides.map((rule) => ({
				...rule,
				name: rule.name === "alpha" ? "beta" : "alpha",
			})),
		})
		const latest = agent(2, {
			mcp_servers: [reportsServer],
			tools: tools.map((tool) => ({
				...tool,
				default_config: { ...tool.default_config, enabled: false },
			})),
		})
		const rebased = rebase(base, mine, latest)
		expect(rebased.overlapping).toEqual([])
		expect(changesFrom(latest, rebased.draft).tools?.[0]).toMatchObject({
			default_config: { enabled: false },
			configs: [
				{ name: "beta", enabled: false },
				{ name: "alpha", enabled: true },
			],
		})
	})

	it("keeps a stored toolset exactly as saved when another tool is edited", () => {
		const stored = agent(1, {
			mcp_servers: [
				{ type: "url", name: "github", url: "https://mcp.github.com/mcp" },
				{ type: "url", name: "linear", url: "https://mcp.linear.app/mcp" },
			],
			tools: [
				{
					type: "mcp_toolset",
					mcp_server_name: "github",
					configs: [
						{ name: "search" },
						{ name: "delete_repo", permission_policy: { type: "always_ask" } },
					],
				},
				{ type: "mcp_toolset", mcp_server_name: "linear" },
			],
		})
		const draft = draftOf(stored)
		const [github, linear] = draft.servers
		if (github === undefined || linear === undefined) {
			throw new Error("both servers are drafted")
		}
		const edited = withServer(draft, { ...linear, fallback: "always_allow" })
		const changes = changesFrom(stored, edited)
		expect(changes.tools).toEqual([
			stored.tools[0],
			{
				type: "mcp_toolset",
				mcp_server_name: "linear",
				default_config: { permission_policy: { type: "always_allow" } },
			},
		])
		const tuned = withServer(draft, {
			...github,
			overrides: github.overrides.map((override) =>
				override.name === "delete_repo"
					? { ...override, policy: "always_allow" as const }
					: override,
			),
		})
		expect(changesFrom(stored, tuned).tools?.[0]).toEqual({
			type: "mcp_toolset",
			mcp_server_name: "github",
			configs: [
				{ name: "search" },
				{ name: "delete_repo", permission_policy: { type: "always_allow" } },
			],
		})
		expect(changesFrom(stored, tuned).tools?.[1]).toEqual(stored.tools[1])
	})

	it("round-trips servers, permissions and custom tools to the request body", () => {
		const body = bodyOf(draftOf(tooled))
		expect(body.mcp_servers).toEqual(tooled.mcp_servers)
		expect(body.tools).toEqual(tooled.tools)
		expect(changesFrom(tooled, draftOf(tooled))).toEqual({})
	})

	it("builds a new agent's servers and tools from what was typed", () => {
		const draft = {
			...emptyDraft,
			name: "Triage",
			model: "claude-sonnet-5-5",
			servers: [
				{
					row: "new:1",
					name: " github ",
					nameEdited: true,
					url: " https://mcp.github.com/mcp ",
					fallback: "always_allow" as const,
					overrides: [{ name: " delete_repo ", policy: "always_ask" as const }],
					stored: undefined,
				},
			],
			customTools: [{ name: "ping", description: " Says pong. ", schema: '{"type":"object"}' }],
		}
		expect(hasProblems(problemsOf(draft, duplicateJsonMember))).toBe(false)
		expect(bodyOf(draft)).toMatchObject({
			mcp_servers: [{ type: "url", name: "github", url: "https://mcp.github.com/mcp" }],
			tools: [
				{
					type: "mcp_toolset",
					mcp_server_name: "github",
					default_config: { permission_policy: { type: "always_allow" } },
					configs: [{ name: " delete_repo ", permission_policy: { type: "always_ask" } }],
				},
				{
					type: "custom",
					name: "ping",
					description: "Says pong.",
					input_schema: { type: "object" },
				},
			],
		})
	})

	it("keeps a permission override's tool name exactly as the API holds it when another tool is edited", () => {
		const spaced = agent(1, {
			mcp_servers: [{ type: "url", name: "github", url: "https://mcp.github.com/mcp" }],
			tools: [
				{
					type: "mcp_toolset",
					mcp_server_name: "github",
					configs: [
						{ name: " delete_repo ", permission_policy: { type: "always_ask" } },
						{ name: "merge_pr", permission_policy: { type: "always_ask" } },
					],
				},
			],
		})
		const draft = draftOf(spaced)
		const github = rowNamed(draft, "github")
		const edited = withServer(draft, {
			...github,
			overrides: github.overrides.map((override) =>
				override.name === "merge_pr" ? { ...override, policy: "always_allow" as const } : override,
			),
		})
		expect(changesFrom(spaced, edited)).toEqual({
			mcp_servers: spaced.mcp_servers,
			tools: [
				{
					type: "mcp_toolset",
					mcp_server_name: "github",
					configs: [
						{ name: " delete_repo ", permission_policy: { type: "always_ask" } },
						{ name: "merge_pr", permission_policy: { type: "always_allow" } },
					],
				},
			],
		})
	})

	it("asks for a tool name on a permission override left empty", () => {
		const draft = {
			...emptyDraft,
			servers: [
				{
					...newServer(),
					name: "github",
					url: "https://mcp.github.com/mcp",
					overrides: [{ name: "", policy: "always_ask" as const }],
				},
			],
		}
		expect(problemsOf(draft, duplicateJsonMember).servers.get(0)).toEqual({
			field: "rule",
			rule: 0,
			message: "Name each tool you set a permission for.",
		})
	})

	it("leaves out a server's permissions when they are the API's default", () => {
		const draft = draftOf(tooled)
		const cleared = withServer(draft, { ...rowNamed(draft, "github"), fallback: "", overrides: [] })
		expect(changesFrom(tooled, cleared)).toEqual({
			mcp_servers: tooled.mcp_servers,
			tools: [tooled.tools[1]],
		})
	})

	it("refuses the server names the API refuses, next to their rows", () => {
		const named = (...names: Array<string>) =>
			problemsOf(
				{
					...emptyDraft,
					servers: names.map((name) => ({ ...newServer(), name, url: "https://mcp.example.com" })),
				},
				duplicateJsonMember,
			).servers
		expect([...named("git__hub", "_github", "github_", "git hub").keys()]).toEqual([0, 1, 2, 3])
		expect(named("git_hub", "git-hub", "GitHub2").size).toBe(0)
		expect(named("same", "same").get(1)?.message).toContain("already named same")
	})

	it("says when a custom tool's input schema is not a JSON object", () => {
		const problem = (schema: string) =>
			problemsOf(
				{
					...emptyDraft,
					customTools: [{ name: "ping", description: "Pong.", schema }],
				},
				duplicateJsonMember,
			).customTools.get(0)?.message
		expect(problem("{not json")).toContain("JSON object")
		expect(problem("[]")).toContain("JSON object")
		expect(problem('{"type":"object"}')).toBeUndefined()
	})

	it("says when a custom tool's input schema is not an object schema, as the API requires", () => {
		const problem = (schema: string) =>
			problemsOf(
				{
					...emptyDraft,
					customTools: [{ name: "ping", description: "Pong.", schema }],
				},
				duplicateJsonMember,
			).customTools.get(0)?.message
		expect(problem("{}")).toBe('The input schema must have "type": "object".')
		expect(problem('{"type":"string"}')).toBe('The input schema must have "type": "object".')
		expect(problem('{"type":"object","properties":{}}')).toBeUndefined()
	})

	it.each([
		['{"type":"object","required":["a"],"required":["b"]}', "Duplicate object member"],
		['{"type":"object","properties":{"a":{"maximum":3,"maximum":4}}}', "Duplicate object member"],
		[String.raw`{"type":"object","required":[],"\u0072equired":[]}`, "Duplicate object member"],
		['{"type":"object","properties":{"a":{"maximum":1e400}}}', "finite"],
		['{"type":"object","examples":[-1e400]}', "finite"],
		['{"type":"object",}', "JSON object"],
		['{"type":"object" /* comment */}', "JSON object"],
		['{"type":"object","examples":["type":0]}', "JSON object"],
		['{"type":"object","description":"type":0}', "JSON object"],
		['{"type":"object","examples":[1}, "type":0]}', "JSON object"],
	])("rejects lossy or invalid custom tool schema %s", (schema, error) => {
		const draft = {
			...emptyDraft,
			customTools: [{ name: "ping", description: "Pong.", schema }],
		}
		expect(problemsOf(draft, duplicateJsonMember).customTools.get(0)).toEqual({
			field: "schema",
			message: expect.stringContaining(error),
		})
		expect(() => bodyOf(draft)).toThrow(error)
	})

	it("preserves independent members, finite numbers and null in a custom tool schema", () => {
		const draft = {
			...emptyDraft,
			customTools: [
				{
					name: "ping",
					description: "Pong.",
					schema:
						'{"type":"object","properties":{"a":{"type":"number","maximum":1e4},"b":{"type":["string","null"],"default":null}},"required":["a","b"]}',
				},
			],
		}
		expect(hasProblems(problemsOf(draft, duplicateJsonMember))).toBe(false)
		expect(bodyOf(draft).tools).toEqual([
			{
				type: "custom",
				name: "ping",
				description: "Pong.",
				input_schema: {
					type: "object",
					properties: {
						a: { type: "number", maximum: 10_000 },
						b: { type: ["string", "null"], default: null },
					},
					required: ["a", "b"],
				},
			},
		])
	})

	it("checks deeply nested valid schemas and duplicate names without a recursive JSON scan", () => {
		const open = "[".repeat(7000)
		const close = "]".repeat(7000)
		const draft = (example: string) => ({
			...emptyDraft,
			customTools: [
				{
					name: "ping",
					description: "Pong.",
					schema: `{"type":"object","examples":${open}${example}${close}}`,
				},
			],
		})
		expect(hasProblems(problemsOf(draft('{"n":1}'), duplicateJsonMember))).toBe(false)
		expect(bodyOf(draft('{"n":1}')).tools[0]?.type).toBe("custom")
		expect(
			problemsOf(draft('{"n":1,"n":2}'), duplicateJsonMember).customTools.get(0)?.message,
		).toContain("Duplicate object member")
	})
})

const toolsetOf = (draft: AgentDraft, name: string) =>
	bodyOf(draft).tools.find((tool) => tool.type === "mcp_toolset" && tool.mcp_server_name === name)

const urlServer = (name: string, url = `https://${name}.example.com/mcp`) => ({
	type: "url" as const,
	name,
	url,
})

describe("a server's permissions stay on its row", () => {
	const git = agent(1, {
		mcp_servers: [urlServer("git")],
		tools: [
			{
				type: "mcp_toolset",
				mcp_server_name: "git",
				default_config: { permission_policy: { type: "always_allow" } },
			},
		],
	})

	it("keeps git's rule on git while a new server is typed past its name to github", () => {
		const added = newServer()
		let draft: AgentDraft = { ...draftOf(git), servers: [...draftOf(git).servers, added] }
		for (const typed of ["g", "gi", "git", "gith", "github"]) {
			draft = withServer(draft, { ...added, name: typed, url: "https://github.example.com/mcp" })
			expect(draft.servers[0]).toEqual(draftOf(git).servers[0])
		}
		expect(toolsetOf(draft, "git")).toEqual(git.tools[0])
		expect(toolsetOf(draft, "github")).toBeUndefined()
		expect(changesFrom(git, draft)).toEqual({
			mcp_servers: [...git.mcp_servers, urlServer("github")],
			tools: git.tools,
		})
	})

	it("sends the tools with a server change, so a default-only toolset never outlives its server", () => {
		const stored = agent(1, {
			mcp_servers: [urlServer("git"), urlServer("docs")],
			tools: [{ type: "mcp_toolset", mcp_server_name: "docs" }],
		})
		const draft = draftOf(stored)
		expect(changesFrom(stored, withoutServer(draft, rowNamed(draft, "docs").row))).toEqual({
			mcp_servers: [urlServer("git")],
			tools: [],
		})
		expect(
			changesFrom(stored, withServer(draft, { ...rowNamed(draft, "docs"), name: "wiki" })),
		).toEqual({
			mcp_servers: [urlServer("git"), urlServer("wiki", "https://docs.example.com/mcp")],
			tools: [{ type: "mcp_toolset", mcp_server_name: "wiki" }],
		})
	})

	it("sends an unedited custom tool exactly as stored when a server changes", () => {
		const lookup = {
			type: "custom" as const,
			name: "lookup",
			description: "  Find a customer.  ",
			input_schema: { type: "object", properties: {} },
			url: "https://hooks.example.com/lookup",
		}
		const stored = agent(1, {
			mcp_servers: [urlServer("git"), urlServer("docs")],
			tools: [lookup],
		})
		const draft = Schema.decodeSync(Draft)(draftOf(stored))
		expect(changesFrom(stored, withoutServer(draft, rowNamed(draft, "docs").row))).toEqual({
			mcp_servers: [urlServer("git")],
			tools: [lookup],
		})
		const edited = { ...draft, customTools: [{ ...draft.customTools[0]!, description: " Find. " }] }
		expect(bodyOf(edited).tools).toEqual([{ ...lookup, description: "Find." }])
	})

	it("takes a row's rule with it when the row is renamed, and away when it is removed", () => {
		const draft = draftOf(git)
		const renamed = withServer(draft, { ...rowNamed(draft, "git"), name: "scm" })
		expect(toolsetOf(renamed, "scm")).toEqual({ ...git.tools[0], mcp_server_name: "scm" })
		expect(toolsetOf(renamed, "git")).toBeUndefined()
		expect(bodyOf(withoutServer(draft, rowNamed(draft, "git").row)).tools).toEqual([])
	})
})

describe("carrying server edits onto a newer version", () => {
	const docs = agent(1, { mcp_servers: [urlServer("docs"), urlServer("mail")] })
	const asking = (draft: AgentDraft, name: string): AgentDraft =>
		withServer(draft, { ...rowNamed(draft, name), fallback: "always_ask" })

	it("names a server this editor changed that the newer version renamed, and never says it was kept", () => {
		const latest = agent(2, {
			mcp_servers: [urlServer("wiki", "https://docs.example.com/mcp"), urlServer("mail")],
		})
		const rebased = rebase(docs, asking(draftOf(docs), "docs"), latest)
		expect(rebased.orphaned).toEqual(["docs"])
		expect(rebased.overlapping).toEqual([])
		expect(rebased.draft.servers.map((server) => server.name)).toEqual(["wiki", "mail", "docs"])
		expect(rowNamed(rebased.draft, "docs").fallback).toBe("always_ask")
		expect(rowNamed(rebased.draft, "wiki").fallback).toBe("")
		expect(rebase(latest, rebased.draft, latest).orphaned).toEqual([])
	})

	it("names a server this editor changed that the newer version removed", () => {
		const latest = agent(2, { mcp_servers: [urlServer("mail")] })
		expect(rebase(docs, asking(draftOf(docs), "docs"), latest).orphaned).toEqual(["docs"])
	})

	it("carries an edit to one server past a change to another without a word", () => {
		const latest = agent(2, {
			mcp_servers: [urlServer("docs"), urlServer("mail", "https://mail2.example.com/mcp")],
		})
		const rebased = rebase(docs, asking(draftOf(docs), "docs"), latest)
		expect(rebased.overlapping).toEqual([])
		expect(rebased.orphaned).toEqual([])
		expect(changesFrom(latest, rebased.draft)).toEqual({
			mcp_servers: latest.mcp_servers,
			tools: [
				{
					type: "mcp_toolset",
					mcp_server_name: "docs",
					default_config: { permission_policy: { type: "always_ask" } },
				},
			],
		})
	})

	it("names a server both changed, and keeps this editor's", () => {
		const latest = agent(2, {
			mcp_servers: [urlServer("docs", "https://docs2.example.com/mcp"), urlServer("mail")],
		})
		const rebased = rebase(docs, asking(draftOf(docs), "docs"), latest)
		expect(rebased.overlapping).toEqual(["MCP server docs"])
		expect(rowNamed(rebased.draft, "docs")).toMatchObject({
			url: "https://docs.example.com/mcp",
			fallback: "always_ask",
		})
	})

	it("keeps a concurrent server insertion when YAML only deletes a tool", () => {
		const base = tooled
		const latestSet = { type: "mcp_toolset" as const, mcp_server_name: "tickets" }
		const latest = {
			...base,
			version: base.version + 1,
			mcp_servers: [urlServer("tickets"), ...base.mcp_servers],
			tools: [latestSet, ...base.tools],
		}
		const edited = draftOf({ ...base, tools: base.tools.filter((tool) => tool.type !== "custom") })
		const rebased = rebase(base, edited, latest)
		expect(rebased.overlapping).toEqual([])
		expect(changesFrom(latest, rebased.draft).tools).toEqual([latestSet, base.tools[0]])
	})

	it("follows a subsequent server URL after the user and teammate first set the same value", () => {
		const common = "https://shared.example.com/mcp"
		const draft = draftOf(docs)
		const edited = withServer(draft, { ...rowNamed(draft, "docs"), url: common })
		const latest = {
			...docs,
			version: 2,
			mcp_servers: [urlServer("docs", common), urlServer("mail")],
		}
		const rebased = rebase(docs, edited, latest)
		expect(rebased.overlapping).toEqual([])
		expect(changesFrom(latest, rebased.draft)).toEqual({})
		const newer = {
			...latest,
			version: 3,
			mcp_servers: [urlServer("docs", "https://new.example.com/mcp"), urlServer("mail")],
		}
		const again = rebase(latest, rebased.draft, newer)
		expect(again.overlapping).toEqual([])
		expect(changesFrom(newer, again.draft)).toEqual({})
	})

	it("keeps a permission both editors chose without reporting a conflict", () => {
		const draft = asking(draftOf(docs), "docs")
		const { mcp_servers = [], tools = [] } = editSourceBody(draft)
		const latest = { ...docs, version: 2, mcp_servers, tools: savedTools(tools) }
		const rebased = rebase(docs, draft, latest)
		expect(rebased.overlapping).toEqual([])
		expect(rebased.orphaned).toEqual([])
		expect(changesFrom(latest, rebased.draft)).toEqual({})
	})

	it("carries an explicit YAML server order past an unrelated concurrent change", () => {
		const reordered = [...docs.mcp_servers].reverse()
		const draft = draftOf({ ...docs, mcp_servers: reordered })
		const latest = { ...docs, version: 2, description: "Edited elsewhere" }
		const rebased = rebase(docs, draft, latest)
		expect(rebased.overlapping).toEqual([])
		expect(changesFrom(latest, rebased.draft)).toEqual({ mcp_servers: reordered, tools: [] })
	})

	it("does not overwrite a teammate's order when both made the same tool edit", () => {
		const base = tooled
		const draft = draftOf(base)
		const customTools = draft.customTools.map((tool) => ({ ...tool, name: "renamed" }))
		const renamed = base.tools.flatMap((tool) =>
			tool.type === "custom" ? [{ ...tool, name: "renamed" }] : [],
		)
		const latest = {
			...base,
			version: base.version + 1,
			tools: [...renamed, ...base.tools.filter((tool) => tool.type === "mcp_toolset")],
		}
		const rebased = rebase(base, { ...draft, customTools }, latest)
		expect(rebased.overlapping).toEqual([])
		expect(changesFrom(latest, rebased.draft)).toEqual({})
	})

	it("keeps the reordered position of a server the user changed and a teammate deleted", () => {
		const base = agent(1, { mcp_servers: [urlServer("a"), urlServer("b"), urlServer("c")] })
		const c = urlServer("c", "https://changed.example.com/mcp")
		const order = [c, urlServer("a"), urlServer("b")]
		const edited = draftOf({ ...base, mcp_servers: order })
		const latest = { ...base, version: 2, mcp_servers: [urlServer("a"), urlServer("b")] }
		const rebased = rebase(base, edited, latest)
		expect(rebased.orphaned).toEqual(["c"])
		expect(changesFrom(latest, rebased.draft)).toEqual({ mcp_servers: order, tools: [] })
	})

	it("merges concurrent additions of the same server by its name", () => {
		const edited = draftOf(docs)
		const local = urlServer("tickets", "https://local.example.com/mcp")
		const remote = urlServer("tickets", "https://remote.example.com/mcp")
		const servers = [...edited.servers, { ...newServer(), name: local.name, url: local.url }]
		const latest = { ...docs, version: 2, mcp_servers: [remote, ...docs.mcp_servers] }
		const rebased = rebase(docs, { ...edited, servers }, latest)
		expect(rebased.overlapping).toEqual(["MCP server tickets"])
		expect(changesFrom(latest, rebased.draft)).toEqual({
			mcp_servers: [local, ...docs.mcp_servers],
			tools: [],
		})
	})

	it("follows the newer version where this editor changed nothing", () => {
		const latest = agent(2, { mcp_servers: [urlServer("wiki", "https://docs.example.com/mcp")] })
		const rebased = rebase(docs, { ...draftOf(docs), system: "Mine." }, latest)
		expect(rebased.draft.servers).toEqual(draftOf(latest).servers)
		expect(rebased.orphaned).toEqual([])
		expect(changesFrom(latest, rebased.draft)).toEqual({ system: "Mine." })
	})
})

const policy = fc.constantFrom("always_allow" as const, "always_ask" as const)
const word = fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/u)
const permissions = fc.record({
	fallback: fc.constantFrom("" as const, "always_allow" as const, "always_ask" as const),
	overrides: fc.uniqueArray(fc.record({ name: word, policy }), {
		maxLength: 3,
		selector: (override) => override.name,
	}),
})

const savedAgent = fc
	.record({
		servers: fc.uniqueArray(fc.record({ name: word, permissions }), {
			maxLength: 5,
			selector: (server) => server.name,
		}),
		custom: fc.uniqueArray(word, { maxLength: 3 }),
	})
	.map(({ servers, custom }) =>
		agent(1, {
			name: "Agent",
			mcp_servers: servers.map(({ name }) => urlServer(name)),
			tools: [
				...servers.flatMap(({ name, permissions: { fallback, overrides } }) =>
					fallback === "" && overrides.length === 0
						? []
						: [
								{
									type: "mcp_toolset" as const,
									mcp_server_name: name,
									...(fallback === ""
										? {}
										: { default_config: { permission_policy: { type: fallback } } }),
									...(overrides.length === 0
										? {}
										: {
												configs: overrides.map((override) => ({
													name: override.name,
													permission_policy: { type: override.policy },
												})),
											}),
								},
							],
				),
				...custom.map((name) => ({
					type: "custom" as const,
					name,
					description: `Runs ${name}.`,
					input_schema: { type: "object", properties: { [name]: { type: "string" } } },
				})),
			],
		}),
	)

const permissionsOf = (draft: AgentDraft) =>
	new Map(draft.servers.map(({ row, fallback, overrides }) => [row, { fallback, overrides }]))

type Step =
	| { readonly kind: "rename"; readonly at: number; readonly name: string }
	| {
			readonly kind: "permit"
			readonly at: number
			readonly permissions: Pick<ServerDraft, "fallback" | "overrides">
	  }
	| { readonly kind: "remove"; readonly at: number }
	| { readonly kind: "add"; readonly name: string }

const steps: fc.Arbitrary<ReadonlyArray<Step>> = fc.array(
	fc.oneof(
		fc.record({ kind: fc.constant("rename" as const), at: fc.nat(), name: word }),
		fc.record({ kind: fc.constant("permit" as const), at: fc.nat(), permissions }),
		fc.record({ kind: fc.constant("remove" as const), at: fc.nat() }),
		fc.record({ kind: fc.constant("add" as const), name: word }),
	),
	{ maxLength: 6 },
)

const made = (current: AgentDraft, step: Step, row: string): AgentDraft => {
	if (step.kind === "add") {
		const { name, url } = urlServer(step.name)
		return { ...current, servers: [...current.servers, { ...newServer(), row, name, url }] }
	}
	const target = current.servers[step.at % Math.max(current.servers.length, 1)]
	if (target === undefined) {
		return current
	}
	if (step.kind === "remove") {
		return withoutServer(current, target.row)
	}
	return withServer(
		current,
		step.kind === "rename" ? { ...target, name: step.name } : { ...target, ...step.permissions },
	)
}

const edit = (draft: AgentDraft, all: ReadonlyArray<Step>, who: string): AgentDraft => {
	let current = draft
	all.forEach((step, index) => {
		current = made(current, step, `new:${who}:${index}`)
	})
	return current
}

const submittedServer = (server: ServerDraft): string => {
	const { mcp_servers, tools } = editSourceBody({ ...emptyDraft, servers: [server] })
	return JSON.stringify({ mcp_servers, tools })
}

describe("agent drafts, for any agent", () => {
	it("writes back exactly the agent that was read", () => {
		fc.assert(
			fc.property(savedAgent, (saved) => {
				const body = bodyOf(draftOf(saved))
				expect(body.mcp_servers).toEqual(saved.mcp_servers)
				expect(body.tools).toEqual(saved.tools)
				expect(changesFrom(saved, draftOf(saved))).toEqual({})
			}),
		)
	})

	it("reads the same permissions whatever order the API lists the tools in", () => {
		fc.assert(
			fc.property(
				savedAgent.chain((saved) =>
					fc.tuple(
						fc.constant(saved),
						fc.shuffledSubarray([...saved.tools], { minLength: saved.tools.length }),
					),
				),
				([saved, shuffled]) => {
					expect(draftOf({ ...saved, tools: shuffled }).servers).toEqual(draftOf(saved).servers)
				},
			),
		)
	})

	it("never changes any row's permissions when a row is renamed", () => {
		fc.assert(
			fc.property(savedAgent, fc.nat(), fc.string({ maxLength: 12 }), (saved, at, name) => {
				const draft = draftOf(saved)
				const target = draft.servers[at % Math.max(draft.servers.length, 1)]
				if (target === undefined) {
					return
				}
				const renamed = withServer(draft, { ...target, name })
				expect(permissionsOf(renamed)).toEqual(permissionsOf(draft))
				expect(renamed.servers.map((server) => server.row)).toEqual(
					draft.servers.map((server) => server.row),
				)
			}),
		)
	})

	it("never loses an edit to a server without naming that server as a conflict", () => {
		fc.assert(
			fc.property(savedAgent, steps, steps, (base, mySteps, theirSteps) => {
				const was = draftOf(base)
				const mine = edit(was, mySteps, "mine")
				const theirs = edit(was, theirSteps, "theirs")
				fc.pre(!hasProblems(problemsOf(theirs, duplicateJsonMember)))
				const { mcp_servers = [], tools = [] } = editSourceBody(theirs)
				const latest = { ...base, version: 2, mcp_servers, tools: savedTools(tools) }
				const current = draftOf(latest)
				const rebased = rebase(base, mine, latest)
				const kept = rebased.draft.servers.map(submittedServer)
				for (const server of was.servers) {
					const my = mine.servers.find((candidate) => candidate.row === server.row)
					const their = current.servers.find((candidate) => candidate.row === server.row)
					if (my === undefined || submittedServer(my) === submittedServer(server)) {
						expect(rebased.orphaned).not.toContain(server.name)
						continue
					}
					expect(kept).toContain(submittedServer(my))
					if (their === undefined) {
						expect(rebased.orphaned).toContain(server.name)
					} else if (
						submittedServer(their) !== submittedServer(server) &&
						submittedServer(their) !== submittedServer(my)
					) {
						expect(rebased.overlapping).toContain(`MCP server ${server.name}`)
					}
				}
			}),
		)
	})
})

it("merges Agent settings independently with structural conflicts and no implicit clears", () => {
	const settings = {
		skills: [{ type: "skill", artifact_id: "art_skill", version: 1 }],
		subagents: { max_concurrent: 2 },
		memory_stores: [{ type: "default" }],
		handoff_tools: ["transfer"],
		turn_timeout_seconds: 60,
	} as const
	const base = { ...agent(1, {}), ...settings }
	const latest = { ...agent(2, { description: "New" }), ...structuredClone(settings) }
	const local = { ...draftOf(base), name: "Renamed" }
	expect(changesFrom(latest, rebase(base, local, latest).draft)).toEqual({ name: "Renamed" })
	const empty = agent(1, {})
	expect(changesFrom(latest, rebase(empty, draftOf(empty), latest).draft)).toEqual({})
	expect(changesFrom(empty, rebase(base, local, empty).draft)).toEqual({ name: "Renamed" })
	const mine = { ...local, turn_timeout_seconds: 70, handoff_tools: ["other"] }
	const equal = { ...latest, turn_timeout_seconds: 70, handoff_tools: ["other"] }
	expect(rebase(base, mine, equal).overlapping).toEqual([])
	const theirs = { ...latest, turn_timeout_seconds: 80, handoff_tools: ["third"] }
	const review = rebase(base, mine, theirs)
	expect(review.overlapping).toEqual(expect.arrayContaining(["turn timeout", "handoff tools"]))
	expect(changesFrom(theirs, review.draft)).toEqual({
		name: "Renamed",
		turn_timeout_seconds: 70,
		handoff_tools: ["other"],
	})
})
