// @vitest-environment happy-dom
import type { JsonSession, JsonVault, JsonVaultCredential } from "@checkfu/sdk/client"
import { renderToStaticMarkup } from "react-dom/server"
import { MachineCredentialEnv } from "@checkfu/sdk/Schemas"
import { MAX_MACHINE_CREDENTIALS } from "@checkfu/sdk/Limits"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { click, mount } from "./dom.tsx"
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
		expect(envProblem("GIT_TOKEN")).toContain("set by the machine")
		expect(envProblem("PATH")).toContain("set by the machine")
		expect(envProblem("LD_PRELOAD")).toContain("set by the machine")
		expect(envProblem("A".repeat(65))).toContain("64")
		expect(Schema.is(MachineCredentialEnv)("GIT_TOKEN")).toBe(false)
		expect(hasMachineProblem({ vcrd_github: "1BAD" }, [github])).toBe(true)
		expect(hasMachineProblem({ vcrd_github: "GOOD" }, [github])).toBe(false)
	})

	it("flags one variable set for two credentials, and ignores choices no longer shown", () => {
		const second = { ...github, id: "vcrd_second" }
		expect(
			hasMachineProblem({ vcrd_github: "TOKEN", vcrd_second: "TOKEN" }, [github, second]),
		).toBe(true)
		expect(hasMachineProblem({ vcrd_github: "TOKEN", vcrd_second: "TOKEN" }, [github])).toBe(false)
		expect(hasMachineProblem({ vcrd_github: "GOOD", vcrd_gone: "1BAD" }, [github])).toBe(false)
		const twice = renderToStaticMarkup(
			<MachineCredentialFields
				credentials={[github, second]}
				vaults={[vault]}
				machine={{ vcrd_github: "TOKEN", vcrd_second: "TOKEN" }}
				onMachine={() => {}}
			/>,
		)
		expect(twice).toContain("TOKEN is set for another credential")
	})

	it("shows a saved choice that is no longer in the chosen vaults as gone, and removes it", async () => {
		const hidden = Object.fromEntries(
			Array.from({ length: MAX_MACHINE_CREDENTIALS }, (_, index) => [`vcrd_hidden${index}`, ""]),
		)
		let next: Record<string, string> | undefined
		const page = await mount(
			<MachineCredentialFields
				credentials={[github]}
				vaults={[vault]}
				machine={hidden}
				onMachine={(machine) => {
					next = { ...machine }
				}}
			/>,
		)
		try {
			const box = page.container.querySelector<HTMLInputElement>('input[type="checkbox"]')
			expect(box?.disabled).toBe(false)
			expect(page.container.textContent).toContain("is unavailable in the selected vaults")
			const remove = [...page.container.querySelectorAll("button")].find(
				(button) => button.textContent === "Remove credential",
			)
			if (remove === undefined) {
				throw new Error("No remove control.")
			}
			await click(remove)
			expect(Object.keys(next ?? {})).toHaveLength(MAX_MACHINE_CREDENTIALS - 1)
		} finally {
			page.unmount()
		}
		const waiting = renderToStaticMarkup(
			<MachineCredentialFields
				credentials={[github]}
				vaults={[vault]}
				machine={{ vcrd_gone: "" }}
				onMachine={() => {}}
				checking
			/>,
		)
		expect(waiting).not.toContain("unavailable in the selected vaults")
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
