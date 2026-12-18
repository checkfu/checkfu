import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { serialize } from "node:v8"
import { afterEach, expect, it } from "vitest"
import { storedDatabases } from "./StoredDatabases.ts"

const dirs: Array<string> = []

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

it("reads every table of a Durable Object's database, whole integers and bytes included", () => {
	const local = mkdtempSync(join(tmpdir(), "checkfu-stored-"))
	dirs.push(local)
	const directory = join(local, "SessionDO")
	mkdirSync(directory)
	const file = `${"a1".repeat(32)}.sqlite`
	const database = new DatabaseSync(join(directory, file))
	database.exec(
		"CREATE TABLE schema_meta (id INTEGER PRIMARY KEY, schema_version INTEGER NOT NULL); INSERT INTO schema_meta VALUES (1, 14);" +
			"CREATE TABLE steps (id TEXT, at INTEGER, body BLOB, note TEXT); INSERT INTO steps VALUES ('step_1', 1798828817943000000, x'0102ff', NULL);" +
			"CREATE TABLE _cf_KV (key BLOB PRIMARY KEY, value BLOB);",
	)
	database
		.prepare("INSERT INTO _cf_KV VALUES (?, ?)")
		.run(Buffer.from("lock"), serialize({ held: true, by: new Map([["a", 1]]) }))
	database.close()
	// A file that is not a Durable Object's, and a directory without one, are left out.
	mkdirSync(join(local, "empty"))

	const [stored, ...others] = storedDatabases(local)
	expect(others).toEqual([])
	expect(stored?.directory).toBe("SessionDO")
	expect(stored?.schemaVersion).toBe(14)
	expect(stored?.tables["steps"]?.rows).toEqual([
		{ id: "step_1", at: "1798828817943000000", body: { bytes_base64: "AQL/" }, note: null },
	])
	expect(stored?.tables["steps"]?.sql).toContain("CREATE TABLE steps")
	expect(stored?.tables["_cf_KV"]?.rows).toEqual([
		{ key: "lock", value: { held: true, by: { map: [["a", 1]] } } },
	])
})
