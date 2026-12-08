import { existsSync, readFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { parse } from "yaml"
import { HARNESS_CONTRACT_IDS, HARNESS_CONTRACT_MATRIX } from "./HarnessContractMatrix.ts"
import { groupNames } from "./Journeys.ts"

const HarnessContractWorkflow = Schema.Struct({
	on: Schema.Struct({
		pull_request: Schema.Struct({
			paths: Schema.Array(Schema.String),
		}),
	}),
	jobs: Schema.Struct({
		contract: Schema.Struct({
			strategy: Schema.Struct({
				matrix: Schema.Struct({
					leg: Schema.Array(Schema.Struct({ group: Schema.String })),
				}),
			}),
		}),
	}),
})

const repoRoot = new URL("../../", import.meta.url)

it("covers every harness contract C1-C16 with valid groups and existing test files", () => {
	expect(HARNESS_CONTRACT_MATRIX.map((entry) => entry.id)).toEqual(HARNESS_CONTRACT_IDS)
	const knownGroups = new Set<string>(groupNames)
	for (const entry of HARNESS_CONTRACT_MATRIX) {
		expect(entry.title.length, entry.id).toBeGreaterThan(0)
		expect(entry.groups.length, entry.id).toBeGreaterThan(0)
		expect(entry.files.length, entry.id).toBeGreaterThan(0)
		for (const group of entry.groups) {
			expect(knownGroups.has(group), `${entry.id} references unknown group ${group}`).toBe(true)
		}
		for (const file of entry.files) {
			expect(existsSync(new URL(file, repoRoot)), `${entry.id} missing test file ${file}`).toBe(
				true,
			)
		}
	}
})

it("runs valid path-filtered harness contract legs on pull requests", () => {
	const raw = readFileSync(new URL(".github/workflows/harness-contract.yml", repoRoot), "utf8")
	const workflow = Schema.decodeUnknownSync(HarnessContractWorkflow)(parse(raw))
	const knownGroups = new Set<string>(groupNames)
	expect(workflow.on.pull_request.paths.length).toBeGreaterThan(0)
	const legs = workflow.jobs.contract.strategy.matrix.leg.map((leg) => leg.group)
	expect(legs.toSorted()).toEqual([
		"tool-contract",
		"tool-contract-native-a",
		"tool-contract-native-b",
	])
	for (const leg of legs) {
		expect(knownGroups.has(leg)).toBe(true)
	}
})
