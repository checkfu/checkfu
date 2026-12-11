import { readdirSync, readFileSync } from "node:fs"
import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { Agent, AgentStateSnapshot } from "../src/Agent/Agent.aggregate.ts"
import {
	AgentVersionByNumberView,
	agentVersionLookupKey,
} from "../src/Agent/AgentVersionByNumberView.view.ts"
import { AgentCreated } from "../src/Agent/CreateAgent.command.ts"
import { decodeSessionInputs } from "../src/Automation/AutomationTypes.ts"
import { EnvironmentCreated } from "../src/Environment/CreateEnvironment.command.ts"
import { Environment, EnvironmentStateSnapshot } from "../src/Environment/Environment.aggregate.ts"
import { FileCreated } from "../src/File/CreateFile.command.ts"
import { FileReserved } from "../src/File/ReserveFile.command.ts"
import { File, FileStateSnapshot } from "../src/File/File.aggregate.ts"
import { SessionCreated } from "../src/Session/CreateSession.command.ts"
import { Session } from "../src/Session/Session.aggregate.ts"
import { SessionView } from "../src/Session/SessionView.view.ts"
import {
	ToolConfirmation,
	ToolConfirmationStateSnapshot,
	ToolResultReturned,
} from "../src/Session/ToolConfirmation.aggregate.ts"
import { Credential, CredentialStateSnapshot } from "../src/Vault/Credential.aggregate.ts"
import { Vault, VaultStateSnapshot } from "../src/Vault/Vault.aggregate.ts"
import {
	WebhookEndpoint,
	WebhookEndpointStateSnapshot,
} from "../src/Webhook/WebhookEndpoint.aggregate.ts"
import released from "./fixtures/server-v0.0.2.json"

// The public v0.0.2 encoders produced these records after the original folds.
const creation = (aggregate: string, id: string) => ({
	id,
	stream: `${aggregate}/${id}`,
	seq: 1,
	at: DateTime.makeUnsafe("2026-01-01T12:00:00.000Z"),
	commandId: `create-${id}`,
	correlationId: `create-${id}`,
})

