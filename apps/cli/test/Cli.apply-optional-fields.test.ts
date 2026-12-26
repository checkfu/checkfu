import { IsSupportedAgentModel } from "@checkfu/api/Http/AgentsHandlers"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { expect, it } from "@effect/vitest"
import type { CreateAgentBody, CreateAutomationBody, CreateEnvironmentBody } from "@checkfu/sdk/Api"
import type { AgentModelWithCredential } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import type * as Schema from "effect/Schema"
import { ProjectFilesystem } from "../src/Project/Filesystem.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"

type Body = Readonly<Record<string, Schema.Json>>

interface Case {
	readonly set: Schema.Json
	/** The value that means the same as leaving the field out, when there is one. */
	readonly empty?: Schema.Json
	/** What else the API needs in the file to accept the field. */
	readonly beside?: Body
}

const id = "fixture-model"
const lookUp = {
	type: "custom",
	name: "look_up",
	description: "Looks up a customer",
	input_schema: { type: "object" },
}
const agent = { name: "Subject", model: { id } }
const graph = { name: "Subject", start: "done", nodes: { done: { type: "end" } } }
const automation = {
	name: "Subject",
	agent: "../agents/helper.yaml",
	environment_id: "../environments/cloud.yaml",
	initial_events: [{ type: "user.message", content: [{ type: "text", text: "Write." }] }],
}
const metadata = { set: { team: "ops" }, empty: {} }
const description = { set: "What it is for", empty: null }

const agentFields: Record<Exclude<keyof CreateAgentBody, "name" | "model">, Case> = {
	replies_only: { set: true, empty: false },
	system: { set: "Be brief.", empty: null },
	description,
	metadata,
	mcp_servers: {
		set: [{ type: "url", name: "docs", url: "https://docs.example.com/mcp" }],
		empty: [],
	},
	tools: {
		set: [lookUp],
		empty: [],
	},
	skills: { set: [{ type: "skill", artifact_id: "SKILL_ID" }], empty: [] },
	subagents: { set: {}, empty: null },
	requires_action_timeout_seconds: { set: 3600 },
	git_identity: { set: { name: "Bot", email: "bot@example.com" } },
	default_model_spend_limit_micro_usd: { set: 5_000_000 },
	memory_stores: { set: [{ type: "default" }], empty: [] },
	turn_timeout_seconds: { set: 600 },
	stream_idle_timeout_seconds: { set: 60 },
	max_identical_tool_calls: { set: 5 },
	max_tool_calls_per_turn: { set: 50 },
	handoff_tools: { set: ["look_up"], empty: [], beside: { tools: [lookUp] } },
}

const modelFields: Record<
	Exclude<keyof AgentModelWithCredential, "id" | "provider_credential_id">,
	Case
> = {
	effort: { set: "high", empty: null },
	fallbacks: { set: [{ id }], empty: [] },
}

const sessionFields = {
	description,
	metadata,
	schedule: {
		set: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
		empty: null,
	},
	resources: {
		set: [{ type: "memory_store", memory_store_id: "../memory_stores/notes.yaml" }],
		empty: [],
	},
	vault_ids: { set: ["../vaults/keys.yaml"], empty: [] },
	mcp_server_credentials: {
		set: [{ mcp_server_name: "docs", credential_id: "CREDENTIAL_ID" }],
		empty: [],
		beside: { vault_ids: ["VAULT_ID"] },
	},
	machine_credentials: {
		set: [{ credential_id: "MACHINE_ID", env: "DOCS_TOKEN" }],
		empty: [],
		beside: { vault_ids: ["VAULT_ID"] },
	},
	custom_tools: { set: "wait", empty: "refuse" },
	approvals: { set: "wait", empty: "refuse" },
	connections: { set: { crm: "https://crm.example.com" }, empty: {} },
	run_budget_micro_usd: { set: 5_000_000 },
	platform_triggers: { set: [{ event: "artifact.created" }], empty: [] },
	polling: {
		set: { url: "https://feed.example.com/items", every_seconds: 600 },
		empty: null,
	},
} satisfies Partial<Record<keyof CreateAutomationBody, Case>>

const graphFields: Record<
	Exclude<keyof CreateAutomationBody, "name" | "start" | "nodes" | keyof typeof sessionFields>,
	Case
> = {
	agent: { set: "../agents/helper.yaml" },
	environment_id: { set: "../environments/cloud.yaml" },
	initial_events: { set: automation.initial_events },
}

