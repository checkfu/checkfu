import { describe, expect, it } from "@effect/vitest"
import * as Result from "effect/Result"
import fc from "fast-check"
import {
	bindMcpServers,
	decodeMcpServerCredentials,
	encodeMcpServerCredentials,
	lateMcpServerCredentials,
	mcpHostAllowed,
	resolveMcpServerCredentials,
} from "../src/Mcp/McpServers.ts"
import type { CredentialRequest } from "../src/Mcp/McpServers.ts"
import { MAX_MCP_SERVERS, MAX_OPENAPI_TOOLSETS } from "@checkfu/sdk/Schemas"

const url = (n: number) => `https://s${n}.mcp.example/mcp`

const request: fc.Arbitrary<CredentialRequest> = fc
	.record({
		servers: fc.uniqueArray(fc.integer({ min: 0, max: 5 }), { maxLength: 5 }),
		vaults: fc.array(fc.uniqueArray(fc.integer({ min: 0, max: 7 }), { maxLength: 4 }), {
			maxLength: 4,
		}),
		named: fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 8 }),
		explicit: fc.array(
			fc.record({
				server: fc.integer({ min: 0, max: 6 }),
				credential: fc.integer({ min: 0, max: 40 }),
				target: fc.option(fc.integer({ min: 0, max: 6 })),
			}),
			{ maxLength: 3 },
		),
	})
	.map(({ servers, vaults, named, explicit }) => ({
		servers: servers.map((n) => ({ type: "url" as const, name: `s${n}`, url: url(n) })),
		explicit: explicit.map((pair) => ({
			mcp_server_name: `s${pair.server}`,
			credential_id: `cred_x${pair.credential}`,
			vault_id: pair.target === null ? null : `vlt_x${pair.credential}`,
			match: "exact" as const,
			targets: pair.target === null ? null : [url(pair.target)],
		})),
		vaults: named
			.filter((index) => index < vaults.length)
			.map((index) => ({
				id: `vlt_${index}`,
				credentials: (vaults[index] ?? []).map((n) => ({
					credential_id: `cred_${index}_${n}`,
					mcp_server_url: url(n),
				})),
			})),
	}))

const matchesIn = (input: CredentialRequest, server: string) => {
	const declared = input.servers.find((candidate) => candidate.name === server)
	return new Set(
		input.vaults.flatMap((vault) =>
			vault.credentials
				.filter((credential) => credential.mcp_server_url === declared?.url)
				.map((credential) => credential.credential_id),
		),
	)
}

