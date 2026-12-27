import { readFileSync } from "node:fs"
import { starterDraft } from "../src/agent-starters.ts"
import { starterDefinitions } from "../src/generated/AgentStarters.ts"
import { bodyOf, changesFromSource, editSourceBody } from "../src/agent-draft-write.ts"
import { normalizeAgentCreateBody } from "@checkfu/sdk/AgentInput"
import * as codec from "@checkfu/authoring/document"
import { agentProjectDefinition, lockedProjectJson } from "@checkfu/authoring/project"
import { CreateAgentBody } from "@checkfu/sdk/Api"
import type { JsonAgent } from "@checkfu/sdk/client"
import * as Schema from "effect/Schema"
import { strFromU8, unzipSync } from "fflate"
import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { draftOf } from "../src/agent-draft.ts"
import { agentProjectArchive } from "../src/agent-export.ts"
import { readAgentSource } from "../src/agent-source.ts"

const agent: JsonAgent = {
	type: "agent",
	metadata: {},
	draft: null,
	id: "agent_1",
	name: " Padded ",
	version: 3,
	model: { id: "fixture-model" },
	system: "  Exact instructions.\n\n",
	description: "",
	mcp_servers: [{ type: "url", name: "reports", url: "https://reports.example/mcp" }],
	skills: [],
	subagents: null,
	tools: [{ type: "mcp_toolset", mcp_server_name: "reports" }],
	created_at: "2026-11-24T00:00:00Z",
	updated_at: "2026-11-24T00:00:00Z",
	archived_at: null,
}

