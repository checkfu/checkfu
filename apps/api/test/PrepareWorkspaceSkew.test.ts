import { EnvironmentConfig } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { SessionHostCalls } from "../src/Harness/SessionHostCalls.ts"
import { allowedHostsOf, pinnedAllowedHosts } from "../src/Workspace/MachineEgress.ts"
import {
	RepositoryMount,
	TurnToken,
	WorkspacePreparation,
	pinWorkspaceEnvironment,
} from "../src/Workspace/WorkspaceShapes.ts"

const LIMITED = Schema.decodeSync(EnvironmentConfig)({
	type: "cloud",
	networking: {
		type: "limited",
		allow_mcp_servers: false,
		allow_package_managers: false,
		allowed_hosts: ["api.example.com"],
	},
	setup: { packages: { npm: ["typescript"] } },
})

const previousArgs = Schema.Tuple([
	Schema.String,
	TurnToken,
	Schema.Array(RepositoryMount),
	Schema.NullOr(Schema.Array(Schema.String)),
])
const previousResult = Schema.Union([
	Schema.Struct({ ok: Schema.Literal(true) }),
	Schema.Struct({ ok: Schema.Literal(false), resource_id: Schema.String, message: Schema.String }),
	Schema.Struct({ ok: Schema.Literal(false), interrupted: Schema.Literal(true) }),
])
const decodeArgs = Schema.decodeUnknownSync(SessionHostCalls.prepareWorkspace.args)
const decodeResult = Schema.decodeUnknownSync(WorkspacePreparation)

describe("preparing a workspace across a deploy", () => {
	it("reads the arguments the previous API sends: a hosts list and no config", () => {
		expect(decodeArgs(["sess_1", { turn: 1 }, [], ["api.example.com"]])).toEqual([
			"sess_1",
			{ turn: 1 },
			[],
			["api.example.com"],
		])
	})

	it("sends the previous harness a hosts list it reads, with the config after it", () => {
		const sent = ["sess_1", { turn: 1 }, [], allowedHostsOf(LIMITED), LIMITED] as const
		expect(decodeArgs(sent)[4]).toEqual(LIMITED)
		expect(Schema.decodeUnknownSync(previousArgs)(sent.slice(0, 4))[3]).toEqual(["api.example.com"])
	})

	it("returns the prepared environment and its resolved machine credentials", () => {
		expect(
			Schema.decodeUnknownSync(previousResult)({ ok: true, environment_config: LIMITED }),
		).toEqual({
			ok: true,
		})
		expect(
			decodeResult({ ok: true, environment_config: LIMITED, machine_credentials: [] }),
		).toEqual({
			ok: true,
			environment_config: LIMITED,
			machine_credentials: [],
		})
	})

	it("reads a successful reply from a previous workspace that omits machine credentials", () => {
		const previous = { ok: true, environment_config: LIMITED }
		expect(decodeResult(previous)).toEqual(previous)
	})

	it("keeps a turn's networking from the hosts the previous API sent", () => {
		const pinned = pinWorkspaceEnvironment(undefined, { turn: 1 }, ["api.example.com"], undefined)
		expect(pinned).toEqual({ turn: 1, hosts: ["api.example.com"] })
		expect(pinnedAllowedHosts(pinned, undefined)).toEqual(["api.example.com"])
	})

	it("uses the config when the API sent one", () => {
		const pinned = pinWorkspaceEnvironment(undefined, { turn: 1 }, ["ignored.example"], LIMITED)
		expect(pinnedAllowedHosts(pinned, undefined)).toEqual(["api.example.com"])
	})

	it("keeps the networking a turn recovered after the deploy was given before it", () => {
		expect(pinnedAllowedHosts(undefined, ["api.example.com"])).toEqual(["api.example.com"])
		expect(pinnedAllowedHosts(undefined, null)).toBeNull()
		expect(pinnedAllowedHosts(undefined, undefined)).toEqual([])
	})
})