// An Environment keeps config settings its file leaves out; Cli.apply.test.ts covers that.
const environmentFields: Record<Exclude<keyof CreateEnvironmentBody, "name" | "config">, Case> = {
	description,
	metadata,
}

const cases = (
	file: string,
	base: Body,
	fields: Readonly<Record<string, Case>>,
	place: (field: Body) => Body = (field) => field,
) =>
	Object.entries(fields).map(([field, { set, empty, beside }]) => {
		const without = { ...base, ...beside }
		return {
			file,
			field,
			without,
			withField: { ...without, ...place({ [field]: set }) },
			withEmpty: empty === undefined ? undefined : { ...without, ...place({ [field]: empty }) },
		}
	})

it.each([
	...cases("agents/subject.yaml", agent, agentFields),
	...cases("agents/subject.yaml", agent, modelFields, (field) => ({ model: { id, ...field } })),
	...cases("automations/subject.yaml", automation, sessionFields),
	...cases("automations/subject.yaml", graph, graphFields),
	...cases("environments/subject.yaml", { name: "Subject" }, environmentFields),
])(
	"$file: $field is removed when the file leaves it out",
	({ file, without, withField, withEmpty }) =>
		Effect.runPromise(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem
				const path = yield* Path.Path
				const root = yield* fs.makeTempDirectoryScoped()
				const cli = yield* makeTestServer().pipe(
					Effect.provideService(IsSupportedAgentModel, () => true),
				)
				const created = (args: ReadonlyArray<string>, body?: Body) =>
					cli
						.run(
							[...args, "--transform", "id", "-r"],
							body === undefined ? undefined : { stdin: JSON.stringify(body) },
						)
						.pipe(Effect.map(({ stdout }) => stdout.trim()))
				const vault = yield* created(["vaults", "create", "--display-name", "Docs"])
				const credential = (match: "exact" | "prefix", target: string) =>
					created(["vaults:credentials", "create", "--vault-id", vault], {
						auth: {
							type: "static_secret",
							token: "optional-fields-fixture",
							scope: { match, targets: [target] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						},
					})
				const server = yield* credential("exact", "https://docs.example.com/mcp")
				const machine = yield* credential("prefix", "https://api.example.com/")
				const skill = yield* created(["artifacts", "create"], {
					name: "brief",
					files: [
						{
							path: "SKILL.md",
							content: "---\nname: brief\ndescription: Be brief\n---\nBe brief.\n",
						},
					],
				})
				const write = (relative: string, body: Body) => {
					const source = JSON.stringify(body)
						.replaceAll("VAULT_ID", vault)
						.replaceAll("CREDENTIAL_ID", server)
						.replaceAll("MACHINE_ID", machine)
						.replaceAll("SKILL_ID", skill)
					const target = path.join(root, relative)
					return fs
						.makeDirectory(path.dirname(target), { recursive: true })
						.pipe(Effect.andThen(fs.writeFileString(target, source)))
				}
				yield* write("agents/helper.yaml", {
					name: "Helper",
					model: id,
					mcp_servers: agentFields.mcp_servers.set,
				})
				yield* write("environments/cloud.yaml", { name: "Cloud" })
				yield* write("vaults/keys.yaml", { display_name: "Keys" })
				yield* write("memory_stores/notes.yaml", { name: "Notes" })
				const apply = (body: Body) =>
					Effect.gen(function* () {
						yield* write(file, body)
						const result = yield* cli.run(
							["apply", "--lock-file", path.join(root, "checkfu-lock.json"), "--yes", root],
							{ fileSystem: ProjectFilesystem.pipe(Layer.provide(NodeFileSystem.layer)) },
						)
						if (result.exitCode !== 0) {
							return result.stderr
						}
						const rows = JSON.parse(result.stdout) as ReadonlyArray<{
							readonly file: string
							readonly action: string
						}>
						return rows.find((row) => row.file === `./${file}`)?.action
					})
				expect(yield* Effect.forEach([without, withField, without, without], apply)).toEqual([
					"create",
					"update",
					"update",
					"unchanged",
				])
				if (withEmpty !== undefined) {
					expect(yield* Effect.forEach([withEmpty, withField, withEmpty], apply)).toEqual([
						"unchanged",
						"update",
						"update",
					])
				}
			}).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeFileSystem.layer, Path.layer))),
		),
)
