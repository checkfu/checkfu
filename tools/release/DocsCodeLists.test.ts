import { readFileSync } from "node:fs"
import { ChannelEvent, CheckfuApi } from "@checkfu/sdk/Api"
import { BUILTIN_TOOL_NAMES } from "@checkfu/pi/session-protocol"
import { AUTOMATION_PLATFORM_EVENTS } from "@checkfu/sdk/AutomationTriggers"
import { AutomationComparison, WEBHOOK_EVENT_TYPES } from "@checkfu/sdk/Schemas"
import * as HttpApi from "effect/http-api/HttpApi"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { PACKAGE_REGISTRY_HOSTS } from "../../packages/authoring/src/EnvironmentSetup.ts"
import { knownValues } from "./KnownValues.ts"

// Each list below is written out by hand on a page and owned by code. A name the code gains without
// its place on the page, or a name the page keeps after the code dropped it, fails here.

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")
const alphabetical = (left: string, right: string) => left.localeCompare(right)
const captures = (source: string, pattern: RegExp): Array<string> =>
	[...source.matchAll(pattern)].flatMap(([, value]) => (value === undefined ? [] : [value]))

// The rows of the first table under a heading, without its header.
const rowsUnder = (page: string, heading: string) =>
	(
		read(page)
			.split(`\n${heading}\n`)[1]
			?.split(/\n\| :-[^\n]*\n/u)[1]
			?.split("\n\n")[0] ?? ""
	).split("\n")

it("lists every webhook event type in the Webhooks page's event table, and no other", () => {
	const section =
		read("apps/docs/concepts/webhooks.mdx").split("\n## Events\n")[1]?.split("\n## ")[0] ?? ""
	const rows = section
		.split("\n")
		.filter((line) => line.startsWith("| **"))
		.join("\n")
	expect(captures(rows, /`([a-z_]+\.[a-z_]+)`/gu).sort(alphabetical)).toEqual(
		[...WEBHOOK_EVENT_TYPES].sort(alphabetical),
	)
})

