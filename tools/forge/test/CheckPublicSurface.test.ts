import { readFileSync } from "node:fs"
import { join } from "node:path"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import {
	PUBLIC_SURFACE_SNAPSHOT_RELATIVE_PATH,
	runPublicSurfaceCheck,
} from "../src/CheckPublicSurface.ts"
import { REPO_ROOT } from "../src/Generate.ts"
import {
	PublicSurfaceSnapshotSchema,
	canonicalizeStructuralSchema,
	computePublicSurfaceSnapshot,
	diffPublicSurfaceSnapshots,
} from "../src/PublicSurface.ts"
import type { PublicSurfaceSnapshot } from "../src/PublicSurface.ts"

const decodeSnapshot = Schema.decodeUnknownSync(Schema.fromJsonString(PublicSurfaceSnapshotSchema))

// Each snapshot reads the whole HTTP, SDK, CLI, YAML and MCP surface; package suites share the
// runner, so these tests need more than the default five seconds.
const WHOLE_SURFACE = { timeout: 30_000 }

describe("public surface freeze", () => {
	it("matches the committed public-surface snapshot", WHOLE_SURFACE, () => {
		const result = runPublicSurfaceCheck({ repoRoot: REPO_ROOT })
		expect(result.diffs).toEqual([])
		expect(result.ok).toBe(true)

		const committed = decodeSnapshot(
			readFileSync(join(REPO_ROOT, PUBLIC_SURFACE_SNAPSHOT_RELATIVE_PATH), "utf8"),
		)
		expect(committed).toEqual(result.snapshot)
	})

	it("captures all frozen public surface sections", WHOLE_SURFACE, () => {
		const snapshot = computePublicSurfaceSnapshot(REPO_ROOT)
		expect(Object.keys(snapshot.http.operations).length).toBeGreaterThan(100)
		expect(Object.keys(snapshot.http.schemas).length).toBeGreaterThan(30)
		expect(Object.keys(snapshot.events.sessionEvents)).toContain("agent.message")
		expect(Object.keys(snapshot.events.sessionEventPreviews)).toContain("event_delta")
		expect(Object.keys(snapshot.events.sendSessionEvents)).toContain("user.message")
		expect(snapshot.events.webhookEvents.types.length).toBeGreaterThan(0)
		expect(snapshot.sdk.entrypoints["."]?.values).toContain("Checkfu")
		expect(Object.keys(snapshot.sdk.resources).length).toBeGreaterThan(100)
		expect(Object.keys(snapshot.cli)).toContain("checkfu deploy")
		expect(Object.keys(snapshot.cli)).toContain("checkfu sessions connect")
		expect(Object.keys(snapshot.yaml).sort()).toEqual([
			"agent",
			"automation",
			"budget",
			"channel",
			"environment",
			"memory_store",
			"vault",
			"webhook",
		])
		expect(Object.keys(snapshot.mcp.codeModeTools).sort()).toEqual([
			"delegate_task",
			"execute_read",
			"execute_write",
			"message",
			"search",
			"task_status",
		])
		expect(Object.keys(snapshot.mcp.generatedTools).length).toBeGreaterThan(50)
	})

	it("strips editorial schema metadata while preserving wire fields named description/title", () => {
		const a: Schema.Json = {
			type: "object",
			title: "Agent",
			description: "First wording",
			properties: {
				description: { type: "string", description: "Field doc A" },
				title: { type: "string", summary: "Summary A" },
			},
			required: ["description"],
		}
		const b: Schema.Json = {
			type: "object",
			title: "Renamed doc title",
			description: "Second wording",
			properties: {
				description: { type: "string", description: "Field doc B" },
				title: { type: "string", summary: "Summary B" },
			},
			required: ["description"],
		}
		const c: Schema.Json = {
			type: "object",
			title: "Renamed doc title",
			description: "Second wording",
			properties: {
				title: { type: "string", summary: "Summary B" },
			},
			required: ["description"],
		}

		expect(canonicalizeStructuralSchema(a)).toEqual(canonicalizeStructuralSchema(b))
		expect(canonicalizeStructuralSchema(a)).not.toEqual(canonicalizeStructuralSchema(c))
	})

	it(
		"detects drift across HTTP paths/verbs/fields, events, SDK, CLI, YAML, and MCP",
		WHOLE_SURFACE,
		() => {
			const base = computePublicSurfaceSnapshot(REPO_ROOT)
			const getAgents = base.http.operations["GET /v1/agents"]
			expect(getAgents).toBeDefined()
			if (getAgents === undefined) {
				return
			}

			// 1. Added HTTP path/verb
			const addedPath: PublicSurfaceSnapshot = {
				...base,
				http: {
					...base.http,
					operations: {
						...base.http.operations,
						"POST /v1/unexpected": getAgents,
					},
				},
			}
			expect(diffPublicSurfaceSnapshots(base, addedPath)).toContain(
				'http.operations: added "POST /v1/unexpected"',
			)

			// 2. Changed response/request field
			const okResponse = getAgents.responses["200"]
			expect(okResponse).toBeDefined()
			if (okResponse === undefined) {
				return
			}
			const changedField: PublicSurfaceSnapshot = {
				...base,
				http: {
					...base.http,
					operations: {
						...base.http.operations,
						"GET /v1/agents": {
							...getAgents,
							responses: {
								...getAgents.responses,
								"200": {
									...okResponse,
									fields: [...(okResponse.fields ?? []), "extra_field"],
								},
							},
						},
					},
				},
			}
			expect(diffPublicSurfaceSnapshots(base, changedField)).toContain(
				'http.operations["GET /v1/agents"]: changed',
			)

			// 3. Removed event type
			const { "agent.message": _removedEvent, ...remainingEvents } = base.events.sessionEvents
			const removedEvent: PublicSurfaceSnapshot = {
				...base,
				events: {
					...base.events,
					sessionEvents: remainingEvents,
				},
			}
			expect(diffPublicSurfaceSnapshots(base, removedEvent)).toContain(
				'events.sessionEvents: removed "agent.message"',
			)

			// 4. Changed SDK export
			const rootSdk = base.sdk.entrypoints["."]
			expect(rootSdk).toBeDefined()
			if (rootSdk === undefined) {
				return
			}
			const changedSdk: PublicSurfaceSnapshot = {
				...base,
				sdk: {
					...base.sdk,
					entrypoints: {
						...base.sdk.entrypoints,
						".": {
							values: [...rootSdk.values, "UnexpectedExport"],
							types: rootSdk.types,
						},
					},
				},
			}
			expect(diffPublicSurfaceSnapshots(base, changedSdk)).toContain(
				'sdk.entrypoints["."]: changed',
			)

			// 5. Changed CLI command flag
			const deploy = base.cli["checkfu deploy"]
			expect(deploy).toBeDefined()
			if (deploy === undefined) {
				return
			}
			const changedCli: PublicSurfaceSnapshot = {
				...base,
				cli: {
					...base.cli,
					"checkfu deploy": {
						...deploy,
						flags: [
							...deploy.flags,
							{ name: "unexpected", aliases: [], required: false, type: "boolean" },
						],
					},
				},
			}
			expect(diffPublicSurfaceSnapshots(base, changedCli)).toContain(
				'cli["checkfu deploy"]: changed',
			)

			// 6. Changed YAML apply schema
			const agentYaml = base.yaml["agent"]
			expect(agentYaml).toBeDefined()
			if (agentYaml === undefined) {
				return
			}
			const changedYaml: PublicSurfaceSnapshot = {
				...base,
				yaml: {
					...base.yaml,
					agent: {
						...agentYaml,
						fields: [...agentYaml.fields, "unexpected_key"],
					},
				},
			}
			expect(diffPublicSurfaceSnapshots(base, changedYaml)).toContain('yaml["agent"]: changed')

			// 7. Changed MCP tool
			const executeWrite = base.mcp.codeModeTools["execute_write"]
			expect(executeWrite).toBeDefined()
			if (executeWrite === undefined) {
				return
			}
			const changedMcp: PublicSurfaceSnapshot = {
				...base,
				mcp: {
					...base.mcp,
					codeModeTools: {
						...base.mcp.codeModeTools,
						execute_write: {
							...executeWrite,
							destructive: !executeWrite.destructive,
						},
					},
				},
			}
			expect(diffPublicSurfaceSnapshots(base, changedMcp)).toContain(
				'mcp.codeModeTools["execute_write"]: changed',
			)
		},
	)
})
