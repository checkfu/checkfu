import { expect, it } from "vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
	CreateEnvironmentBody,
	CreateSessionBody,
	SendSessionEventsBody,
	UpdateAutomationBody,
} from "../src/Api.ts"
import { fieldPath } from "../src/FieldPath.ts"
import { requestSchemaMessage } from "../src/RequestFields.ts"
import { ArtifactFilesInput, AutomationNode, FileMountParams } from "../src/Schemas.ts"

const refusalOf = (schema: Schema.Decoder<unknown>, body: unknown) =>
	requestSchemaMessage(
		Effect.runSync(
			Effect.flip(
				Effect.asVoid(
					Schema.decodeUnknownEffect(schema, { onExcessProperty: "error", errors: "all" })(body),
				),
			),
		),
	)

it("lists the fields when no single correction fits, without exposing the value", () => {
	const decode = Schema.decodeUnknownEffect(
		Schema.Struct({
			start: Schema.optionalKey(Schema.String),
			state: Schema.optionalKey(Schema.String),
		}),
		{ onExcessProperty: "error" },
	)
	for (const key of ["stat", 'bad"key\n']) {
		const issue = Effect.runSync(Effect.flip(decode({ [key]: "secret" })))
		expect(requestSchemaMessage(issue)).toBe(
			`Unknown field ${JSON.stringify(key)}. Expected one of "start", "state".`,
		)
	}
})

it("names a missing field, with its path only when it is nested", () => {
	const decode = Schema.decodeUnknownEffect(
		Schema.Struct({ name: Schema.String, model: Schema.Struct({ id: Schema.String }) }),
	)
	const message = (input: unknown) =>
		requestSchemaMessage(Effect.runSync(Effect.flip(decode(input))))
	expect(message({ model: { id: "m" } })).toBe('Missing field "name".')
	expect(message({ name: "n", model: {} })).toBe('Missing field "id".\n  at model.id')
})

it("says how many items a list takes when it has too many", () => {
	const decode = Schema.decodeUnknownEffect(
		Schema.Struct({ scope: Schema.Struct({ targets: Schema.Tuple([Schema.String]) }) }),
		{ onExcessProperty: "error" },
	)
	const issue = Effect.runSync(Effect.flip(decode({ scope: { targets: ["a", "b"] } })))
	expect(requestSchemaMessage(issue)).toBe("Expected at most 1 item.\n  at scope.targets")
})

it("lists the values that select a union member when none matches", () => {
	const decode = Schema.decodeUnknownEffect(
		Schema.Struct({
			graders: Schema.Array(
				Schema.Union([
					Schema.Struct({ type: Schema.Literal("contains"), case_sensitive: Schema.Boolean }),
					Schema.Struct({ type: Schema.Literal("rubric"), prompt: Schema.String }),
				]),
			),
		}),
	)
	const message = (grader: unknown) =>
		requestSchemaMessage(Effect.runSync(Effect.flip(decode({ graders: [grader] }))))
	for (const grader of [{ kind: "contains" }, { type: "containz" }]) {
		expect(message(grader)).toBe(
			'Expected "type" to be one of "contains", "rubric".\n  at graders[0]',
		)
	}
	expect(message({ type: "rubric" })).toBe('Missing field "prompt".\n  at graders[0].prompt')
})

it("describes only the union member that has every field that was sent", () => {
	const decode = Schema.decodeUnknownEffect(ArtifactFilesInput, {
		onExcessProperty: "error",
		errors: "all",
	})
	const message = (file: unknown) =>
		requestSchemaMessage(Effect.runSync(Effect.flip(decode([file]))))
	expect(message({ path: "../up.txt", content: "x" })).toBe(
		"Expected a relative path without a leading /, empty segments, . or ..\n  at [0].path",
	)
	expect(message({ path: "a.txt", content: "x", encoding: "hex" })).toBe(
		'Expected "utf8" | "base64"\n  at [0].encoding',
	)
	const both = message({ path: "a.txt", content: "x", file_id: "file_1" })
	expect(both).toContain("[0].content")
	expect(both).toContain("[0].file_id")
})

it("describes the union member whose type was sent, whatever its other fields", () => {
	const decode = Schema.decodeUnknownEffect(UpdateAutomationBody, {
		onExcessProperty: "error",
		errors: "all",
	})
	const message = (schedule: unknown) =>
		requestSchemaMessage(Effect.runSync(Effect.flip(decode({ schedule }))))
	expect(message({ type: "once", timezone: "UTC" })).toBe(
		"Expected no excess property\n  at schedule.timezone\nMissing key\n  at schedule.at",
	)
	expect(message("0 9 * * 1-5")).toBe('Expected "type" to be one of "cron", "once".\n  at schedule')
	expect(message({ type: "cron", at: "2026-01-01T00:00:00Z" })).toBe(
		'Unknown field "at". Expected one of "type", "expression", "timezone".\n  at schedule.at',
	)
})

it("lists each step type once when a workflow action has none of them", () => {
	const decode = Schema.decodeUnknownEffect(AutomationNode)
	const each = { type: "each", items: "{{trigger.body.items}}", then: { out: null, error: null } }
	const message = requestSchemaMessage(
		Effect.runSync(Effect.flip(decode({ ...each, do: { type: "agent", prompt: "Hi" } }))),
	)
	expect(message).toMatch(/^Expected "type" to be one of "http", "tool", .*\.\n {2}at do$/)
	expect(message.match(/"memory"/g)).toHaveLength(1)
	expect(requestSchemaMessage(Effect.runSync(Effect.flip(decode({ type: "agnt" }))))).toContain(
		"Expected a workflow node whose type is one of",
	)
})