describe("dashboard agent definitions", () => {
	it("reads Markdown frontmatter, JSON, and YAML with the same API validation", () => {
		expect(
			readAgentSource(codec, "---\nname: Support\nmodel: {id: fixture-model}\n---\n\nBe concise."),
		).toEqual({
			body: { name: "Support", model: { id: "fixture-model" }, system: "Be concise." },
		})
		const body = { name: "Support", model: "fixture-model" }
		expect(readAgentSource(codec, JSON.stringify(body))).toEqual({ body })
		expect(readAgentSource(codec, "name: Support\nmodel: fixture-model")).toEqual({ body })
		const invalid = readAgentSource(codec, "name: Support\nmodel: fixture-model\nversion: 4")
		expect(invalid.error).toContain("version")
		const ambiguous = readAgentSource(
			codec,
			"---\nname: Support\nmodel: fixture-model\nsystem: prompt\n---\nA second prompt",
		)
		expect(ambiguous.error).toContain("Markdown body")
	})

	it("uses the same submission body for Form and YAML retries", () => {
		const form = bodyOf(draftOf({ name: " Reporter ", model: " fixture-model " }))
		const source = codec.parseAgentDefinition(codec.agentDefinitionYaml(form))
		const identity = JSON.stringify(normalizeAgentCreateBody(form))
		expect(JSON.stringify(normalizeAgentCreateBody(source))).toBe(identity)
	})

	it("preserves metadata and all authored OpenAPI input forms after a form edit", () => {
		const metadata = { team: "reporting", source: "portal" }
		const tools = [
			{
				type: "openapi_toolset",
				name: "remote",
				document_url: "https://reports.example/openapi.json",
				default_config: { enabled: false },
			},
			{
				type: "custom",
				name: "review",
				description: "Review the report.",
				input_schema: { type: "object" },
			},
			{
				type: "openapi_toolset",
				name: "inline",
				document: { openapi: "3.1.0", info: { title: "Reports", version: "1" }, paths: {} },
			},
			{
				type: "openapi_toolset",
				name: "direct",
				base_url: "https://reports.example",
				operations: [
					{
						name: "listReports",
						description: "List reports.",
						method: "get",
						path: "/reports",
						parameters: [],
					},
				],
			},
		] as const
		const authored = { name: "Original", model: "fixture-model", metadata, tools }
		const source = codec.parseAgentDefinition(codec.agentDefinitionYaml(authored))
		const body = bodyOf({ ...draftOf(source), name: "Renamed" })
		expect(body).toMatchObject({ name: "Renamed", metadata, tools })
		expect(body.tools).toEqual(tools)
		expect(codec.parseAgentDefinition(codec.agentDefinitionYaml(body))).toMatchObject({
			name: "Renamed",
			metadata,
			tools,
		})
	})

	it("round-trips a model between an Agent, form and YAML", () => {
		const saved = {
			...agent,
			model: { id: "research-v1" },
			mcp_servers: [],
			tools: [],
		}
		const draft = draftOf(saved)
		expect(bodyOf(draft)).toMatchObject({ model: "research-v1" })
		const source = codec.parseAgentDefinition(codec.agentDefinitionYaml(editSourceBody(draft)))
		expect(source).toMatchObject({ model: "research-v1" })
		expect(changesFromSource(saved, source)).toEqual({})
	})

	it("keeps ordered backup models in the form and writes explicit YAML edits", () => {
		const saved = {
			...agent,
			model: { id: "gpt-6-luna", fallbacks: [{ id: "gpt-6.2-sol" }, { id: "gpt-6-mini" }] },
		}
		const draft = draftOf(saved)
		const yaml = codec.agentDefinitionYaml(editSourceBody(draft))
		expect(codec.parseAgentDefinition(yaml).model).toEqual(saved.model)
		expect(bodyOf({ ...draft, name: "Edited" }).model).toEqual(saved.model)
		expect(changesFromSource(saved, codec.parseAgentDefinition(yaml))).toEqual({})
		for (const fallbacks of [[...saved.model.fallbacks].reverse(), []]) {
			const model = { id: saved.model.id, fallbacks }
			const edited = codec.parseAgentDefinition(
				codec.agentDefinitionYaml({ ...editSourceBody(draft), model }),
			)
			expect(changesFromSource(saved, edited)).toEqual({ model })
		}
		expect(changesFromSource(saved, { ...editSourceBody(draft), model: saved.model.id })).toEqual(
			{},
		)
	})
	it("preserves reasoning effort across form and YAML edits and distinguishes omission from clearing", () => {
		const saved = { ...agent, model: { id: agent.model.id, effort: "medium" as const } }
		const draft = draftOf(saved)
		const yaml = codec.agentDefinitionYaml(editSourceBody(draft))
		expect(codec.parseAgentDefinition(yaml).model).toEqual(saved.model)
		const high = codec.parseAgentDefinition(yaml.replace("effort: medium", "effort: high"))
		expect(changesFromSource(saved, high)).toEqual({
			model: { id: saved.model.id, effort: "high" },
		})
		const omitted = codec.parseAgentDefinition(yaml.replace("  effort: medium\n", ""))
		expect(changesFromSource(saved, omitted)).toEqual({})
		const cleared = codec.parseAgentDefinition(yaml.replace("effort: medium", "effort: null"))
		expect(changesFromSource(saved, cleared)).toEqual({
			model: { id: saved.model.id, effort: null },
		})
	})

	it("rejects YAML streams before a second definition can be lost", () => {
		const first = "name: First\nmodel: fixture-model\n"
		const second = "name: Second\nmodel: fixture-model\n"
		const reading = readAgentSource(codec, `${first}---\n${second}`)
		expect(reading.error).toContain("multiple documents")
		expect(() => codec.parseProjectDocument(`---\n${first}---\n${second}`, "mapping")).toThrow(
			"multiple documents",
		)
	})

	it("normalizes Markdown prose newlines and exports literal CRLF prompts in frontmatter", async () => {
		const markdown = "---\nname: Support\nmodel: fixture-model\n---\n\nFirst line.\nSecond line.\n"
		expect(codec.parseAgentDefinition(markdown.replaceAll("\n", "\r\n"))).toEqual(
			codec.parseAgentDefinition(markdown),
		)
		const exact = { ...agent, system: "First line.\r\nSecond line.", replies_only: false }
		const { files, definitionFile } = await codec.agentProjectFiles(
			exact,
			"https://api.checkfu.test",
		)
		const exported = files[definitionFile]
		expect(exported).toContain("system:")
		expect(codec.parseAgentDefinition(exported ?? "")).toMatchObject({
			system: exact.system,
			replies_only: false,
		})
	})

	it("derives saved YAML from the exact baseline and carries only genuine form edits", () => {
		const tools = [
			{
				type: "custom" as const,
				name: "check",
				description: "Check the report.",
				input_schema: { type: "object" },
			},
			...agent.tools,
		]
		const saved = { ...agent, tools }
		const draft = draftOf(saved)
		const exact = codec.parseAgentDefinition(codec.agentDefinitionYaml(editSourceBody(draft)))
		expect(changesFromSource(saved, exact)).toEqual({})
		expect(exact).toMatchObject({ name: saved.name, description: "", system: saved.system, tools })

		const edited = {
			...draft,
			system: "Use today's data.",
			servers: draft.servers.map((server) => ({ ...server, url: "https://reports.example/new" })),
		}
		const source = codec.parseAgentDefinition(codec.agentDefinitionYaml(editSourceBody(edited)))
		expect(source).toMatchObject({
			name: saved.name,
			description: "",
			system: edited.system,
			mcp_servers: [{ type: "url", name: "reports", url: "https://reports.example/new" }],
			tools,
		})
	})

	it("keeps the exact saved configuration and binds the archive to the API deployment", async () => {
		const source = codec.parseAgentDefinition(codec.agentDefinitionYaml(agent))
		expect(changesFromSource(agent, source)).toEqual({})
		expect(source).toMatchObject({ mcp_servers: agent.mcp_servers, tools: agent.tools })
		expect(changesFromSource(agent, { ...source, mcp_servers: [], tools: [] })).toEqual({
			mcp_servers: [],
			tools: [],
		})
		const archive = await agentProjectArchive(agent, "https://api.checkfu.test/")
		expect(archive.filename).toBe("padded.zip")
		const files = unzipSync(archive.contents)
		expect(Object.keys(files)).toEqual(["agents/padded.md", "checkfu-lock.json"])
		const definition = strFromU8(files["agents/padded.md"] ?? new Uint8Array())
		expect(definition).toContain("https://api.checkfu.test/schemas/apply/agent.json")
		expect(codec.parseAgentDefinition(definition)).toEqual(source)
		const lock = JSON.parse(strFromU8(files["checkfu-lock.json"] ?? new Uint8Array())) as unknown
		expect(lock).toMatchObject({
			version: 1,
			base_url: "https://api.checkfu.test",
			resources: {
				"./agents/padded.md": {
					kind: "agent",
					id: agent.id,
					hash: expect.stringMatching(/^[a-f0-9]{64}$/u),
				},
			},
		})
	})

	it.each([
		["isolated high surrogate", "memo📎".slice(0, -1)],
		["isolated low surrogate", "\uDC00"],
		["valid astral pair", "📎"],
		["literal replacement character", "\uFFFD"],
	])("preserves an Agent with %s through the archive bytes and lock", async (_label, unit) => {
		const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CreateAgentBody))
		const original = decode(
			JSON.stringify({
				name: `Pinned ${unit}`,
				model: agent.model,
				description: `Description ${unit}`,
				system: `Keep ${unit} and \\uD83D literally.`,
				mcp_servers: agent.mcp_servers,
				tools: agent.tools,
			}),
		)
		const saved = {
			...agent,
			name: original.name,
			description: original.description ?? null,
			system: original.system ?? null,
		}
		const zip = await agentProjectArchive(saved, "https://api.checkfu.test/")
		const files = unzipSync(zip.contents)
		const file = Object.keys(files).find((path) => path.endsWith(".md"))
		if (file === undefined) {
			throw new Error("The Agent archive did not contain its Markdown definition.")
		}
		const source = strFromU8(files[file] ?? new Uint8Array())
		const parsed = codec.parseAgentDefinition(source)
		expect(parsed).toMatchObject({
			name: original.name,
			description: original.description,
			system: original.system,
		})
		expect(source).toContain("https://api.checkfu.test/schemas/apply/agent.json")
		const hash = createHash("sha256")
			.update(lockedProjectJson(agentProjectDefinition(parsed)))
			.digest("hex")
		const lock: unknown = JSON.parse(strFromU8(files["checkfu-lock.json"] ?? new Uint8Array()))
		expect(lock).toMatchObject({
			base_url: "https://api.checkfu.test",
			resources: { [`./${file}`]: { id: saved.id, hash } },
		})
	})
})

