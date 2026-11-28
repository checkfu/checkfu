import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, expect } from "vitest"
import { collectContract, diffContract } from "./Contract.ts"

const withInputs = async (run: (root: string, sdk: string) => Promise<void>) => {
	const root = await mkdtemp(join(tmpdir(), "checkfu-contract-test-"))
	const sdk = join(root, "packed")
	try {
		await Promise.all(
			[
				"apps/api/public/schemas/apply",
				"apps/mcp/src",
				"apps/cli/src/generated",
				"packed/dist",
			].map((path) => mkdir(join(root, path), { recursive: true })),
		)
		await Promise.all([
			writeFile(join(root, "openapi.json"), '{"openapi":"3.1.0"}'),
			writeFile(join(root, "apps/mcp/src/Server.ts"), "protocols: [McpProtocol.v2026_07_28]"),
			writeFile(join(root, "apps/cli/src/generated/Commands.ts"), "export const name = 'list'"),
			writeFile(join(sdk, "package.json"), '{"exports":{".":"./dist/index.js"}}'),
			writeFile(join(sdk, "dist/index.d.ts"), "export declare const list: () => string[]"),
		])
		await run(root, sdk)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}

it("ignores schema annotations and property ordering but detects an input change", () =>
	withInputs(async (root, sdk) => {
		const path = join(root, "apps/api/public/schemas/apply/agent.json")
		const body = { type: "object", properties: { name: { type: "string" } } }
		await writeFile(path, JSON.stringify(body))
		const before = await collectContract(root, sdk)

		await writeFile(
			path,
			JSON.stringify({
				description: "Write an agent declaration.",
				properties: { name: { description: "Give it a name.", type: "string" } },
				type: "object",
			}),
		)
		expect(diffContract(before, await collectContract(root, sdk))).toEqual([])

		await writeFile(path, JSON.stringify({ ...body, required: ["name"] }))
		expect(diffContract(before, await collectContract(root, sdk))).toEqual(["~ Apply agent.json"])
	}))

it("detects a new closed event type and changes to literal data named description", () =>
	withInputs(async (root, sdk) => {
		const writeEvent = (types: ReadonlyArray<string>, data: string) =>
			writeFile(
				join(root, "openapi.json"),
				JSON.stringify({
					components: {
						schemas: {
							Event: {
								type: "object",
								properties: {
									type: { enum: types },
									description: { const: { description: data } },
								},
							},
						},
					},
				}),
			)
		await writeEvent(["session.status_idle"], "A")
		const before = await collectContract(root, sdk)
		for (const [types, data] of [
			[["session.status_idle", "session.status_running"], "A"],
			[["session.status_idle"], "B"],
		] as const) {
			await writeEvent(types, data)
			expect(diffContract(before, await collectContract(root, sdk))).toEqual([
				"~ HTTP component schemas/Event",
			])
		}
	}))

it("reports the exact paths for an HTTP route rename and a changed SDK declaration", () =>
	withInputs(async (root, sdk) => {
		const writeRoute = (path: string) =>
			writeFile(
				join(root, "openapi.json"),
				JSON.stringify({ paths: { [path]: { get: { responses: { "200": {} } } } } }),
			)
		await writeRoute("/v1/agents")
		const before = await collectContract(root, sdk)
		await writeRoute("/v1/workers")
		await writeFile(join(sdk, "dist/index.d.ts"), "export declare const list: () => number[]")
		expect(diffContract(before, await collectContract(root, sdk))).toEqual([
			"- HTTP GET /v1/agents",
			"+ HTTP GET /v1/workers",
			"~ SDK declaration index.d.ts",
		])
	}))

it("ignores reordered declaration unions and documentation while preserving tuple order", () =>
	withInputs(async (root, sdk) => {
		const path = join(sdk, "dist/index.d.ts")
		await writeFile(path, 'export type Event = { type: "a" } | { type: "b" };')
		const before = await collectContract(root, sdk)
		await writeFile(path, '/** An event. */ export type Event = { type: "b" } | { type: "a" };')
		expect(diffContract(before, await collectContract(root, sdk))).toEqual([])

		await writeFile(path, 'export type Event = { type: "a"; fields: [string, number] };')
		const withTuple = await collectContract(root, sdk)
		await writeFile(path, 'export type Event = { type: "a"; fields: [number, string] };')
		expect(diffContract(withTuple, await collectContract(root, sdk))).toEqual([
			"~ SDK declaration index.d.ts",
		])
	}))
