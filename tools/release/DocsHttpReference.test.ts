import { readFileSync } from "node:fs"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { IdleStopReason, RetryStatus } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")
const parameter = Schema.Struct({
	name: Schema.String,
	in: Schema.String,
	required: Schema.optionalKey(Schema.Boolean),
	schema: Schema.optionalKey(
		Schema.Struct({
			description: Schema.optionalKey(Schema.String),
			pattern: Schema.optionalKey(Schema.String),
		}),
	),
})
const operation = Schema.Struct({ parameters: Schema.optionalKey(Schema.Array(parameter)) })
const { paths } = Schema.decodeSync(
	Schema.fromJsonString(
		Schema.Struct({
			paths: Schema.Record(Schema.String, Schema.Record(Schema.String, operation)),
		}),
	),
)(read("openapi.json"))

const http = read("apps/docs/reference/http-api.mdx")
const error = read("apps/docs/reference/errors.mdx")
const alphabetical = (left: string, right: string) => left.localeCompare(right)

const codesIn = (source: string) =>
	[...source.matchAll(/^\|\s*`([a-z_]+)`\s*\|\s*`[0-9]{3}`/gmu)]
		.flatMap(([, code]) => (code === undefined ? [] : [code]))
		.sort(alphabetical)

it("documents every registered public error code", () => {
	const expected = Object.values(ERROR_CODES).sort(alphabetical)
	expect(codesIn(error)).toEqual(expected)
	expect(codesIn(error.replace("machine_credential_invalid", "undefined_code"))).not.toEqual(
		expected,
	)
})

it("documents every idle stop reason once in the Stop reasons table", () => {
	const documentedReasons = (source: string) => {
		const section = source.split("\n## Stop reasons\n")[1]?.split("\n## ")[0] ?? ""
		return [...section.matchAll(/^\|\s*`([a-z_]+)`\s*\|/gmu)]
			.flatMap(([, reason]) => (reason === undefined ? [] : [reason]))
			.sort(alphabetical)
	}
	const expected = [...IdleStopReason.fields.type.literals].sort(alphabetical)
	const events = read("apps/docs/reference/events.mdx")
	expect(documentedReasons(events)).toEqual(expected)
	expect(documentedReasons(events.replace(/^\|\s*`budget_unavailable`[^\n]*\n/mu, ""))).not.toEqual(
		expected,
	)
})

it("gives each retry_status one meaning, with retrying as non-fatal and not only an MCP failure", () => {
	const section =
		read("apps/docs/reference/events.mdx").split("\n## `session.error`\n")[1]?.split("\n\n")[0] ??
		""
	const rows = new Map(
		[...section.matchAll(/^\|\s*`([a-z_]+)`\s*\|\s*(.+?)\s*\|$/gmu)].flatMap(
			([, status, meaning]) =>
				status === undefined || meaning === undefined ? [] : [[status, meaning] as const],
		),
	)
	expect([...rows.keys()].sort(alphabetical)).toEqual(
		[...RetryStatus.fields.type.literals].sort(alphabetical),
	)
	expect(rows.get("retrying")).toMatch(/^Non-fatal: the turn continues\./u)
	expect(rows.get("retrying")).toContain("`unreadable_event`")
})

