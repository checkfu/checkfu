// @vitest-environment happy-dom
import type { JsonSession, JsonVault, JsonVaultCredential } from "@checkfu/sdk/client"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { mount } from "./dom.tsx"
import {
	MachineCredentialFields,
	SessionMachineCredentials,
} from "../src/pages/machine-credentials.tsx"
import {
	envProblem,
	hasMachineProblem,
	machineCredentialsOf,
} from "../src/pages/session-machine-choices.ts"

const AT = "2026-11-28T00:00:00.000Z"

const github: JsonVaultCredential = {
	id: "vcrd_github",
	type: "vault_credential",
	vault_id: "vlt_a",
	display_name: "GitHub CLI",
	auth: {
		type: "static_secret",
		scope: { match: "prefix", targets: ["https://api.github.com/"] },
		send: { type: "header", name: "Authorization", value: "Bearer {token}" },
	},
	custody: "held",
	created_at: AT,
	updated_at: AT,
	archived_at: null,
}

const vault: JsonVault = {
	id: "vlt_a",
	type: "vault",
	display_name: "Work",
	custody: { storing: 0, held: 1, erasing: 0 },
	created_at: AT,
	updated_at: AT,
	archived_at: null,
}

describe("credentials for the session's machine", () => {
	it("sends only chosen credentials that are still in the chosen vaults, with their variable", () => {
		expect(machineCredentialsOf({ vcrd_github: " GH_TOKEN ", vcrd_gone: "" }, [github])).toEqual({
			machine_credentials: [{ credential_id: "vcrd_github", env: "GH_TOKEN" }],
		})
		expect(machineCredentialsOf({ vcrd_github: "" }, [github])).toEqual({
			machine_credentials: [{ credential_id: "vcrd_github" }],
		})
		expect(machineCredentialsOf({}, [github])).toEqual({})
	})

	it("flags a variable name the API refuses", () => {
		expect(envProblem("GH_TOKEN")).toBeUndefined()
		expect(envProblem("")).toBeUndefined()
		expect(envProblem("gh-token")).toBeDefined()
		expect(hasMachineProblem({ vcrd_github: "1BAD" })).toBe(true)
		expect(hasMachineProblem({ vcrd_github: "GOOD" })).toBe(false)
	})

	it("lists each credential with its addresses and, once chosen, a variable field", () => {
		const unchosen = renderToStaticMarkup(
			<MachineCredentialFields
				credentials={[github]}
				vaults={[vault]}
				machine={{}}
				onMachine={() => {}}
			/>,
		)
		expect(unchosen).toContain("GitHub CLI")
		expect(unchosen).toContain("Work")
		expect(unchosen).toContain("https://api.github.com/")
		expect(unchosen).not.toContain("GH_TOKEN")
		const chosen = renderToStaticMarkup(
			<MachineCredentialFields
				credentials={[github]}
				vaults={[vault]}
				machine={{ vcrd_github: "GH_TOKEN" }}
				onMachine={() => {}}
			/>,
		)
		expect(chosen).toContain('value="GH_TOKEN"')
		expect(chosen).toContain("never the token")
	})

	it("leaves out a credential with an exact scope, which is for one MCP server", () => {
		const server: JsonVaultCredential = {
			...github,
			id: "vcrd_server",
			display_name: "Docs server",
			auth: { ...github.auth, scope: { match: "exact", targets: ["https://docs.example/mcp"] } },
		}
		const listed = renderToStaticMarkup(
			<MachineCredentialFields
				credentials={[server]}
				vaults={[vault]}
				machine={{}}
				onMachine={() => {}}
			/>,
		)
		expect(listed).not.toContain("Docs server")
		expect(listed).toContain("needs a prefix scope")
		expect(machineCredentialsOf({ vcrd_server: "" }, [server])).toEqual({})
	})

	it("shows the session's machine credentials, and nothing when it has none", async () => {
		const session = {
			machine_credentials: [{ credential_id: "vcrd_github", vault_id: "vlt_a", env: "GH_TOKEN" }],
		} as unknown as JsonSession
		const shown = await mount(<SessionMachineCredentials session={session} />)
		expect(shown.container.textContent).toContain("Machine credential")
		expect(shown.container.textContent).toContain("$GH_TOKEN")
		shown.unmount()
		const none = await mount(
			<SessionMachineCredentials session={{ ...session, machine_credentials: [] }} />,
		)
		expect(none.container.textContent).toBe("")
		none.unmount()
	})
})