describe("The credential each MCP server gets", () => {
	it("is at most one per declared server, the named one first, else the only match", () => {
		fc.assert(
			fc.property(request, (input) => {
				const resolved = resolveMcpServerCredentials(input)
				if (Result.isFailure(resolved)) {
					return
				}
				const pairs = resolved.success
				expect(new Set(pairs.map((pair) => pair.mcp_server_name)).size).toBe(pairs.length)
				for (const server of input.servers) {
					const given = pairs.find((pair) => pair.mcp_server_name === server.name)
					const named = input.explicit.find((pair) => pair.mcp_server_name === server.name)
					const matches = matchesIn(input, server.name)
					if (named !== undefined) {
						expect(given?.credential_id).toBe(named.credential_id)
						expect(given?.vault_id).toBe(named.vault_id)
						expect(named.targets).toContain(server.url)
					} else if (matches.size === 0) {
						expect(given).toBeUndefined()
					} else {
						expect([...matches]).toEqual([given?.credential_id])
						expect(
							input.vaults
								.find((vault) => vault.id === given?.vault_id)
								?.credentials.map((credential) => credential.credential_id),
						).toContain(given?.credential_id)
					}
				}
				expect(
					pairs.every((pair) => input.servers.some((s) => s.name === pair.mcp_server_name)),
				).toBe(true)
			}),
			{ numRuns: 2000 },
		)
	})

	it("refuses rather than chooses: a name given twice or unknown, a credential for another server, several matches", () => {
		fc.assert(
			fc.property(request, (input) => {
				const names = input.explicit.map((pair) => pair.mcp_server_name)
				const duplicate = new Set(names).size !== names.length
				const unknown = names.some((name) => !input.servers.some((s) => s.name === name))
				const mistargeted = input.explicit.some((pair) => {
					const serverUrl = input.servers.find((s) => s.name === pair.mcp_server_name)?.url
					return serverUrl === undefined || !(pair.targets ?? []).includes(serverUrl)
				})
				const ambiguous = input.servers.filter(
					(server) => !names.includes(server.name) && matchesIn(input, server.name).size > 1,
				)
				const resolved = resolveMcpServerCredentials(input)
				expect(Result.isFailure(resolved)).toBe(
					duplicate || unknown || mistargeted || ambiguous.length > 0,
				)
				if (Result.isFailure(resolved) && !duplicate && !unknown && !mistargeted) {
					expect(resolved.failure.kind).toBe("ambiguous_credentials")
					expect(
						ambiguous.some((server) => resolved.failure.message.includes(`"${server.name}"`)),
					).toBe(true)
				}
			}),
			{ numRuns: 2000 },
		)
	})

	it("does not depend on how often or in what order the vaults are named", () => {
		fc.assert(
			fc.property(request, fc.infiniteStream(fc.nat()), (input, order) => {
				const shuffled = [...input.vaults, ...input.vaults]
					.map((vault) => ({ vault, at: order.next().value }))
					.toSorted((a, b) => a.at - b.at)
					.map(({ vault }) => vault)
				const once = [...new Map(input.vaults.map((vault) => [vault.id, vault])).values()]
				const outcome = (vaults: CredentialRequest["vaults"]) => {
					const resolved = resolveMcpServerCredentials({ ...input, vaults })
					return Result.isFailure(resolved) ? "refused" : resolved.success
				}
				expect(outcome(shuffled)).toEqual(outcome(once))
				expect(outcome(input.vaults)).toEqual(outcome(once))
			}),
			{ numRuns: 1000 },
		)
	})

	it("survives the text a session carries it in, and binds only the servers it names", () => {
		fc.assert(
			fc.property(request, (input) => {
				const resolved = resolveMcpServerCredentials(input)
				if (Result.isFailure(resolved)) {
					return
				}
				const text = encodeMcpServerCredentials(resolved.success)
				expect(text).toBeDefined()
				expect(decodeMcpServerCredentials(text)).toEqual(resolved.success)
				const bound = bindMcpServers(input.servers, decodeMcpServerCredentials(text), () => false)
				expect(bound.map((binding) => [binding.name, binding.url])).toEqual(
					input.servers.map((server) => [server.name, server.url]),
				)
				expect(bound.filter((binding) => binding.credential_id !== null)).toHaveLength(
					resolved.success.length,
				)
			}),
			{ numRuns: 500 },
		)
		expect(decodeMcpServerCredentials("not json")).toEqual([])
		expect(decodeMcpServerCredentials(undefined)).toEqual([])
		const bindings = (length: number) =>
			Array.from({ length }, (_, i) => ({ mcp_server_name: `s${i}`, credential_id: "c" }))
		const cap = MAX_MCP_SERVERS + MAX_OPENAPI_TOOLSETS
		expect(encodeMcpServerCredentials(bindings(cap))).toBeDefined()
		expect(encodeMcpServerCredentials(bindings(cap + 1))).toBeUndefined()
	})

	it("lets a host through only when the environment's rules do", () => {
		const limited = (allow_mcp_servers: boolean, allowed_hosts: ReadonlyArray<string>) => ({
			type: "limited" as const,
			allow_mcp_servers,
			allow_package_managers: false,
			allowed_hosts,
		})
		expect(mcpHostAllowed(null, "docs.example.test")).toBe(true)
		expect(mcpHostAllowed(undefined, "docs.example.test")).toBe(true)
		expect(mcpHostAllowed({ type: "unrestricted" }, "docs.example.test")).toBe(true)
		expect(mcpHostAllowed(limited(true, []), "docs.example.test")).toBe(true)
		expect(mcpHostAllowed(limited(false, []), "docs.example.test")).toBe(false)
		for (const [configured, requested, allowed] of [
			["docs.example.test", "docs.example.test", true],
			["Docs.Example.Test", "docs.example.test", true],
			["docs.example.test", "DOCS.EXAMPLE.TEST", true],
			["Docs.Example.Test", "other.example.test", false],
			["docs.example.test", "docs.example.test:8443", false],
			["Docs.Example.Test:8443", "docs.example.test:8443", true],
			["docs.example.test:8443", "docs.example.test:9443", false],
		] as const) {
			expect(mcpHostAllowed(limited(false, [configured]), requested)).toBe(allowed)
		}
	})
})

