import { readdirSync, readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import {
	decodeSessionExtendedContext,
	decodeSessionResourcesJson,
} from "../src/Session/SessionSnapshotCodec.ts"
import { isStoredValueUnreadable } from "../src/Sqlite/StoredValue.ts"
import { parseRunPosition, parseRunProgress } from "../src/Workflow/AutomationRunExecutor.ts"
import { decodePersistedMountState } from "../src/Workspace/MountMaterializer.ts"

// A value a newer release wrote, such as a union member this release does not know, must fail to
// read instead of reading as a default that a later write would store over it.

const unreadableColumn = (read: () => void): string | undefined => {
	try {
		read()
	} catch (error) {
		return isStoredValueUnreadable(error) ? error.column : `threw ${String(error)}`
	}
	return undefined
}

describe("a stored value this release cannot read", () => {
	it.each([
		["system_context_json", () => decodeSessionExtendedContext('{"vault_ids":5}')],
		[
			"system_context_json",
			() => decodeSessionExtendedContext('{"preview":{"status":"from_the_next_release"}}'),
		],
		["resources_json", () => decodeSessionResourcesJson('[{"type":"from_the_next_release"}]')],
		["position_json", () => parseRunPosition('"from the next release"')],
		["progress_json", () => parseRunProgress('{"steps":5}')],
		["mount_state", () => decodePersistedMountState({ materialized: "from the next release" })],
	])("fails to read %s instead of answering a default", (column, read) => {
		expect(unreadableColumn(read)).toBe(column)
	})

	it("still reads an empty column as its default", () => {
		expect(decodeSessionExtendedContext("").vault_ids).toEqual([])
		expect(decodeSessionResourcesJson("")).toEqual([])
		expect(parseRunPosition("")).toEqual({})
		expect(parseRunProgress("")).toEqual({ steps: [] })
		expect(decodePersistedMountState(undefined)).toEqual({
			materialized: false,
			snapshot: undefined,
		})
	})

	it("reads every session a released server recorded", () => {
		const fixtures = new URL("../../../packages/domain/test/fixtures/", import.meta.url)
		let read = 0
		for (const file of readdirSync(fixtures).filter((name) => /^server-v.+\.json$/u.test(name))) {
			const { databases } = JSON.parse(readFileSync(new URL(file, fixtures), "utf8")) as {
				readonly databases: ReadonlyArray<{
					readonly tables: Readonly<
						Record<
							string,
							{ readonly rows: ReadonlyArray<Readonly<Record<string, string | number | null>>> }
						>
					>
				}>
			}
			for (const row of databases.flatMap(({ tables }) => tables["session_details"]?.rows ?? [])) {
				expect(() => decodeSessionExtendedContext(String(row["system_context_json"]))).not.toThrow()
				expect(() => decodeSessionResourcesJson(String(row["resources_json"]))).not.toThrow()
				read += 1
			}
		}
		expect(read).toBeGreaterThan(0)
	})
})
