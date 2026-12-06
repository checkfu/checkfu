import { describe, expect, it } from "@effect/vitest"
import { MachineCredentialEnv, MachineCredentialRequests } from "@checkfu/sdk/Schemas"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import {
	CREDENTIAL_HEADER,
	describeMachineCredentials,
	machineEnvironment,
	resolveMachineCredentials,
	withMachineCredentials,
} from "../src/Workspace/MachineCredentials.ts"
import type { MachineCredentialBinding } from "../src/Workspace/MachineCredentials.ts"

const github: MachineCredentialBinding = {
	credential_id: "vcrd_github",
	vault_id: "vlt_1",
	env: "GH_TOKEN",
	match: "prefix",
	targets: ["https://api.github.com/"],
}
const docs: MachineCredentialBinding = {
	credential_id: "vcrd_docs",
	vault_id: "vlt_1",
	env: null,
	match: "prefix",
	targets: ["https://docs.example.com/api"],
}

const prefix = (targets: ReadonlyArray<string>, vault_id: string | null = "vlt_1") => ({
	vault_id,
	match: "prefix" as const,
	targets,
})

describe("the machine credentials a session asks for", () => {
	it("binds an active credential from the session's vaults, with its variable", () => {
		const resolved = resolveMachineCredentials({
			requested: [
				{ credential_id: "vcrd_github", env: "GH_TOKEN" },
				{ credential_id: "vcrd_docs" },
			],
			vaultIds: ["vlt_1"],
			places: [prefix(["https://api.github.com/"]), prefix(["https://docs.example.com/api"])],
			allowedHosts: null,
		})
		expect(resolved).toEqual(
			Result.succeed([
				{ credential_id: "vcrd_github", vault_id: "vlt_1", env: "GH_TOKEN" },
				{ credential_id: "vcrd_docs", vault_id: "vlt_1", env: null },
			]),
		)
	})

	it("adds a vault's environment variable credentials after the asked ones, skipping any that clash or can't be reached", () => {
		const resolved = resolveMachineCredentials({
			requested: [
				{ credential_id: "vcrd_github", env: "GH_TOKEN" },
				{ credential_id: "vcrd_github", env: "OTHER", implied: true },
				{ credential_id: "vcrd_shadowed", env: "GH_TOKEN", implied: true },
				{ credential_id: "vcrd_npm", env: "NPM_TOKEN", implied: true },
				{ credential_id: "vcrd_blocked", env: "BLOCKED", implied: true },
			],
			vaultIds: ["vlt_1"],
			places: [
				prefix(["https://api.github.com/"]),
				prefix(["https://api.github.com/"]),
				prefix(["https://ghe.example/"]),
				prefix(["https://registry.npmjs.org/"]),
				prefix(["https://blocked.example/"]),
			],
			allowedHosts: ["api.github.com", "ghe.example", "registry.npmjs.org"],
		})
		expect(resolved).toEqual(
			Result.succeed([
				{ credential_id: "vcrd_github", vault_id: "vlt_1", env: "GH_TOKEN" },
				{ credential_id: "vcrd_npm", vault_id: "vlt_1", env: "NPM_TOKEN" },
			]),
		)
	})

	it("refuses more credentials than a machine takes, counting the vaults' variables", () => {
		const many = Array.from({ length: 17 }, (_, index) => ({
			credential_id: `vcrd_${index}`,
			env: `TOKEN_${index}`,
			implied: true,
		}))
		const resolved = resolveMachineCredentials({
			requested: many,
			vaultIds: ["vlt_1"],
			places: many.map((_, index) => prefix([`https://h${index}.example/`])),
			allowedHosts: null,
		})
		expect(Result.isFailure(resolved)).toBe(true)
	})

	it.each([
		[
			"a credential that is not active",
			[{ credential_id: "vcrd_x" }],
			[{ vault_id: null, match: "exact" as const, targets: null }],
			null,
			"not an active credential",
		],
		[
			"a credential with an exact scope",
			[{ credential_id: "vcrd_x" }],
			[{ vault_id: "vlt_1", match: "exact" as const, targets: ["https://mcp.linear.app/mcp"] }],
			null,
			"needs a prefix scope",
		],
		[
			"a credential from a vault the session doesn't name",
			[{ credential_id: "vcrd_x" }],
			[prefix(["https://api.github.com/"], "vlt_other")],
			null,
			"not in the session's vault_ids",
		],
		[
			"the same credential twice",
			[{ credential_id: "vcrd_x" }, { credential_id: "vcrd_x" }],
			[prefix(["https://a.example/"]), prefix(["https://a.example/"])],
			null,
			"more than once",
		],
		[
			"the same variable twice",
			[
				{ credential_id: "vcrd_a", env: "TOKEN" },
				{ credential_id: "vcrd_b", env: "TOKEN" },
			],
			[prefix(["https://a.example/"]), prefix(["https://b.example/"])],
			null,
			"sets the variable TOKEN more than once",
		],
		[
			"targets the environment's networking can't reach",
			[{ credential_id: "vcrd_x" }],
			[prefix(["https://api.github.com/"])],
			["registry.npmjs.org"],
			"does not let the session's machine reach any target",
		],
	])("refuses %s", (_name, requested, places, allowedHosts, message) => {
		const resolved = resolveMachineCredentials({
			requested,
			vaultIds: ["vlt_1"],
			places,
			allowedHosts,
		})
		expect(Result.isFailure(resolved)).toBe(true)
		if (Result.isFailure(resolved)) {
			expect(resolved.failure).toContain(message)
		}
	})

	it.each([
		"PATH",
		"HOME",
		"LD_PRELOAD",
		"GIT_ASKPASS",
		"SSL_CERT_FILE",
		"lowercase",
		"1TOKEN",
		"",
		"A".repeat(65),
	])("refuses %s as a variable name", (name) => {
		expect(Schema.is(MachineCredentialEnv)(name)).toBe(false)
	})

	it("accepts a machine credential variable name of 64 characters", () => {
		expect(Schema.is(MachineCredentialEnv)("A".repeat(64))).toBe(true)
	})

	it("takes at most 16 credentials", () => {
		const many = Array.from({ length: 17 }, (_, index) => ({ credential_id: `vcrd_${index}` }))
		expect(Schema.is(MachineCredentialRequests)(many)).toBe(false)
		expect(Schema.is(MachineCredentialRequests)(many.slice(0, 16))).toBe(true)
	})
})

