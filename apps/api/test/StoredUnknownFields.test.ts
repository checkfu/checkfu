import { readdirSync, readFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"

// The release before reads what this one stores, so a reader of stored JSON or kv ignores a field it
// does not know. Effect's decoders ignore one unless told `onExcessProperty: "error"`; the server's
// source says that only where a listed reason makes it about something other than stored data.

const repo = new URL("../../../", import.meta.url)

const SERVER_SOURCES = ["apps/api/src/", "packages/domain/src/", "packages/pi/src/"]

const NOT_STORED_DATA = new Map([
	[
		"packages/pi/src/Workspace/Tools.ts",
		"the JSON Schema of a workspace tool's arguments, which a model's call is checked against",
	],
])

const strictFiles = () =>
	SERVER_SOURCES.flatMap((dir) =>
		readdirSync(new URL(dir, repo), { recursive: true, encoding: "utf8" })
			.filter((file) => file.endsWith(".ts"))
			.map((file) => `${dir}${file}`),
	).filter((file) => /onExcessProperty:\s*"error"/u.test(readFileSync(new URL(file, repo), "utf8")))

describe("stored values ignore fields they do not know", () => {
	it("decodes stored JSON with a field a newer release added", () => {
		const Stored = Schema.Struct({ status: Schema.Literals(["idle", "running"]) })
		expect(
			Schema.decodeSync(Schema.fromJsonString(Stored))(
				JSON.stringify({ status: "idle", added_later: { nested: true } }),
			),
		).toEqual({ status: "idle" })
	})

	it("refuses an unknown field only where the server does not read stored data", () => {
		expect(strictFiles().filter((file) => !NOT_STORED_DATA.has(file))).toEqual([])
		expect([...NOT_STORED_DATA.keys()].filter((file) => !strictFiles().includes(file))).toEqual([])
	})
})