describe("storage written by server v0.0.2", { tags: ["acceptance"] }, () => {
	it("reads the saved Agent and rebuilds the exact pinned version", () => {
		const readAgent = Schema.decodeUnknownSync(AgentStateSnapshot)
		expect(readAgent(released.agent.snapshot)).toMatchObject({
			status: "active",
			workspace_id: "ws_default",
			version: 1,
			current_version_id: "agentv_reading_list",
			model_effort: "",
			skills: "[]",
			skill_history: "[]",
			subagents: "",
			metadata: '{"team":"library"}',
		})
		const agent = Agent.ref("agent_reading_list")
		const event = Schema.decodeUnknownSync(AgentCreated)(released.agent.event)
		expect(
			AgentVersionByNumberView.evolve(null, {
				name: "Agent",
				event,
				source: agent,
				key: agentVersionLookupKey(agent.id, 1),
				envelope: creation("Agent", agent.id),
			}),
		).toMatchObject({
			agent_id: agent.id,
			id: "agentv_reading_list",
			version: 1,
			model: { id: "openai/gpt-5", effort: "" },
			system: null,
			skills: [],
			subagents: null,
		})
		expect(
			readAgent({
				...released.agent.snapshot,
				state: { ...released.agent.snapshot.state, model_effort: "high" },
			}).model_effort,
		).toBe("high")
	})

	it("replays a saved Session and its mounted File without adding Vault access", () => {
		const decode = Schema.decodeUnknownSync(SessionCreated)
		const event = decode(released.session)
		const session = Session.ref("ses_reading_list")
		expect(
			SessionView.evolve(null, {
				name: "Session",
				event,
				source: session,
				envelope: creation("Session", session.id),
			}),
		).toMatchObject({
			id: "ses_reading_list",
			agent_id: "agent_reading_list",
			agent_version: 1,
			environment_id: "env_library",
			title: "Reading list draft",
			resources: released.session.resources,
			vault_ids: [],
			metadata: "{}",
			workspace_id: "ws_default",
		})
		expect(Schema.decodeSync(FileStateSnapshot)(released.file.snapshot)).toMatchObject({
			status: "ready",
			filename: "reading-list.txt",
			sha256: released.session.resources[0]?.sha256,
			size: 12,
			expires_in_seconds: 0,
			internal: false,
		})
		expect(Schema.decodeUnknownSync(FileCreated)(released.file.event)).toMatchObject({
			expires_in_seconds: 0,
			internal: false,
		})
		expect(decode({ ...released.session, vault_ids: ["vault_library"] }).vault_ids).toEqual([
			"vault_library",
		])
		expect(() => decode({ ...released.session, vault_ids: null })).toThrow()
	})

	it("preserves saved workspace resources without enabling an Environment runner key", () => {
		expect(
			Schema.decodeSync(EnvironmentStateSnapshot)(released.environment.snapshot),
		).toMatchObject({
			workspace_id: "ws_default",
			config: { type: "cloud", networking: { type: "unrestricted" } },
			name: "Library",
			runner_key_digest: "",
			runner_key_created_at: null,
		})
		expect(
			Schema.decodeUnknownSync(EnvironmentCreated)(released.environment.event).workspace_id,
		).toBe("ws_default")
		expect(Schema.decodeSync(VaultStateSnapshot)(released.vault)).toMatchObject({
			workspace_id: "ws_default",
			display_name: "Library vault",
		})
		expect(Schema.decodeUnknownSync(CredentialStateSnapshot)(released.credential)).toMatchObject({
			workspace_id: "ws_default",
			vault_id: "vault_library",
			auth: released.credential.state.auth,
			url_claim: released.credential.state.url_claim,
		})
		expect(Schema.decodeSync(WebhookEndpointStateSnapshot)(released.webhook)).toMatchObject({
			workspace_id: "ws_default",
			url: "https://hooks.example.test/reading-list",
			event_types: '["session.created"]',
		})
	})

	it("keeps scheduled Automations unattended when their stored inputs lack an approval mode", () => {
		expect(Option.getOrThrow(decodeSessionInputs(released.automationInputs))).toEqual({
			resources: [],
			vault_ids: [],
			mcp_server_credentials: [],
			machine_credentials: [],
			custom_tools: "refuse",
			approvals: "refuse",
		})
		const waiting = released.automationInputs.replace(/\}$/u, ',"approvals":"wait"}')
		expect(Option.getOrThrow(decodeSessionInputs(waiting)).approvals).toBe("wait")
	})

	it("reads released pending and returned tool confirmation snapshots", () => {
		const read = Schema.decodeUnknownSync(ToolConfirmationStateSnapshot)
		const { pending, returned } = released.toolConfirmation
		expect(read(pending)).toEqual({ ...pending.state, result_images: "" })
		expect(read(returned)).toEqual({ ...returned.state, result_images: "" })
		expect(
			read({ ...returned, state: { ...returned.state, result_images: "stored image references" } }),
		).toEqual({ ...returned.state, result_images: "stored image references" })
		expect(() => read({ ...returned, state: { ...returned.state, result_images: null } })).toThrow()
	})

	it("replays released text-only tool result events", () => {
		const read = Schema.decodeUnknownSync(ToolResultReturned)
		const { event } = released.toolConfirmation
		expect(read(event)).toMatchObject({ ...event, images: "" })
		expect(read({ ...event, images: "stored image references" })).toMatchObject({
			...event,
			images: "stored image references",
		})
		expect(() => read({ ...event, images: null })).toThrow()
	})
})

const Recorded = Schema.Struct({
	agent: Schema.Struct({ event: Schema.Unknown, snapshot: Schema.Unknown }),
	environment: Schema.Struct({ event: Schema.Unknown, snapshot: Schema.Unknown }),
	file: Schema.Struct({ event: Schema.Unknown, snapshot: Schema.Unknown }),
	vault: Schema.Unknown,
	credential: Schema.Unknown,
	webhook: Schema.Unknown,
	session: Schema.Unknown,
	toolConfirmation: Schema.Struct({
		pending: Schema.Unknown,
		returned: Schema.Unknown,
		event: Schema.Unknown,
	}),
})
const readRecorded = Schema.decodeUnknownSync(Schema.fromJsonString(Recorded))

const FIXTURES = new URL("./fixtures/", import.meta.url)
const releases = readdirSync(FIXTURES)
	.filter((name) => /^server-v.+\.json$/u.test(name))
	.toSorted()

