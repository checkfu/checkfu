import { describe, expect, it } from "@effect/vitest"
import { CreateAgentBody } from "@checkfu/sdk/Api"
import { AutomationGraph } from "@checkfu/sdk/Schemas"
import * as Arbitrary from "effect/Arbitrary"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import {
	agentDefinitionYaml,
	automationGraphYaml,
	parseAgentDefinition,
	parseAutomationGraph,
} from "../src/Document.ts"
import { formatProjectLockfile, ProjectLockfile } from "../src/Lockfile.ts"
import { resourceKinds } from "../src/Project.ts"

const encodeGraph = Schema.encodeSync(AutomationGraph)
const decodeLockfile = Schema.decodeUnknownSync(ProjectLockfile)
// The schema's record checks leave its own generator with empty records, so a lock is built from
// entries: unique paths in generated order, IDs that match their kind, and simple pending creates.
const prefixes = {
	agent: "agent_",
	environment: "env_",
	automation: "auto_",
	memory_store: "memstore_",
	vault: "vlt_",
	webhook: "whe_",
	budget: "bdg_",
} as const
const word = Arbitrary.schema(Schema.String.check(Schema.isPattern(/^[a-z0-9-]{1,8}$/u)))
const hash = Arbitrary.schema(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)))
const resourceKind = Arbitrary.schema(Schema.Literals(resourceKinds))
const lockfileState = Arbitrary.all({
	base_url: Arbitrary.schema(Schema.String),
	resources: Arbitrary.array(Arbitrary.all({ kind: resourceKind, name: word, hash }), {
		maxLength: 6,
	}),
	pending: Arbitrary.array(
		Arbitrary.all({
			kind: Arbitrary.schema(Schema.Literals(["agent", "environment", "memory_store", "vault"])),
			name: word,
			hash,
		}),
		{ maxLength: 4 },
	),
	pendingField: Arbitrary.schema(Schema.Boolean),
}).pipe(
	Arbitrary.map(({ base_url, resources, pending, pendingField }): ProjectLockfile => ({
		version: 1,
		base_url,
		resources: Object.fromEntries(
			resources.map(({ kind, name, hash }, index) => [
				`./${kind}/${name}-${index}.yaml`,
				{ kind, id: `${prefixes[kind]}${name}${index}`, hash },
			]),
		),
		...(pendingField || pending.length > 0
			? {
					pending_creates: Object.fromEntries(
						pending.map(({ kind, name, hash }, index) => [
							`./pending/${name}-${index}.yaml`,
							{ kind, key: `${name}${index}`, hash },
						]),
					),
				}
			: {}),
	})),
)
const encodeAgent = Schema.encodeUnknownExit(CreateAgentBody)
const decodeAgent = Schema.decodeUnknownExit(CreateAgentBody)
// Some rules (an MCP server URL's pattern) apply to the encoded text, so a generated agent counts
// only when its encoded form decodes.
const validAgent = Arbitrary.schema(CreateAgentBody).pipe(
	Arbitrary.filter((agent) => {
		const encoded = encodeAgent(agent)
		return Exit.isSuccess(encoded) && Exit.isSuccess(decodeAgent(encoded.value))
	}),
)

// What the printer leaves out on purpose: the pi harness, empty lists and metadata, null prose,
// and a model object that carries only an id.
const printed = (agent: CreateAgentBody) => ({
	...agent,
	harness: agent.harness === "pi" ? undefined : agent.harness,
	description: agent.description ?? undefined,
	system: agent.system ?? undefined,
	metadata: agent.metadata && Object.keys(agent.metadata).length > 0 ? agent.metadata : undefined,
	mcp_servers: agent.mcp_servers?.length ? agent.mcp_servers : undefined,
	tools: agent.tools?.length ? agent.tools : undefined,
	skills: agent.skills?.length ? agent.skills : undefined,
	memory_stores: agent.memory_stores?.length ? agent.memory_stores : undefined,
	handoff_tools: agent.handoff_tools?.length ? agent.handoff_tools : undefined,
	subagents: agent.subagents ?? undefined,
	model:
		typeof agent.model !== "string" &&
		agent.model.provider_credential_id === undefined &&
		agent.model.effort === undefined
			? agent.model.id
			: agent.model,
})

// Generated records have no prototype and decoded ones do, so values compare with toEqual.
describe("authoring round trips", () => {
	it.prop(
		"an Automation graph reads back from the YAML it prints",
		[AutomationGraph],
		([graph]) => {
			expect(parseAutomationGraph(automationGraphYaml(encodeGraph(graph)))).toEqual(graph)
		},
	)

	it.prop("an agent definition reads back from the YAML it prints", [validAgent], ([agent]) => {
		const decoded = Schema.decodeSync(CreateAgentBody)(Schema.encodeSync(CreateAgentBody)(agent))
		const once = parseAgentDefinition(agentDefinitionYaml(agent))
		expect(printed(once)).toEqual(printed(decoded))
		expect(parseAgentDefinition(agentDefinitionYaml(once))).toEqual(once)
	})

	it.prop("a project lock reads back from the text it formats", [lockfileState], ([state]) => {
		const text = formatProjectLockfile(state)
		const read = decodeLockfile(text)
		expect(read).toEqual({
			...state,
			pending_creates:
				state.pending_creates === undefined || Object.keys(state.pending_creates).length === 0
					? undefined
					: state.pending_creates,
		})
		expect(Object.keys(read.resources)).toEqual(Object.keys(state.resources).toSorted())
		expect(formatProjectLockfile(read)).toBe(text)
	})
})
