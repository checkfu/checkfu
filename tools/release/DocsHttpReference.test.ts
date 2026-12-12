import { readFileSync } from "node:fs"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { IdleStopReason } from "@checkfu/sdk/Schemas"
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

const keysIn = (source: string) =>
	[...source.matchAll(/^\|\s*`([A-Z]+)`\s*\|\s*`(\/v1\/[^`]+)`\s*\|\s*(Required|Optional)\s*\|/gmu)]
		.map(([, method, path, required]) => `${method} ${path} ${required}`)
		.sort(alphabetical)
const codesIn = (source: string) =>
	[...source.matchAll(/^\|\s*`([a-z_]+)`\s*\|\s*`[0-9]{3}`/gmu)]
		.flatMap(([, code]) => (code === undefined ? [] : [code]))
		.sort(alphabetical)

it("documents every method accepting an idempotency key with its requiredness", () => {
	const expected = Object.entries(paths)
		.flatMap(([path, operations]) =>
			Object.entries(operations).flatMap(([method, { parameters }]) =>
				(parameters ?? []).flatMap(({ name, in: location, required }) =>
					location === "header" && name.toLowerCase() === "idempotency-key"
						? [`${method.toUpperCase()} ${path} ${required === true ? "Required" : "Optional"}`]
						: [],
				),
			),
		)
		.sort(alphabetical)
	expect(keysIn(http)).toEqual(expected)
	expect(keysIn(http.replace("`/v1/channels`", "`/v1/oops`"))).not.toEqual(expected)
	expect(keysIn(http.replace("| Optional |", "| Required |"))).not.toEqual(expected)
	expect(keysIn(http + "\n| `PUT` | `/v1/extra` | Optional |\n")).not.toEqual(expected)
})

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

it("describes the raw channel ingress route separately from channel management", () => {
	const path = "/v1/channels/{channel_id}/ingress"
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
	})
	const schemaAt = (operation: Schema.JsonObject, status: number) => {
		const jsonObject = Schema.decodeUnknownSync(Schema.JsonObject)
		const response = jsonObject(jsonObject(operation["responses"])[String(status)])
		return jsonObject(jsonObject(jsonObject(response["content"])["application/json"])["schema"])
	}
	expect(schemaAt(delivery, 200)).toMatchObject({
		required: ["status", "channel_id", "session_id", "session_key", "message_event_id"],
		properties: {
			status: { enum: ["accepted", "duplicate", "ignored"] },
		},
	})
	for (const status of [400, 404]) {
		expect(schemaAt(delivery, status)).toMatchObject({
			required: ["type", "error", "request_id"],
			properties: { error: { type: "object" } },
		})
	}
	const management = post("/v1/channels")
	expect(management["security"]).not.toEqual([])
	expect(schemaAt(management, 201)).toEqual({ $ref: "#/components/schemas/Channel" })
	expect(schemaAt(management, 400)).toMatchObject({ properties: { error: { type: "object" } } })
	expect(http).toContain(path)
	expect(error).toContain("Invalid channel signature.")
	expect(read("apps/docs/reference/limits.mdx")).toMatch(
		/channels\/\{channel_id\}\/ingress.*163,840 \(160 KiB\)/u,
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