const envelope = <Id extends string>(aggregate: string, id: Id) => ({
	...creation(aggregate, id),
	id,
})

const brokenRules = <S>(
	invariants: { readonly [name: string]: (state: S) => boolean } | undefined,
	state: S,
): ReadonlyArray<string> =>
	Object.entries(invariants ?? {}).flatMap(([name, holds]) => (holds(state) ? [] : [name]))

// A recording holds each state and event as JSON, so it is read through the state's JSON codec.
const readStored = <S, E>(state: Schema.Codec<S, E>) =>
	Schema.decodeUnknownSync(Schema.toCodecJson(state))

// An upload reserves its File before creating it; a release may record either as the first event.
const foldFirstFile = (stored: unknown) => {
	const file = File.definition
	const at = envelope("File", File.ref("file_reading_list").id)
	const event = readStored(Schema.Union([FileReserved, FileCreated]))(stored)
	return event._tag === "file.reserved"
		? file.evolve["file.reserved"](file.initial, event, at)
		: file.evolve["file.created"](file.initial, event, at)
}

const checked = (recorded: typeof Recorded.Type) => {
	const agent = Agent.definition
	const environment = Environment.definition
	const file = File.definition
	const session = Session.definition
	const confirmation = ToolConfirmation.definition
	const pending = readStored(confirmation.state)(recorded.toolConfirmation.pending)
	return {
		"Agent snapshot": brokenRules(
			agent.invariants,
			readStored(agent.state)(recorded.agent.snapshot),
		),
		"Agent folded from agent.created": brokenRules(
			agent.invariants,
			agent.evolve["agent.created"](
				agent.initial,
				readStored(AgentCreated)(recorded.agent.event),
				envelope("Agent", Agent.ref("agent_reading_list").id),
			),
		),
		"Environment snapshot": brokenRules(
			environment.invariants,
			readStored(environment.state)(recorded.environment.snapshot),
		),
		"Environment folded from environment.created": brokenRules(
			environment.invariants,
			environment.evolve["environment.created"](
				environment.initial,
				readStored(EnvironmentCreated)(recorded.environment.event),
				envelope("Environment", Environment.ref("env_library").id),
			),
		),
		"File snapshot": brokenRules(file.invariants, readStored(file.state)(recorded.file.snapshot)),
		"File folded from its first event": brokenRules(
			file.invariants,
			foldFirstFile(recorded.file.event),
		),
		"Vault snapshot": brokenRules(
			Vault.definition.invariants,
			readStored(Vault.definition.state)(recorded.vault),
		),
		"Credential snapshot": brokenRules(
			Credential.definition.invariants,
			readStored(Credential.definition.state)(recorded.credential),
		),
		"WebhookEndpoint snapshot": brokenRules(
			WebhookEndpoint.definition.invariants,
			readStored(WebhookEndpoint.definition.state)(recorded.webhook),
		),
		"Session folded from session.created": brokenRules(
			session.invariants,
			session.evolve["session.created"](
				session.initial,
				readStored(SessionCreated)(recorded.session),
				envelope("Session", Session.ref("ses_reading_list").id),
			),
		),
		"ToolConfirmation pending snapshot": brokenRules(confirmation.invariants, pending),
		"ToolConfirmation returned snapshot": brokenRules(
			confirmation.invariants,
			readStored(confirmation.state)(recorded.toolConfirmation.returned),
		),
		"ToolConfirmation pending folded with tool_confirmation.returned": brokenRules(
			confirmation.invariants,
			confirmation.evolve["tool_confirmation.returned"](
				pending,
				readStored(ToolResultReturned)(recorded.toolConfirmation.event),
				envelope("ToolConfirmation", ToolConfirmation.ref("tc_reading_list").id),
			),
		),
	}
}

describe.each(releases)("storage recorded by %s", { tags: ["acceptance"] }, (release) => {
	it("decodes and folds through today's aggregates without breaking an invariant", () => {
		const recorded = readRecorded(readFileSync(new URL(release, FIXTURES), "utf8"))
		const broken = Object.entries(checked(recorded)).filter(([, rules]) => rules.length > 0)
		expect(Object.fromEntries(broken)).toEqual({})
	})
})
