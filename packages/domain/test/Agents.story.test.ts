import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import * as Domain from "@alchemy.run/domain"
import { Story } from "@alchemy.run/domain/Story"
import { describe, expect, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import {
	AGENT_STATE_SCHEMA_VERSION,
	Agent,
	AgentState,
	AgentStateSnapshot,
} from "../src/Agent/Agent.aggregate.ts"
import { AgentVersionId } from "../src/Agent/AgentVersion.id.ts"
import { AgentArchivedError } from "../src/Agent/AgentArchived.rejection.ts"
import { AgentNotFound } from "../src/Agent/AgentNotFound.rejection.ts"
import { NO_AGENT_SUBAGENTS, encodeAgentSubagents } from "../src/Agent/AgentSubagents.ts"
import {
	AgentVersionByNumberView,
	agentVersionLookupKey,
} from "../src/Agent/AgentVersionByNumberView.view.ts"
import { AgentView } from "../src/Agent/AgentView.view.ts"
import { AgentArchived, ArchiveAgent } from "../src/Agent/ArchiveAgent.command.ts"
import { AgentAlreadyExists, AgentCreated, CreateAgent } from "../src/Agent/CreateAgent.command.ts"
import {
	AgentUpdated,
	AgentVersionConflict,
	UpdateAgent,
} from "../src/Agent/UpdateAgent.command.ts"
import { Agents } from "../src/Agents.model.ts"
import { SessionResourceId } from "../src/Session/SessionResource.ts"
import {
	NO_AGENT_SKILLS,
	NO_SKILL_HISTORY,
	pinnedAgentSkills,
	withAgentSkillMounts,
	appendSkillHistory,
	encodeAgentSkills,
} from "../src/Agent/AgentSkills.ts"
import { NO_AGENT_SUBAGENTS } from "../src/Agent/AgentSubagents.ts"
import { EMPTY_RESOURCE_METADATA } from "../src/ResourceMetadata.ts"
import {
	NO_AGENT_TOOLS,
	NO_MCP_SERVERS,
	encodeAgentTools,
	encodeMcpServers,
} from "../src/Mcp/McpServers.ts"

const story = Story.make(Agents)

const t0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")
const t1 = DateTime.makeUnsafe("2026-01-01T00:05:00.000Z")
const t2 = DateTime.makeUnsafe("2026-01-01T00:10:00.000Z")

const standardConfiguration = {
	harness: "pi",
	metadata: EMPTY_RESOURCE_METADATA,
	model: { id: "gpt-5.4" },
	system: null,
	description: null,
	mcp_servers: NO_MCP_SERVERS,
	tools: NO_AGENT_TOOLS,
	skills: NO_AGENT_SKILLS,
} as const

describe("Agents", () => {
	it("round-trips current Agent facts with their full configuration", () => {
		const codec = Schema.toCodecJson(Schema.Union([AgentCreated, AgentUpdated]))
		for (const [_tag, version] of [
			["agent.created", 1],
			["agent.updated", 2],
		] as const) {
			const fact = {
				_tag,
				...standardConfiguration,
				subagents: encodeAgentSubagents({ max_concurrent: 2 }),
				model: {
					id: standardConfiguration.model.id,
					provider_credential_id: "pcrd_00000000000000000000000000000001",
					effort: "high",
				},
				name: "Provider key example",
				subagents: NO_AGENT_SUBAGENTS,
				version,
				version_id: `aver_${version}`,
			}
			expect(Schema.encodeSync(codec)(Schema.decodeSync(codec)(fact))).toEqual(fact)
			const { harness: _harness, ...missingHarness } = fact
			expect(() => Schema.decodeSync(codec)(missingHarness)).toThrow()
			const { provider_credential_id: _credential, ...model } = fact.model
			expect(() => Schema.decodeSync(codec)({ ...fact, model })).toThrow()
			const { effort: _effort, ...effortless } = fact.model
			expect(Schema.decodeSync(codec)({ ...fact, model: effortless }).model.effort).toBe("")
			const { skills: _skills, ...earlier } = fact
			expect(Schema.encodeSync(codec)(Schema.decodeSync(codec)(earlier))).toEqual(fact)
			const { subagents: _subagents, ...withoutSubagents } = fact
			expect(Schema.encodeSync(codec)(Schema.decodeSync(codec)(withoutSubagents))).toEqual({
				...fact,
				subagents: NO_AGENT_SUBAGENTS,
			})
		}
	})

	it("reads and writes only the current Agent snapshot", () => {
		const codec = Schema.toCodecJson(AgentStateSnapshot)
		const state = {
			...Agent.definition.initial,
			status: "active",
			version: 2,
			current_version_id: "aver_2",
			name: "Provider key example",
			model_id: standardConfiguration.model.id,
			provider_credential_id: "pcrd_00000000000000000000000000000001",
		} as const
		const snapshot = { schema_version: AGENT_STATE_SCHEMA_VERSION, state }
		expect(Schema.encodeSync(codec)(state)).toEqual(snapshot)
		expect(Schema.decodeSync(codec)(snapshot)).toEqual(state)
		const { created_at: _c, updated_at: _u, archived_at: _a, ...untimed } = state
		expect(Schema.decodeSync(codec)({ ...snapshot, state: untimed })).toEqual(state)
		expect(() => Schema.decodeSync(codec)({ ...snapshot, schema_version: 3 })).toThrow()
	})

	it.effect("pins a new agent version when only its inference credential changes", () => {
		const agent = Agent.ref("agent_key_change")
		const first = AgentVersionId.make("aver_key_first")
		const second = AgentVersionId.make("aver_key_second")
		const one = "pcrd_00000000000000000000000000000001"
		const two = "pcrd_00000000000000000000000000000002"
		const config = { ...standardConfiguration, name: "Provider key example" }
		return story(
			Story.given(
				agent,
				new AgentCreated({
					...config,
					model: { ...config.model, provider_credential_id: one },
					version: 1,
					version_id: first,
				}),
			),
			Story.when(
				new UpdateAgent({
					agent_id: agent.id,
					expected_version: 1,
					next_version_id: second,
					configuration: { ...config, model: { ...config.model, provider_credential_id: two } },
				}),
			),
			Story.then(
				agent,
				new AgentUpdated({
					...config,
					model: { ...config.model, provider_credential_id: two },
					version: 2,
					version_id: second,
				}),
			),
			Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 1), {
				id: first,
				model: { ...config.model, provider_credential_id: one, effort: "" },
			}),
			Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 2), {
				id: second,
				model: { ...config.model, provider_credential_id: two, effort: "" },
			}),
		)
	})

	it.effect("pins a new agent version when only its reasoning effort changes", () => {
		const agent = Agent.ref("agent_effort_change")
		const first = AgentVersionId.make("aver_effort_first")
		const second = AgentVersionId.make("aver_effort_second")
		const config = { ...standardConfiguration, name: "Effort example" }
		const model = (effort: string) => ({
			...config.model,
			provider_credential_id: "",
			effort,
		})
		return story(
			Story.given(
				agent,
				new AgentCreated({ ...config, model: model("high"), version: 1, version_id: first }),
			),
			Story.when(
				new UpdateAgent({
					agent_id: agent.id,
					expected_version: 1,
					next_version_id: second,
					configuration: { ...config, model: model("low") },
				}),
			),
			Story.then(
				agent,
				new AgentUpdated({ ...config, model: model("low"), version: 2, version_id: second }),
			),
			Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 1), {
				id: first,
				model: model("high"),
			}),
			Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 2), {
				id: second,
				model: model("low"),
			}),
			Story.view(AgentView, agent, { version: 2, model: model("low") }),
		)
	})

	it("round-trips every current harness in Agent state", () => {
		const encode = Schema.encodeSync(AgentState)
		const decode = Schema.decodeUnknownSync(AgentState)
		for (const harness of AGENT_HARNESSES) {
			const state = { ...Agent.definition.initial, harness }
			expect(decode(encode(state))).toEqual(state)
		}
		expect(() => decode({ ...Agent.definition.initial, harness: "" })).toThrow()
	})

	it.effect("keeps the harness on each version after a harness-only update", () => {
		const agent = Agent.ref("agent_harness")
		const first = AgentVersionId.make("aver_harness_first")
		const second = AgentVersionId.make("aver_harness_second")
		const configuration = {
			metadata: EMPTY_RESOURCE_METADATA,
			name: "Reviewer",
			model: { id: "anthropic/claude-sonnet-5-5" },
			system: null,
			description: null,
			mcp_servers: NO_MCP_SERVERS,
			tools: NO_AGENT_TOOLS,
		}
		return story(
			Story.clock(t0),
			Story.when(
				new CreateAgent({
					...configuration,
					agent_id: agent.id,
					version_id: first,
					harness: "pi",
				}),
			),
			Story.then(
				agent,
				new AgentCreated({
					...configuration,
					version: 1,
					version_id: first,
					harness: "pi",
				}),
			),
			Story.clock(t1),
			Story.when(
				new UpdateAgent({
					agent_id: agent.id,
					expected_version: 1,
					next_version_id: second,
					configuration: { ...configuration, harness: "opencode" },
				}),
			),
			Story.then(
				agent,
				new AgentUpdated({
					...configuration,
					version: 2,
					version_id: second,
					harness: "opencode",
				}),
			),
			Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 1), { harness: "pi" }),
			Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 2), {
				harness: "opencode",
			}),
		)
	})

	it.effect("versions an agent's skills and keeps each version's list", () => {
		const agent = Agent.ref("agent_skills")
		const v1 = AgentVersionId.make("aver_skills_1")
		const v2 = AgentVersionId.make("aver_skills_2")
		const stored = {
			artifact_id: "art_pdf",
			version: 3,
			manifest: "manifest_pdf",
			name: "pdf-forms",
			description: "Fill in PDF forms.",
		}
		const listed = [{ type: "skill", artifact_id: "art_pdf", version: 3 }] as const
		const skills = encodeAgentSkills([stored])!
		const config = { ...standardConfiguration, name: "Skilled", skills }
		const history = appendSkillHistory(
			appendSkillHistory(NO_SKILL_HISTORY, NO_AGENT_SKILLS, 1, skills),
			skills,
			2,
			NO_AGENT_SKILLS,
		)
		const head = { version: 2, skills: NO_AGENT_SKILLS, skill_history: history }
		expect(pinnedAgentSkills(head, 1)).toBe(skills)
		expect(pinnedAgentSkills(head, 2)).toBe(NO_AGENT_SKILLS)
		const mount = {
			...stored,
			id: SessionResourceId.make("sesrsc_sess_1_skill_0"),
			type: "skill" as const,
			mount_path: "/mnt/skills/pdf-forms",
		}
		expect(withAgentSkillMounts("sess_1", [], skills)).toEqual([mount])
		expect(
			withAgentSkillMounts(
				"sess_1",
				[{ ...mount, id: SessionResourceId.make("sesrsc_own"), version: 1 }],
				skills,
			),
		).toEqual([{ ...mount, id: "sesrsc_own", version: 1 }])
		return story(
			Story.when(new CreateAgent({ ...config, agent_id: agent.id, version_id: v1 })),
			Story.then(agent, new AgentCreated({ ...config, version: 1, version_id: v1 })),
			Story.when(
				new UpdateAgent({
					agent_id: agent.id,
					expected_version: 1,
					next_version_id: v2,
					configuration: config,
				}),
			),
			Story.then(agent),
			Story.state(agent, { version: 1, skills }),
			Story.when(
				new UpdateAgent({
					agent_id: agent.id,
					expected_version: 1,
					next_version_id: v2,
					configuration: { ...config, skills: NO_AGENT_SKILLS },
				}),
			),
			Story.then(
				agent,
				new AgentUpdated({ ...config, skills: NO_AGENT_SKILLS, version: 2, version_id: v2 }),
			),
			Story.state(agent, { version: 2, skills: NO_AGENT_SKILLS, skill_history: history }),
			Story.view(AgentView, agent, { version: 2, skills: [] }),
			Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 1), {
				skills: listed,
			}),
		)
	})

	it.effect(
		"keeps each version's MCP permissions and custom tools through edits, no-ops and archive",
		() => {
			const agent = Agent.ref("agent_capabilities")
			const v1 = AgentVersionId.make("aver_capabilities_1")
			const v2 = AgentVersionId.make("aver_capabilities_2")
			const v3 = AgentVersionId.make("aver_capabilities_3")
			const servers = [
				{ type: "url", name: "support", url: "https://mcp.example.com/mcp" },
			] as const
			const tools = [
				{
					type: "mcp_toolset",
					mcp_server_name: "support",
					default_config: { permission_policy: { type: "always_ask" } },
				},
				{
					type: "custom",
					name: "lookup_status",
					description: "Read a ticket's status",
					input_schema: { type: "object", properties: { ticket: { type: "string" } } },
				},
			] as const
			const changedTools = [
				{
					...tools[0],
					default_config: { permission_policy: { type: "always_allow" } },
				},
				{
					...tools[1],
					description: "Read an order's status",
					input_schema: { type: "object", properties: { order: { type: "integer" } } },
				},
			] as const
			const mcp_servers = encodeMcpServers(servers)!
			const initialTools = encodeAgentTools(tools)!
			const updatedTools = encodeAgentTools(changedTools)!
			const initial = {
				metadata: EMPTY_RESOURCE_METADATA,
				name: "Support",
				model: { id: "gpt-5.4" },
				system: null,
				description: null,
				mcp_servers,
				tools: initialTools,
			}
			return story(
				Story.when(
					new CreateAgent({
						harness: "pi",
						agent_id: agent.id,
						version_id: v1,
						...initial,
					}),
				),
				Story.when(
					new UpdateAgent({
						agent_id: agent.id,
						expected_version: 1,
						next_version_id: v2,
						configuration: { ...initial, harness: "pi", system: "Be concise." },
					}),
				),
				Story.state(agent, { version: 2, mcp_servers, tools: initialTools }),
				Story.when(
					new UpdateAgent({
						agent_id: agent.id,
						expected_version: 2,
						next_version_id: v3,
						configuration: {
							...initial,
							harness: "pi",
							system: "Be concise.",
							tools: updatedTools,
						},
					}),
				),
				Story.state(agent, { version: 3, mcp_servers, tools: updatedTools }),
				Story.then(
					agent,
					new AgentCreated({ harness: "pi", ...initial, version: 1, version_id: v1 }),
					new AgentUpdated({
						harness: "pi",
						...initial,
						version: 2,
						version_id: v2,
						system: "Be concise.",
					}),
					new AgentUpdated({
						harness: "pi",
						...initial,
						version: 3,
						version_id: v3,
						system: "Be concise.",
						tools: updatedTools,
					}),
				),
				Story.when(
					new UpdateAgent({
						agent_id: agent.id,
						expected_version: 3,
						next_version_id: AgentVersionId.make("aver_capabilities_unused"),
						configuration: {
							...initial,
							harness: "pi",
							system: "Be concise.",
							tools: updatedTools,
						},
					}),
				),
				Story.then(agent),
				Story.replied({ version: 3, version_id: v3 }),
				Story.when(new ArchiveAgent({ agent_id: agent.id })),
				Story.then(agent, new AgentArchived()),
				Story.state(agent, { status: "archived", version: 3, mcp_servers, tools: updatedTools }),
				Story.view(AgentView, agent, { version: 3, mcp_servers: servers, tools: changedTools }),
				Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 1), {
					id: v1,
					version: 1,
					system: null,
					mcp_servers: servers,
					tools,
				}),
				Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 2), {
					id: v2,
					version: 2,
					system: "Be concise.",
					mcp_servers: servers,
					tools,
				}),
				Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 3), {
					id: v3,
					version: 3,
					system: "Be concise.",
					mcp_servers: servers,
					tools: changedTools,
				}),
			)
		},
	)

	it.effect("is well defined", () =>
		Effect.scoped(Layer.build(Agents.layer(Layer.empty))).pipe(Effect.provide(Domain.InMemory)),
	)

	it.effect.each([
		{ shape: "a generated-style suffix", suffix: "1234" },
		{ shape: "a supplementary code point", suffix: String.fromCodePoint(65_536) },
		{ shape: "a replacement character", suffix: String.fromCodePoint(65_533) },
		{ shape: "an embedded NUL", suffix: `${String.fromCharCode(0)}_end` },
	])("admits a host-supplied Agent ID containing $shape", ({ suffix }) => {
		const id = `agent_${suffix}`
		const agent = Agent.ref(id)
		const version = AgentVersionId.make("aver_host")
		const configuration = { ...standardConfiguration, name: "Host-supplied Agent" }
		expect(agent.id).toBe(id)
		return story(
			Story.clock(t0),
			Story.when(new CreateAgent({ ...configuration, agent_id: agent.id, version_id: version })),
			Story.then(agent, new AgentCreated({ ...configuration, version: 1, version_id: version })),
			Story.replied({ version: 1, version_id: version }),
		)
	})

	it.effect(
		"reports the domain URI defect for an Agent ID containing an isolated surrogate",
		() => {
			const id = `agent_${String.fromCharCode(55_296)}`
			const agent = Agent.ref(id)
			const command = new CreateAgent({
				...standardConfiguration,
				name: "Host-supplied Agent",
				agent_id: agent.id,
				version_id: AgentVersionId.make("aver_host"),
			})
			return Effect.gen(function* () {
				const result = yield* Effect.exit(story(Story.clock(t0), Story.when(command)))
				expect(agent.id).toBe(id)
				expect(Exit.isFailure(result) && Cause.squash(result.cause)).toBeInstanceOf(URIError)
			})
		},
	)

	it.effect("creates an agent at version 1 and records that version by number", () => {
		const agent = Agent.ref("agent_001")
		const v1 = AgentVersionId.make("aver_001_1")
		return story(
			Story.clock(t0),
			Story.when(
				new CreateAgent({
					harness: "pi",
					mcp_servers: NO_MCP_SERVERS,
					tools: NO_AGENT_TOOLS,
					agent_id: agent.id,
					version_id: v1,
					name: "Coding Assistant",
					model: { id: "gpt-5.4" },
					system: "You are helpful.",
					description: "General coding agent",
				}),
			),
			Story.then(
				agent,
				new AgentCreated({
					harness: "pi",
					mcp_servers: "[]",
					tools: "[]",
					version: 1,
					version_id: v1,
					name: "Coding Assistant",
					model: { id: "gpt-5.4" },
					system: "You are helpful.",
					description: "General coding agent",
				}),
			),
			Story.replied({ version: 1, version_id: v1 }),
			Story.state(agent, {
				status: "active",
				version: 1,
				current_version_id: v1,
				name: "Coding Assistant",
				harness: "pi",
				model_id: "gpt-5.4",
				has_system: true,
				system: "You are helpful.",
				has_description: true,
				description: "General coding agent",
			}),
			Story.view(AgentView, agent, {
				id: agent.id,
				type: "agent",
				version: 1,
				current_version_id: v1,
				name: "Coding Assistant",
				model: { id: "gpt-5.4", provider_credential_id: "", effort: "" },
				system: "You are helpful.",
				description: "General coding agent",
				created_at: t0,
				updated_at: t0,
				archived_at: null,
			}),
			Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 1), {
				id: v1,
				agent_id: agent.id,
				type: "agent",
				version: 1,
				name: "Coding Assistant",
				model: { id: "gpt-5.4", provider_credential_id: "", effort: "" },
				system: "You are helpful.",
				description: "General coding agent",
				created_at: t0,
			}),
		)
	})

	it.effect("bumps version on changes and no-ops when config is unchanged", () => {
		const agent = Agent.ref("agent_002")
		const v1 = AgentVersionId.make("aver_002_1")
		const v2Unused = AgentVersionId.make("aver_002_unused")
		const v2 = AgentVersionId.make("aver_002_2")
		return story(
			Story.clock(t0),
			Story.when(
				new CreateAgent({
					harness: "pi",
					mcp_servers: NO_MCP_SERVERS,
					tools: NO_AGENT_TOOLS,
					agent_id: agent.id,
					version_id: v1,
					name: "Reviewer",
					model: { id: "gpt-5.4" },
					system: null,
					description: null,
				}),
			),
			Story.then(
				agent,
				new AgentCreated({
					harness: "pi",
					mcp_servers: "[]",
					tools: "[]",
					version: 1,
					version_id: v1,
					name: "Reviewer",
					model: { id: "gpt-5.4" },
					system: null,
					description: null,
				}),
			),
			Story.replied({ version: 1, version_id: v1 }),
			Story.clock(t1),
			Story.when(
				new UpdateAgent({
					agent_id: agent.id,
					expected_version: 1,
					next_version_id: v2Unused,
					configuration: { ...standardConfiguration, name: "Reviewer" },
				}),
			),
			Story.then(agent),
			Story.replied({ version: 1, version_id: v1 }),
			Story.when(
				new UpdateAgent({
					agent_id: agent.id,
					expected_version: 1,
					next_version_id: v2,
					configuration: {
						...standardConfiguration,
						name: "Reviewer",
						system: "Review every pull request carefully.",
						description: "Code reviewer",
					},
				}),
			),
			Story.then(
				agent,
				new AgentUpdated({
					harness: "pi",
					mcp_servers: "[]",
					tools: "[]",
					version: 2,
					version_id: v2,
					name: "Reviewer",
					model: { id: "gpt-5.4" },
					system: "Review every pull request carefully.",
					description: "Code reviewer",
				}),
			),
			Story.replied({ version: 2, version_id: v2 }),
			Story.state(agent, {
				version: 2,
				created_at: DateTime.toEpochMillis(t0),
				updated_at: DateTime.toEpochMillis(t1),
				archived_at: null,
			}),
			Story.view(AgentView, agent, {
				id: agent.id,
				type: "agent",
				version: 2,
				current_version_id: v2,
				name: "Reviewer",
				model: { id: "gpt-5.4", provider_credential_id: "", effort: "" },
				system: "Review every pull request carefully.",
				description: "Code reviewer",
				created_at: t0,
				updated_at: t1,
				archived_at: null,
			}),
			Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 1), {
				id: v1,
				agent_id: agent.id,
				type: "agent",
				version: 1,
				name: "Reviewer",
				model: { id: "gpt-5.4", provider_credential_id: "", effort: "" },
				system: null,
				description: null,
				created_at: t0,
			}),
			Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 2), {
				id: v2,
				agent_id: agent.id,
				type: "agent",
				version: 2,
				name: "Reviewer",
				model: { id: "gpt-5.4", provider_credential_id: "", effort: "" },
				system: "Review every pull request carefully.",
				description: "Code reviewer",
				created_at: t1,
			}),
		)
	})

	it.effect("enforces optimistic concurrency, duplicate ids, and archiving immutability", () => {
		const missing = Agent.ref("agent_missing")
		const agent = Agent.ref("agent_003")
		const v1 = AgentVersionId.make("aver_003_1")
		const v2 = AgentVersionId.make("aver_003_2")
		return story(
			Story.clock(t0),
			Story.when(
				new UpdateAgent({
					agent_id: missing.id,
					expected_version: 1,
					next_version_id: v2,
					configuration: { ...standardConfiguration, name: "Missing" },
				}),
			),
			Story.rejected(new AgentNotFound({ agent_id: missing.id })),
			Story.when(new ArchiveAgent({ agent_id: missing.id })),
			Story.rejected(new AgentNotFound({ agent_id: missing.id })),
			Story.when(
				new CreateAgent({
					harness: "pi",
					mcp_servers: NO_MCP_SERVERS,
					tools: NO_AGENT_TOOLS,
					agent_id: agent.id,
					version_id: v1,
					name: "Worker",
					model: { id: "gpt-5.4" },
					system: "Run tasks.",
					description: null,
				}),
			),
			Story.then(
				agent,
				new AgentCreated({
					harness: "pi",
					mcp_servers: "[]",
					tools: "[]",
					version: 1,
					version_id: v1,
					name: "Worker",
					model: { id: "gpt-5.4" },
					system: "Run tasks.",
					description: null,
				}),
			),
			Story.replied({ version: 1, version_id: v1 }),
			Story.when(
				new CreateAgent({
					harness: "pi",
					mcp_servers: NO_MCP_SERVERS,
					tools: NO_AGENT_TOOLS,
					agent_id: agent.id,
					version_id: v2,
					name: "Duplicate",
					model: { id: "gpt-5.4" },
					system: null,
					description: null,
				}),
			),
			Story.rejected(new AgentAlreadyExists({ agent_id: agent.id })),
			Story.when(
				new UpdateAgent({
					agent_id: agent.id,
					expected_version: 2,
					next_version_id: v2,
					configuration: { ...standardConfiguration, name: "Stale" },
				}),
			),
			Story.rejected(
				new AgentVersionConflict({
					agent_id: agent.id,
					expected_version: 2,
					current_version: 1,
				}),
			),
			Story.clock(t2),
			Story.when(new ArchiveAgent({ agent_id: agent.id })),
			Story.then(agent, new AgentArchived()),
			Story.state(agent, {
				status: "archived",
				version: 1,
				current_version_id: v1,
				name: "Worker",
				harness: "pi",
				model_id: "gpt-5.4",
				has_system: true,
				system: "Run tasks.",
				has_description: false,
				description: "",
				created_at: DateTime.toEpochMillis(t0),
				updated_at: DateTime.toEpochMillis(t2),
				archived_at: DateTime.toEpochMillis(t2),
			}),
			Story.when(new ArchiveAgent({ agent_id: agent.id })),
			Story.then(agent),
			Story.when(
				new UpdateAgent({
					agent_id: agent.id,
					expected_version: 1,
					next_version_id: v2,
					configuration: { ...standardConfiguration, name: "After Archive" },
				}),
			),
			Story.rejected(new AgentArchivedError({ agent_id: agent.id })),
			Story.view(AgentView, agent, {
				id: agent.id,
				type: "agent",
				version: 1,
				current_version_id: v1,
				name: "Worker",
				model: { id: "gpt-5.4", provider_credential_id: "", effort: "" },
				system: "Run tasks.",
				description: null,
				created_at: t0,
				updated_at: t2,
				archived_at: t2,
			}),
		)
	})

	it.effect("updates only the fields a command names and keeps the rest", () => {
		const agent = Agent.ref("agent_partial")
		const v = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => AgentVersionId.make(`aver_partial_${n}`))
		const configs = [
			{ name: "Planner", model: { id: "gpt-5.4" }, system: "Plan.", description: "Plans work" },
			{ name: "Planner II", model: { id: "gpt-5.4" }, system: "Plan.", description: "Plans work" },
			{ name: "Planner II", model: { id: "gpt-5.5" }, system: "Plan.", description: "Plans work" },
			{
				name: "Planner II",
				model: { id: "gpt-5.5" },
				system: "Plan well.",
				description: "Plans work",
			},
			{
				name: "Planner II",
				model: { id: "gpt-5.5" },
				system: "Plan well.",
				description: "Plans all",
			},
			{ name: "Planner II", model: { id: "gpt-5.5" }, system: null, description: "Plans all" },
			{ name: "Planner II", model: { id: "gpt-5.5" }, system: null, description: null },
			{ name: "Planner III", model: { id: "gpt-5.5" }, system: "", description: null },
			{ name: "Planner III", model: { id: "gpt-5.5" }, system: null, description: "" },
		] as const
		const update = (n: number) =>
			new UpdateAgent({
				agent_id: agent.id,
				expected_version: n,
				next_version_id: v[n]!,
				configuration: { ...standardConfiguration, ...configs[n]! },
			})
		const updated = (n: number) =>
			new AgentUpdated({
				harness: "pi",
				version: n + 1,
				version_id: v[n]!,
				...configs[n]!,
				mcp_servers: "[]",
				tools: "[]",
			})
		return story(
			Story.clock(t0),
			Story.given(
				agent,
				new AgentCreated({
					harness: "pi",
					mcp_servers: NO_MCP_SERVERS,
					tools: NO_AGENT_TOOLS,
					version: 1,
					version_id: v[0]!,
					...configs[0],
				}),
			),
			Story.clock(t1),
			Story.when(update(1)),
			Story.then(agent, updated(1)),
			Story.replied({ version: 2, version_id: v[1]! }),
			Story.when(update(2)),
			Story.then(agent, updated(2)),
			Story.replied({ version: 3, version_id: v[2]! }),
			Story.when(update(3)),
			Story.then(agent, updated(3)),
			Story.replied({ version: 4, version_id: v[3]! }),
			Story.when(update(4)),
			Story.then(agent, updated(4)),
			Story.replied({ version: 5, version_id: v[4]! }),
			Story.state(agent, {
				status: "active",
				version: 5,
				current_version_id: v[4]!,
				name: "Planner II",
				harness: "pi",
				model_id: "gpt-5.5",
				has_system: true,
				system: "Plan well.",
				has_description: true,
				description: "Plans all",
			}),
			Story.when(update(5)),
			Story.then(agent, updated(5)),
			Story.replied({ version: 6, version_id: v[5]! }),
			Story.when(update(6)),
			Story.then(agent, updated(6)),
			Story.replied({ version: 7, version_id: v[6]! }),
			Story.state(agent, {
				status: "active",
				version: 7,
				current_version_id: v[6]!,
				name: "Planner II",
				harness: "pi",
				model_id: "gpt-5.5",
				has_system: false,
				system: "",
				has_description: false,
				description: "",
			}),
			Story.clock(t2),
			Story.when(update(7)),
			Story.then(agent, updated(7)),
			Story.replied({ version: 8, version_id: v[7]! }),
			Story.when(update(8)),
			Story.then(agent, updated(8)),
			Story.replied({ version: 9, version_id: v[8]! }),
			Story.state(agent, {
				status: "active",
				version: 9,
				current_version_id: v[8]!,
				name: "Planner III",
				harness: "pi",
				model_id: "gpt-5.5",
				has_system: false,
				system: "",
				has_description: true,
				description: "",
			}),
			Story.view(AgentView, agent, {
				id: agent.id,
				type: "agent",
				version: 9,
				current_version_id: v[8]!,
				name: "Planner III",
				model: { id: "gpt-5.5", provider_credential_id: "", effort: "" },
				system: null,
				description: "",
				created_at: t0,
				updated_at: t2,
				archived_at: null,
			}),
			Story.view(AgentVersionByNumberView, agentVersionLookupKey(agent.id, 2), {
				id: v[1]!,
				agent_id: agent.id,
				type: "agent",
				version: 2,
				name: "Planner II",
				model: { id: "gpt-5.4", provider_credential_id: "", effort: "" },
				system: "Plan.",
				description: "Plans work",
				created_at: t1,
			}),
		)
	})

	it.effect("mints nothing for a complete configuration that matches the head", () => {
		const agent = Agent.ref("agent_partial_noop")
		const v1 = AgentVersionId.make("aver_partial_noop_1")
		const unused = AgentVersionId.make("aver_partial_noop_unused")
		const head = {
			name: "Steady",
			model: { id: "gpt-5.4" },
			system: "Hold.",
			description: null,
		}
		const noOp = (next = unused) =>
			new UpdateAgent({
				agent_id: agent.id,
				expected_version: 1,
				next_version_id: next,
				configuration: { ...standardConfiguration, ...head },
			})
		return story(
			Story.clock(t0),
			Story.given(
				agent,
				new AgentCreated({
					harness: "pi",
					mcp_servers: NO_MCP_SERVERS,
					tools: NO_AGENT_TOOLS,
					version: 1,
					version_id: v1,
					...head,
				}),
			),
			Story.clock(t1),
			Story.when(noOp()),
			Story.then(agent),
			Story.replied({ version: 1, version_id: v1 }),
			Story.when(noOp(v1)),
			Story.then(agent),
			Story.replied({ version: 1, version_id: v1 }),
			Story.view(AgentView, agent, {
				id: agent.id,
				type: "agent",
				version: 1,
				current_version_id: v1,
				...head,
				model: { ...head.model, provider_credential_id: "", effort: "" },
				created_at: t0,
				updated_at: t0,
				archived_at: null,
			}),
		)
	})

	it.effect("refuses to replace the configuration of a missing, stale or archived agent", () => {
		const missing = Agent.ref("agent_partial_missing")
		const agent = Agent.ref("agent_partial_refused")
		const v1 = AgentVersionId.make("aver_partial_refused_1")
		const v2 = AgentVersionId.make("aver_partial_refused_2")
		const head = {
			name: "Guarded",
			model: { id: "gpt-5.4" },
			system: null,
			description: "Kept",
		}
		return story(
			Story.clock(t0),
			Story.when(
				new UpdateAgent({
					agent_id: missing.id,
					expected_version: 1,
					next_version_id: v2,
					configuration: { ...standardConfiguration, name: "Missing" },
				}),
			),
			Story.rejected(new AgentNotFound({ agent_id: missing.id })),
			Story.given(
				agent,
				new AgentCreated({
					harness: "pi",
					mcp_servers: NO_MCP_SERVERS,
					tools: NO_AGENT_TOOLS,
					version: 1,
					version_id: v1,
					...head,
				}),
			),
			Story.when(
				new UpdateAgent({
					agent_id: agent.id,
					expected_version: 2,
					next_version_id: v2,
					configuration: { ...standardConfiguration, name: "Stale" },
				}),
			),
			Story.rejected(
				new AgentVersionConflict({ agent_id: agent.id, expected_version: 2, current_version: 1 }),
			),
			Story.when(new ArchiveAgent({ agent_id: agent.id })),
			Story.then(agent, new AgentArchived()),
			Story.when(
				new UpdateAgent({
					agent_id: agent.id,
					expected_version: 2,
					next_version_id: v2,
					configuration: { ...standardConfiguration, name: "Archived" },
				}),
			),
			Story.rejected(new AgentArchivedError({ agent_id: agent.id })),
			Story.state(agent, {
				status: "archived",
				version: 1,
				current_version_id: v1,
				name: "Guarded",
				harness: "pi",
				model_id: "gpt-5.4",
				has_system: false,
				system: "",
				has_description: true,
				description: "Kept",
			}),
		)
	})
})