describe("a credential named for an MCP server by its targets", () => {
	const server = { type: "url" as const, name: "docs", url: "https://docs.example.com/mcp/v1" }
	const named = (targets: ReadonlyArray<string>, match: "exact" | "prefix" = "prefix") =>
		resolveMcpServerCredentials({
			servers: [server],
			explicit: [
				{ mcp_server_name: "docs", credential_id: "vcrd_1", vault_id: "vlt_1", match, targets },
			],
			vaults: [],
		})

	it("binds when a target is a path prefix of the server URL", () => {
		expect(named(["https://docs.example.com/mcp"])).toEqual(
			Result.succeed([{ mcp_server_name: "docs", credential_id: "vcrd_1", vault_id: "vlt_1" }]),
		)
	})

	it("refuses a target that only shares the start of a path segment", () => {
		expect(Result.isFailure(named(["https://docs.example.com/mc"]))).toBe(true)
		expect(Result.isFailure(named(["https://other.example.com/mcp"]))).toBe(true)
	})

	it("binds an MCP server token only to its exact URL, query included", () => {
		const tenant = { ...server, url: "https://docs.example.com/mcp?tenant=a" }
		const exact = (url: string, target: string) =>
			resolveMcpServerCredentials({
				servers: [{ ...tenant, url }],
				explicit: [
					{
						mcp_server_name: "docs",
						credential_id: "vcrd_1",
						vault_id: "vlt_1",
						match: "exact",
						targets: [target],
					},
				],
				vaults: [],
			})
		expect(Result.isSuccess(exact(tenant.url, tenant.url))).toBe(true)
		expect(Result.isFailure(exact("https://docs.example.com/mcp?tenant=b", tenant.url))).toBe(true)
		expect(
			Result.isFailure(exact("https://docs.example.com/mcp/admin", "https://docs.example.com/mcp")),
		).toBe(true)
	})
})

