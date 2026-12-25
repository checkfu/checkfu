import { readFileSync } from "node:fs"
import { glob } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"

const root = fileURLToPath(new URL("../..", import.meta.url))
const contract = Schema.decodeSync(
	Schema.fromJsonString(
		Schema.Struct({
			paths: Schema.Record(
				Schema.String,
				Schema.Record(Schema.String, Schema.Struct({ operationId: Schema.String })),
			),
		}),
	),
)(readFileSync(`${root}/openapi.json`, "utf8"))

const routes = Object.entries(contract.paths).flatMap(([path, methods]) =>
	Object.keys(methods).map((method) => ({
		method: method.toUpperCase(),
		segments: path.split("/"),
	})),
)

// Every fixed word of a path. A page writes an ID's place as {id} or as an example value, never as
// one of these words.
const words = new Set(
	Object.keys(contract.paths).flatMap((path) =>
		path.split("/").filter((segment) => segment !== "" && !segment.startsWith("{")),
	),
)

// Served by a Worker without being part of the API contract.
const outsideContract = new Set(["GET /openapi.json", "POST /mcp", "POST /v1/oauth/register"])

const fits = (named: string, real: string) =>
	real.startsWith("{") ? named.startsWith("{") || !words.has(named) : named === real

it("names only routes the API has", async () => {
	const unknown: Array<string> = []
	let checked = 0
	for await (const file of glob(
		[
			"apps/docs/**/*.mdx",
			"apps/docs/docs.json",
			"README.md",
			"apps/cli/README.md",
			"packages/sdk/README.md",
			"apps/api/public/SKILL.md",
			"apps/api/public/llms.txt",
		],
		{
			cwd: root,
			exclude: (name) => name.includes("node_modules"),
		},
	)) {
		const text = readFileSync(`${root}/${file}`, "utf8")
		for (const [, method = "", written = ""] of text.matchAll(
			/\b(GET|POST|PUT|PATCH|DELETE) (\/(?:v1\/|mcp\b|health\b|openapi\.json)[A-Za-z0-9_{}/.-]*)/gu,
		)) {
			const path = written.replace(/[./]+$/u, "")
			const named = path.split("/")
			checked += 1
			const known =
				outsideContract.has(`${method} ${path}`) ||
				routes.some(
					(route) =>
						route.method === method &&
						route.segments.length === named.length &&
						route.segments.every((segment, index) => fits(named[index] ?? "", segment)),
				)
			if (!known) {
				unknown.push(`${file}: ${method} ${path}`)
			}
		}
	}
	expect(checked).toBeGreaterThan(150)
	expect(unknown).toEqual([])
})