it.each(Object.entries(starterDefinitions))(
	"saves the %s example with the selected Dashboard model",
	(id, starter) => {
		const file = new URL(`../../../examples/${id}/agents/agent.yaml`, import.meta.url)
		const example = codec.parseAgentDefinition(readFileSync(file, "utf8"))
		const model = "chosen-dashboard-model"
		expect(normalizeAgentCreateBody(example).model.id).toBe("gpt-6.2-sol")
		expect(normalizeAgentCreateBody(bodyOf(starterDraft(starter, model)))).toEqual(
			normalizeAgentCreateBody({ ...example, model }),
		)
	},
)

const limits = {
	default_model_spend_limit_micro_usd: 500_000,
	turn_timeout_seconds: 60,
	stream_idle_timeout_seconds: 30,
	requires_action_timeout_seconds: 120,
	max_identical_tool_calls: 5,
	max_tool_calls_per_turn: 40,
}
const mounts = {
	memory_stores: [
		{
			type: "memory_store",
			memory_store_id: "mem_test",
			access: "read_only",
			instructions: "Remember.",
		},
	],
	handoff_tools: ["transfer"],
} as const

it.each([...Object.entries(limits).map(([key, value]) => ({ [key]: value })), limits, mounts])(
	"round-trips settings %j through YAML and Form",
	(settings) => {
		const source = codec.parseAgentDefinition(
			codec.agentDefinitionYaml({ ...editSourceBody(draftOf(agent)), ...settings }),
		)
		expect(changesFromSource(agent, source)).toEqual(settings)
		const form = draftOf(source)
		expect(bodyOf(form)).toMatchObject(settings)
		expect(changesFromSource(agent, editSourceBody({ ...form, name: "New" }))).toEqual({
			...settings,
			name: "New",
		})
		const saved = { ...agent, ...settings }
		expect(changesFromSource(saved, editSourceBody(draftOf(saved)))).toEqual({})
	},
)

it("clears removed limits and explicitly emptied mount and handoff lists", () => {
	const saved = { ...agent, ...limits, ...mounts }
	const source = codec.parseAgentDefinition(
		codec.agentDefinitionYaml(editSourceBody(draftOf(agent))) +
			"memory_stores: []\nhandoff_tools: []\n",
	)
	expect(changesFromSource(saved, editSourceBody(draftOf(source)))).toEqual({
		...Object.fromEntries(Object.keys(limits).map((key) => [key, null])),
		memory_stores: [],
		handoff_tools: [],
	})
	expect(
		readAgentSource(codec, "name: Test\nmodel: test\nturn_timeout_seconds: null").error,
	).toBeTruthy()
})