it("lists every metric the Workers write in the metrics page's table, and no other", () => {
	// alarm_job_failed and database_pressure are written by the Durable Objects' alarm runner and
	// their database sampler, kernel files whose pull requests cannot change this page, so they are
	// named here by hand and not read from there. A new metric written in a kernel file needs a
	// line here and a row on the page.
	const written = [
		...captures(read("apps/api/src/Metrics.ts"), /\brecord\(\s*"([a-z_]+)"/gu),
		"alarm_job_failed",
		"database_pressure",
	].sort(alphabetical)
	const table =
		read("apps/docs/self-hosting/metrics.mdx").split("\n| Metric ")[1]?.split("\n\n")[0] ?? ""
	expect(written).toContain("turn_finished")
	expect(captures(table, /^\| `([a-z_]+)`/gmu).sort(alphabetical)).toEqual(written)
})

it("lists the built-in tools that stay off until enabled by name as the runtime has them", () => {
	const declared =
		read("packages/pi/src/Protocol/BuiltinTools.ts")
			.split("const OPT_IN_BUILTIN_TOOLS")[1]
			?.split("])")[0] ?? ""
	const optIn = captures(declared, /"([a-z_]+)"/gu).sort(alphabetical)
	const row =
		read("apps/docs/concepts/tools.mdx")
			.split("\n")
			.find((line) => line.includes("| Disabled until enabled by name")) ?? ""
	expect(optIn).toContain("web_fetch")
	expect(captures(row, /`([a-z_]+)`/gu).sort(alphabetical)).toEqual(optIn)
})

it("gives every built-in tool a row in the Tools page's table", () => {
	const listed = new Set(
		rowsUnder("apps/docs/concepts/tools.mdx", "## Built-in tools").flatMap((row) =>
			captures(row.split("|")[1] ?? "", /`([a-z_]+)`/gu),
		),
	)
	expect(BUILTIN_TOOL_NAMES.filter((name) => !listed.has(name))).toEqual([])
})

it("gives one size to all requests that share a body limit, and to no other", () => {
	const sizes = new Map(
		rowsUnder("apps/docs/reference/limits.mdx", "## Request bodies").flatMap((row) => {
			const [, requests = "", size = ""] = row.split("|")
			return captures(requests, /`([A-Z]+ [^`]+)`/gu).map((request) => [request, size.trim()])
		}),
	)
	const shared = new Map<string, Array<string>>()
	HttpApi.reflect(CheckfuApi, {
		onGroup: () => undefined,
		onEndpoint: ({ endpoint, middleware }) => {
			const request = `${endpoint.method} ${endpoint.path.replaceAll(/:(\w+)/gu, "{$1}")}`
			for (const { key } of middleware) {
				if (/\/(?:Agent|Artifact|EventBatch|Memory|Session)BodyLimit$/u.test(key)) {
					shared.set(key, [...(shared.get(key) ?? []), request])
				}
			}
		},
	})
	expect(shared.size).toBe(5)
	for (const requests of shared.values()) {
		const size = sizes.get(requests[0] ?? "")
		expect(
			[...sizes]
				.flatMap(([request, other]) => (other === size ? [request] : []))
				.sort(alphabetical),
		).toEqual(requests.sort(alphabetical))
	}
})

it("lists the package registry hosts that allow_package_managers opens as the machine's egress has them", () => {
	const sentence =
		read("apps/docs/concepts/environments.mdx")
			.split("\n")
			.find((line) => line.includes("these registry hosts are allowed:")) ?? ""
	expect(captures(sentence, /`([a-z0-9.]+\.[a-z]+)`/gu).sort(alphabetical)).toEqual(
		[...PACKAGE_REGISTRY_HOSTS].sort(alphabetical),
	)
})

it("lists the Dashboard's sections in the sidebar's groups and order", () => {
	const sidebar =
		read("apps/app/src/effect-ui/CoreDashboard.ts")
			.split("export const coreSidebarGroups")[1]
			?.split("\n]\n")[0] ?? ""
	const sections = sidebar
		.split('label: "')
		.slice(1)
		.flatMap((group) => {
			const label = group.split('"')[0] ?? ""
			return captures(group, /title: "([^"]+)"/gu).map((title) => `${label} / ${title}`)
		})
	const listed = read("apps/docs/dashboard.mdx")
		.split("\n")
		.flatMap((line) => {
			const [, group, title] = /^\| (\w+) +\| \*\*([^*]+)\*\* /u.exec(line) ?? []
			return group === undefined || title === undefined ? [] : [`${group} / ${title}`]
		})
	expect(sections).toContain("Work / Sessions")
	expect(listed).toEqual(sections)
})

it("lists every comparison a workflow condition takes in the workflow reference, and no other", () => {
	const listed = rowsUnder(
		"apps/docs/reference/automation-workflows.mdx",
		"### Comparisons in `when`",
	).flatMap((row) => captures(row.split("|")[1] ?? "", /`([a-z_]+)`/gu))
	expect(listed.sort(alphabetical)).toEqual(
		[...AutomationComparison.fields.op.literals].sort(alphabetical),
	)
})

it("lists the platform events that start an Automation", () => {
	const listed = rowsUnder("apps/docs/concepts/automations.mdx", "### Platform events").flatMap(
		(row) => captures(row, /`([a-z_]+\.[a-z_]+)`/gu),
	)
	expect(listed.sort(alphabetical)).toEqual([...AUTOMATION_PLATFORM_EVENTS].sort(alphabetical))
})

it("gives every reason a channel event can carry a row on the Channels page", () => {
	// ChannelEvent is in a kernel file, whose pull requests cannot change this page. So this runs one
	// way, and every change has an order that passes: a new reason gets its row first, and a removed
	// one loses its row afterwards.
	const listed = new Set(
		rowsUnder("apps/docs/concepts/channels.mdx", "## Update, test, and inspect events").flatMap(
			(row) => captures(row.split("|")[1] ?? "", /`([a-z_]+)`/gu),
		),
	)
	expect(listed.size).toBeGreaterThan(0)
	expect(
		knownValues(ChannelEvent.fields.reason.schema).filter((reason) => !listed.has(reason)),
	).toEqual([])
})

const SchemaNode = Schema.Struct({
	$ref: Schema.optionalKey(Schema.String),
	anyOf: Schema.optionalKey(Schema.Array(Schema.Json)),
	items: Schema.optionalKey(Schema.Json),
	properties: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
	enum: Schema.optionalKey(Schema.Array(Schema.Json)),
})

it("names only events that exist, and only fields they have, in the rows of the events reference", () => {
	// One way on purpose: the schemas come from a kernel file, whose pull requests cannot change
	// this page. A field is added to the API first and to its row afterwards.
	const { schemas } = Schema.decodeSync(
		Schema.fromJsonString(
			Schema.Struct({
				components: Schema.Struct({ schemas: Schema.Record(Schema.String, Schema.Json) }),
			}),
		),
	)(read("openapi.json")).components
	const node = Schema.decodeUnknownSync(SchemaNode)
	const resolved = (value: Schema.Json | undefined): typeof SchemaNode.Type => {
		const found = node(value)
		return found.$ref === undefined ? found : resolved(schemas[found.$ref.split("/").at(-1) ?? ""])
	}
	const fields = new Map<string, Set<string>>()
	const collect = (value: Schema.Json | undefined): void => {
		const schema = resolved(value)
		if (schema.anyOf !== undefined) {
			for (const variant of schema.anyOf) {
				collect(variant)
			}
			return
		}
		const properties = schema.properties
		const type = properties?.["type"]
		if (properties === undefined || type === undefined) {
			return
		}
		for (const name of resolved(type).enum ?? []) {
			if (typeof name === "string") {
				const known = fields.get(name) ?? new Set<string>()
				for (const field of Object.keys(properties)) {
					known.add(field)
				}
				fields.set(name, known)
			}
		}
	}
	collect(schemas["SessionEvent"])
	collect(resolved(resolved(schemas["SendSessionEventsBody"]).properties?.["events"]).items)
	expect(fields.get("user.interrupt")?.has("actor")).toBe(true)
	expect(fields.get("session.status_idle")?.has("stop_reason")).toBe(true)

	const rows = read("apps/docs/reference/events.mdx")
		.split("\n")
		.flatMap((line) => {
			const [, first = "", second = ""] = line.split("|")
			const type = /^`((?:user|system|agent|session|span)\.[a-z_]+)`$/u.exec(first.trim())?.[1]
			return type === undefined ? [] : [{ type, named: captures(second, /`([a-z_]+)`/gu) }]
		})
	expect(rows.length).toBeGreaterThan(20)
	expect(
		rows.flatMap(({ type, named }) => {
			const known = fields.get(type)
			return known === undefined
				? [`${type} is no event`]
				: named.filter((field) => !known.has(field)).map((field) => `${type} has no ${field}`)
		}),
	).toEqual([])
})