describe("the credential an openapi_toolset gets from the session's vaults", () => {
	const api = { type: "url" as const, name: "tickets", url: "https://api.example.com/v2" }
	const scoped = (credential_id: string, target: string, match: "exact" | "prefix" = "prefix") => ({
		credential_id,
		match,
		targets: [target],
	})
	const resolve = (
		vaults: CredentialRequest["vaults"],
		explicit: CredentialRequest["explicit"] = [],
	) => resolveMcpServerCredentials({ servers: [], apis: [api], explicit, vaults })
	const bound = (credential_id: string, vault_id: string) =>
		Result.succeed([{ mcp_server_name: "tickets", credential_id, vault_id }])

	it("is the only held credential whose prefix scope covers the base URL", () => {
		expect(
			resolve([
				{ id: "vlt_other", credentials: [], scoped: [scoped("vcrd_0", "https://other.example/")] },
				{
					id: "vlt_user",
					credentials: [],
					scoped: [
						scoped("vcrd_1", "https://api.example.com/"),
						scoped("vcrd_2", "https://api.example.com/v1"),
						scoped("vcrd_3", "https://api.example.com/v2", "exact"),
					],
				},
			]),
		).toEqual(bound("vcrd_1", "vlt_user"))
	})

	it("is refused when two held credentials cover the base URL, in one vault or two", () => {
		const first = scoped("vcrd_1", "https://api.example.com/")
		const second = scoped("vcrd_2", "https://api.example.com/v2")
		for (const vaults of [
			[{ id: "vlt_1", credentials: [], scoped: [first, second] }],
			[
				{ id: "vlt_1", credentials: [], scoped: [first] },
				{ id: "vlt_2", credentials: [], scoped: [second] },
			],
		]) {
			const refusal = resolve(vaults)
			expect(Result.isFailure(refusal) && refusal.failure).toMatchObject({
				kind: "ambiguous_credentials",
				message: expect.stringContaining('openapi_toolset "tickets"'),
			})
		}
	})

	it("is none when no held credential covers the base URL", () => {
		expect(resolve([])).toEqual(Result.succeed([]))
		expect(resolve([{ id: "vlt_1", credentials: [] }])).toEqual(Result.succeed([]))
		expect(
			resolve([
				{
					id: "vlt_1",
					credentials: [{ credential_id: "vcrd_mcp", mcp_server_url: api.url }],
					scoped: [scoped("vcrd_1", "https://api.example.com/v20")],
				},
			]),
		).toEqual(Result.succeed([]))
	})

	it("is the named one, whatever the vaults hold", () => {
		expect(
			resolve(
				[
					{
						id: "vlt_1",
						credentials: [],
						scoped: [
							scoped("vcrd_1", "https://api.example.com/"),
							scoped("vcrd_2", "https://api.example.com/"),
						],
					},
				],
				[
					{
						mcp_server_name: "tickets",
						credential_id: "vcrd_9",
						vault_id: "vlt_9",
						match: "prefix",
						targets: ["https://api.example.com/"],
					},
				],
			),
		).toEqual(bound("vcrd_9", "vlt_9"))
	})
})

describe("The credentials a session's unbound servers pick up later", () => {
	const docs = { type: "url" as const, name: "docs", url: url(1) }
	const files = { type: "url" as const, name: "files", url: url(2) }
	const tickets = { type: "url" as const, name: "tickets", url: "https://api.example.com/v2" }
	const prefix = (credential_id: string) => ({
		credential_id,
		match: "prefix" as const,
		targets: ["https://api.example.com/"],
	})

	it("are the only match of each server and API, and nothing for the rest", () => {
		expect(
			lateMcpServerCredentials({
				servers: [docs, files],
				apis: [tickets],
				vaults: [
					{
						id: "vlt_1",
						credentials: [{ credential_id: "vcrd_docs", mcp_server_url: docs.url }],
						scoped: [prefix("vcrd_api")],
					},
				],
			}),
		).toEqual([
			{ mcp_server_name: "docs", credential_id: "vcrd_docs", vault_id: "vlt_1" },
			{ mcp_server_name: "tickets", credential_id: "vcrd_api", vault_id: "vlt_1" },
		])
	})

	it("leave a server several credentials match unbound without holding back the others", () => {
		expect(
			lateMcpServerCredentials({
				servers: [docs, files],
				apis: [tickets],
				vaults: [
					{
						id: "vlt_1",
						credentials: [
							{ credential_id: "vcrd_docs", mcp_server_url: docs.url },
							{ credential_id: "vcrd_files", mcp_server_url: files.url },
						],
						scoped: [prefix("vcrd_api")],
					},
					{
						id: "vlt_2",
						credentials: [{ credential_id: "vcrd_other", mcp_server_url: docs.url }],
						scoped: [prefix("vcrd_second")],
					},
				],
			}),
		).toEqual([{ mcp_server_name: "files", credential_id: "vcrd_files", vault_id: "vlt_1" }])
	})
})
