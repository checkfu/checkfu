import { describe, expect, it } from "@effect/vitest"
import * as Schema from "effect/Schema"
import { Agent, AgentStateSnapshot } from "../src/Agent/Agent.aggregate.ts"
import { Automation, AutomationStateSnapshot } from "../src/Automation/Automation.aggregate.ts"
import { Environment, EnvironmentStateSnapshot } from "../src/Environment/Environment.aggregate.ts"
import { Memory, MemoryStateSnapshot } from "../src/Memory/Memory.aggregate.ts"
import { MemoryStore, MemoryStoreStateSnapshot } from "../src/Memory/MemoryStore.aggregate.ts"
import { EMPTY_RESOURCE_TIMESTAMPS } from "../src/ResourceTimestamps.ts"
import { Credential, CredentialStateSnapshot } from "../src/Vault/Credential.aggregate.ts"
import { Vault, VaultStateSnapshot } from "../src/Vault/Vault.aggregate.ts"

const cases = [
	["Agent", AgentStateSnapshot, Agent.definition.initial],
	["Automation", AutomationStateSnapshot, Automation.definition.initial],
	["Credential", CredentialStateSnapshot, Credential.definition.initial],
	["Environment", EnvironmentStateSnapshot, Environment.definition.initial],
	["Memory", MemoryStateSnapshot, Memory.definition.initial],
	["MemoryStore", MemoryStoreStateSnapshot, MemoryStore.definition.initial],
	["Vault", VaultStateSnapshot, Vault.definition.initial],
] as const

describe("resource timestamps", () => {
	for (const [name, snapshot, initial] of cases) {
		it(`reads a ${name} snapshot saved before it kept timestamps`, () => {
			const codec = Schema.toCodecJson(snapshot)
			const { schema_version, state } = Schema.encodeSync(codec)(initial) as {
				readonly schema_version: number
				readonly state: Schema.JsonObject
			}
			const { created_at: _c, updated_at: _u, archived_at: _a, ...untimed } = state
			expect(Schema.decodeSync(codec)({ schema_version, state: untimed })).toEqual({
				...initial,
				...EMPTY_RESOURCE_TIMESTAMPS,
			})
		})
	}
})