describe("the machine's egress", () => {
	const recorded = () => {
		const direct: Array<Request> = []
		const vault: Array<{ readonly binding: MachineCredentialBinding; readonly request: Request }> =
			[]
		return {
			direct,
			vault,
			route: (bindings: ReadonlyArray<MachineCredentialBinding>) =>
				withMachineCredentials({
					bindings: () => bindings,
					viaVault: async (binding, request) => {
						vault.push({ binding, request })
						return new Response("from the vault")
					},
					fetch: async (request) => {
						direct.push(request)
						return new Response("direct")
					},
				}),
		}
	}

	it("sends a request matching one credential through that credential's vault", async () => {
		const { direct, vault, route } = recorded()
		const response = await route([github, docs])(
			new Request("https://api.github.com/user", {
				headers: { authorization: "Bearer checkfu-credential-vcrd_github" },
			}),
		)
		expect(await response.text()).toBe("from the vault")
		expect(direct).toEqual([])
		expect(vault.map(({ binding }) => binding.credential_id)).toEqual(["vcrd_github"])
		expect(vault[0]?.request.headers.get(CREDENTIAL_HEADER)).toBe("vcrd_github")
	})

	it("matches a prefix only at a path boundary", async () => {
		const { direct, vault, route } = recorded()
		await route([docs])(new Request("https://docs.example.com/apiary"))
		await route([docs])(new Request("https://docs.example.com/api/v1/pages"))
		expect(direct.map((request) => request.url)).toEqual(["https://docs.example.com/apiary"])
		expect(vault.map(({ request }) => request.url)).toEqual([
			"https://docs.example.com/api/v1/pages",
		])
	})

	it("passes a request no credential matches straight through, without a credential header", async () => {
		const { direct, vault, route } = recorded()
		await route([github])(
			new Request("https://example.com/", { headers: { [CREDENTIAL_HEADER]: "vcrd_github" } }),
		)
		expect(vault).toEqual([])
		expect(direct.map((request) => request.headers.get(CREDENTIAL_HEADER))).toEqual([null])
	})

	it("leaves a mounted repository's requests to the repository's own token", async () => {
		const { direct, vault } = recorded()
		const route = withMachineCredentials({
			bindings: () => [{ ...github, targets: ["https://github.com/"] }],
			reserved: (request) => request.url.startsWith("https://github.com/acme/api"),
			viaVault: async (binding, request) => {
				vault.push({ binding, request })
				return new Response("from the vault")
			},
			fetch: async (request) => {
				direct.push(request)
				return new Response("direct")
			},
		})
		await route(new Request("https://github.com/acme/api.git/info/refs?service=git-upload-pack"))
		await route(new Request("https://github.com/acme/other.git/info/refs"))
		expect(direct.map((request) => request.url)).toEqual([
			"https://github.com/acme/api.git/info/refs?service=git-upload-pack",
		])
		expect(vault.map(({ request }) => request.url)).toEqual([
			"https://github.com/acme/other.git/info/refs",
		])
	})

	it("refuses a request two credentials match", async () => {
		const { direct, vault, route } = recorded()
		const response = await route([github, { ...github, credential_id: "vcrd_other", env: null }])(
			new Request("https://api.github.com/repos"),
		)
		expect(response.status).toBe(403)
		expect(await response.text()).toContain("More than one credential")
		expect([...direct, ...vault]).toEqual([])
	})
})

describe("what the machine and the agent are told", () => {
	it("sets a placeholder variable, never a token", () => {
		expect(machineEnvironment([github, docs])).toEqual({
			GH_TOKEN: "checkfu-credential-vcrd_github",
		})
	})

	it("names each credential's addresses and variable", () => {
		const text = describeMachineCredentials([github, docs]) ?? ""
		expect(text).toContain(
			"https://api.github.com/ (and everything under it). $GH_TOKEN holds a placeholder",
		)
		expect(text).toContain("https://docs.example.com/api (and everything under it)")
		expect(text).not.toContain("exact")
		expect(describeMachineCredentials([])).toBeNull()
	})
})