it.each(["", "/", "/mnt/session/uploads/"])(
	"limits only the relative file path after %s",
	(prefix) => {
		const valid = (path: string) =>
			Schema.is(FileMountParams)({ type: "file", file_id: "file_1", mount_path: prefix + path })
		for (const length of [492, 493, 512]) {
			expect(valid("x".repeat(length))).toBe(true)
		}
		expect(valid("x".repeat(513))).toBe(false)
		expect(valid("📁".repeat(501) + "x")).toBe(true)
		expect(valid("📁".repeat(502))).toBe(false)
	},
)

it.each([
	"reports//input.csv",
	"../input.csv",
	"",
	"/",
	String.raw`reports\input.csv`,
	`/${"x".repeat(513)}`,
])("gives one reason for a mount path that cannot be used: %s", (mount_path) => {
	expect(
		refusalOf(CreateSessionBody, {
			agent: "agent_1",
			environment_id: "env_1",
			resources: [{ type: "file", file_id: "file_1", mount_path }],
		}),
	).toMatch(
		/^Expected a file path under \/mnt\/session\/uploads, such as reports\/input\.csv, .*\n {2}at resources\[0\]\.mount_path$/,
	)
})

it("says when a repository can be given to a session", () => {
	expect(
		refusalOf(Schema.Union([FileMountParams]), {
			type: "github_repository",
			url: "https://github.com/acme/api",
		}),
	).toBe(
		'Expected "type" to be one of "file". Only files can be added to a session that exists. Repositories and other resources are given when it is created.',
	)
})

it("says how a file that is not an image reaches the session of a message", () => {
	expect(
		refusalOf(SendSessionEventsBody, {
			events: [{ type: "user.message", content: [{ type: "file", file_id: "file_1" }] }],
		}),
	).toBe(
		'Expected "type" to be one of "text", "image". To give the session any other file, upload it and add it to the session as a file resource.\n  at events[0].content[0]',
	)
})

it("gives a wait step's own advice when its fields fit neither form", () => {
	expect(
		refusalOf(AutomationNode, {
			type: "wait",
			seconds: 1,
			until: { signal: "x" },
			then: { out: null },
		}),
	).toContain("A wait step takes for (seconds)")
})

it("gives a step's own advice once for a field it does not take", () => {
	const decode = Schema.decodeUnknownEffect(AutomationNode, { onExcessProperty: "error" })
	const message = (node: unknown) => requestSchemaMessage(Effect.runSync(Effect.flip(decode(node))))
	expect(message({ type: "wait", seconds: 1, then: { out: null } })).toBe(
		"A wait step takes for (seconds) with then: { out }, or until: { signal, timeout } with then: { out, timed_out }\n  at seconds",
	)
	expect(
		message({
			type: "parallel",
			branches: { a: { type: "code", script: "return 1" }, b: { type: "inline", start: "z" } },
			then: { out: null, error: null },
		}),
	).toBe(
		"A parallel branch takes type: inline and start, or automation_id with an optional input and timeout\n  at branches.a.type",
	)
})

it.each([
	[
		{ env: { CHECKFU_X: "1" } },
		"CHECKFU_X starts with CHECKFU_, which Checkfu keeps for itself\n  at config.env.CHECKFU_X",
	],
	[
		{ env: { "1A": "1" } },
		'Expected a variable name of letters, digits and underscores, not starting with a digit\n  at config.env["1A"]',
	],
	[
		{ env: { PORT: 8080 } },
		'Expected text, in quotes when it is a number, such as "8080"\n  at config.env.PORT',
	],
	[
		{ env: ["PORT=8080"] },
		'Expected an object of names and values, such as {"PORT": "8080"}\n  at config.env',
	],
	[
		{ packages: ["ripgrep"] },
		'Expected an object with a list for each package manager, such as {"apt": ["ripgrep"]}\n  at config.packages',
	],
	[{ packages: { apt: "ripgrep" } }, "Expected a list of package names\n  at config.packages.apt"],
])("says what an environment takes instead of %j", (config, message) => {
	const issue = Effect.runSync(
		Effect.flip(
			Schema.decodeUnknownEffect(CreateEnvironmentBody, { onExcessProperty: "error" })({
				name: "build",
				config: { type: "cloud", ...config },
			}),
		),
	)
	expect(requestSchemaMessage(issue)).toBe(message)
})

it("writes a field's path the way code reaches it", () => {
	expect(fieldPath(["scopes", 0])).toBe("scopes[0]")
	expect(fieldPath(["events", 0, "content", "text"])).toBe("events[0].content.text")
	expect(fieldPath([0, "id"])).toBe("[0].id")
	expect(fieldPath(["env", "MY-KEY", "a\nb"])).toBe(String.raw`env["MY-KEY"]["a\nb"]`)
})

it("names the allowed text a sent one misspells, only when it is given what was sent", () => {
	const Body = Schema.Struct({
		types: Schema.Array(Schema.Literals(["agent.created", "agent.archived"])),
	})
	const message = (type: string, sent?: unknown) =>
		requestSchemaMessage(
			Effect.runSync(Effect.flip(Schema.decodeUnknownEffect(Body)({ types: [type] }))),
			sent,
		)
	const plain = 'Expected "agent.created" | "agent.archived"\n  at types[0]'
	expect(message("agent.craeted")).toBe(plain)
	expect(message("agent.craeted", { types: ["agent.craeted"] })).toBe(
		`Did you mean "agent.created"? ${plain}`,
	)
	expect(message("session", { types: ["session"] })).toBe(plain)
})