it("describes the raw provider route separately from endpoint management", () => {
	const path = "/v1/incoming/{binding_id}"
	const document = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject))(read("openapi.json"))
	const paths = Schema.decodeUnknownSync(Schema.JsonObject)(document["paths"])
	const post = (name: string) => {
		const methods = Schema.decodeUnknownSync(Schema.JsonObject)(paths[name])
		return Schema.decodeUnknownSync(Schema.JsonObject)(methods["post"])
	}
	const delivery = post(path)
	expect(delivery).toMatchObject({
		security: [],
		"x-forge-skip": true,
		requestBody: {
			required: false,
			content: {
				"application/json": { schema: {} },
				"application/octet-stream": { schema: { format: "binary" } },
			},
		},
	})
	const schemaAt = (operation: Schema.JsonObject, status: number) => {
		const jsonObject = Schema.decodeUnknownSync(Schema.JsonObject)
		const response = jsonObject(jsonObject(operation["responses"])[String(status)])
		return jsonObject(jsonObject(jsonObject(response["content"])["application/json"])["schema"])
	}
	const responseVariants = schemaAt(delivery, 200)["anyOf"]
	expect(responseVariants).toHaveLength(6)
	expect(JSON.stringify(responseVariants)).not.toContain("session_id")
	expect(responseVariants).toMatchObject([
		{ required: ["run_id"], properties: { run_id: {} } },
		{ required: ["challenge"] },
		{ properties: { status: { enum: ["ignored", "awaiting_confirmation", "accepted"] } } },
		{ required: ["type"], properties: { type: { const: 1 } } },
		{
			required: ["type", "data"],
			properties: {
				type: { const: 4 },
				data: {
					required: ["content", "flags", "allowed_mentions"],
					properties: {
						flags: { const: 64 },
						allowed_mentions: { properties: { parse: { maxItems: 0 } } },
					},
				},
			},
		},
		{ required: ["type"], properties: { type: { const: 5 } } },
	])
	const description = Schema.decodeUnknownSync(Schema.String)(delivery["description"])
	for (const header of [
		"webhook-id",
		"webhook-timestamp",
		"webhook-signature",
		"x-hub-signature-256",
		"linear-signature",
		"x-notion-signature",
		"x-signature-ed25519",
		"x-signature-timestamp",
	]) {
		expect(description).toContain(`\`${header}\``)
	}
	for (const status of [401, 404]) {
		expect(schemaAt(delivery, status)).toMatchObject({
			required: ["error"],
			properties: { error: { type: "string" } },
		})
	}
	const management = post("/v1/inbound_bindings")
	expect(management["security"]).not.toEqual([])
	expect(schemaAt(management, 400)).toMatchObject({ properties: { error: { type: "object" } } })
	const channel = post("/v1/inbound_channels")
	expect(channel["security"]).not.toEqual([])
	expect(schemaAt(channel, 201)).toMatchObject({ required: expect.arrayContaining(["id", "path"]) })
	expect(http).toContain(path)
	expect(error).toContain('{ "error": "Invalid or expired signature." }')
	expect(read("apps/docs/reference/limits.mdx")).toMatch(
		/incoming\/\{binding_id\}.*65,536 \(64 KiB\)/u,
	)
})

it("explains the default and continuation for Session resource lists", () => {
	const path = "/v1/sessions/{session_id}/resources"
	const query = paths[path]?.get?.parameters?.filter(({ in: location }) => location === "query")
	expect(query?.map(({ name }) => name).sort(alphabetical)).toEqual(["limit", "page"])
	const limit = query?.find(({ name }) => name === "limit")?.schema
	expect(limit?.description).toContain("Omit to return all remaining resources.")
	const guidance = http.split("\n").find((line) => line.startsWith(`\`GET ${path}\``))
	const bound = guidance?.match(/a `limit` from (\d+) to (\d+)\./u)
	if (bound === undefined || bound === null || limit?.pattern === undefined) {
		throw new Error("Documented Session resource bounds or API validation pattern missing.")
	}
	const minimum = Number(bound[1])
	const maximum = Number(bound[2])
	const accepted = new RegExp(limit.pattern, "u")
	expect(limit.description).toContain(`(${minimum}–${maximum})`)
	expect(accepted.test(String(minimum - 1))).toBe(false)
	expect(accepted.test(String(minimum))).toBe(true)
	expect(accepted.test(String(maximum))).toBe(true)
	expect(accepted.test(String(maximum + 1))).toBe(false)
	expect(guidance).toContain("Omit `limit` to return all remaining resources.")
	expect(guidance).toContain("pass it unchanged as `page`")
})

it("lists every PUT and PATCH route under Request conventions, and no other", () => {
	const routes = Object.entries(paths)
		.flatMap(([path, item]) =>
			Object.keys(item)
				.filter((method) => method === "put" || method === "patch")
				.map((method) => `${method.toUpperCase()} ${path}`),
		)
		.sort(alphabetical)
	const listed = [...http.matchAll(/^[ \t]+- `((?:PUT|PATCH) [^`]+)`$/gmu)]
		.flatMap(([, route]) => (route === undefined ? [] : [route]))
		.sort(alphabetical)
	expect(routes).toContain("PUT /v1/automations/{automation_id}/draft")
	expect(listed).toEqual(routes)
})
