// @vitest-environment happy-dom
import type { JsonSession, JsonVault, JsonVaultCredential } from "@checkfu/sdk/client"
import { BrowserHost, HtmlServer } from "effect/ui/html"
import { Effect } from "effect"
import { MachineCredentialEnv } from "@checkfu/sdk/Schemas"
import { MAX_MACHINE_CREDENTIALS } from "@checkfu/sdk/Limits"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { click, mountView } from "./native-dom.ts"
import { credentialOptions, renderCredentials } from "./workspace-credentials-fixture.ts"
import { Navigate } from "../src/effect-ui/Navigation.ts"
import { SessionResources } from "../src/pages/SessionResources.ts"
import { WorkspaceCredentialOptions } from "../src/pages/WorkspaceCredentialOptions.ts"
import { envProblem } from "../src/pages/session-machine-choices.ts"
import { workspaceMachine } from "../src/pages/workspace-machine.ts"

const AT = "2026-11-28T00:00:00.000Z"

const github: JsonVaultCredential = {
	id: "vcrd_github",
	type: "vault_credential",
	metadata: {},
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
	end_user: null,
	id: "vlt_a",
	type: "vault",
	metadata: {},
	display_name: "Work",
	custody: { storing: 0, held: 1, erasing: 0 },
	created_at: AT,
	updated_at: AT,
	archived_at: null,
}

const options = (
	credentials: ReadonlyArray<JsonVaultCredential>,
	machine: Readonly<Record<string, string>>,
	checking = false,
) =>
	credentialOptions({
		workspace: { forMachine: true, machine, vaultIds: [vault.id] },
		vaults: [vault],
		credentials,
		checking,
	})

const machineState = (
	machine: Readonly<Record<string, string>>,
	credentials: ReadonlyArray<JsonVaultCredential>,
) => {
	const { workspace, checks } = options(credentials, machine)
	return workspaceMachine(workspace, checks.items)
}

const renderResources = async (machine_credentials: JsonSession["machine_credentials"]) => {
	const session = {
		resources: [],
		mcp_server_credentials: [],
		machine_credentials,
	} as unknown as JsonSession
	return (
		await Effect.runPromise(
			HtmlServer.renderToHtml(SessionResources, { session, open: false, expanded: false }).pipe(
				Effect.provide(Navigate.layer(async () => undefined)),
			),
		)
	).html
}

describe("credentials for the session's machine", () => {
	it("sends only chosen credentials that are still in the chosen vaults, with their variable", () => {
		expect(machineState({ vcrd_github: " GH_TOKEN ", vcrd_gone: "" }, [github]).bindings).toEqual([
			{ credential_id: "vcrd_github", env: "GH_TOKEN" },
		])
		expect(machineState({ vcrd_github: "" }, [github]).bindings).toEqual([
			{ credential_id: "vcrd_github" },
		])
		expect(machineState({}, [github]).bindings).toEqual([])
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
		expect(machineState({ vcrd_github: "1BAD" }, [github]).invalid).toBe(true)
		expect(machineState({ vcrd_github: "GOOD" }, [github]).invalid).toBe(false)
	})

	it("flags one variable set for two credentials, and ignores choices no longer shown", async () => {
		const second = { ...github, id: "vcrd_second" }
		expect(
			machineState({ vcrd_github: "TOKEN", vcrd_second: "TOKEN" }, [github, second]).invalid,
		).toBe(true)
		expect(machineState({ vcrd_github: "TOKEN", vcrd_second: "TOKEN" }, [github]).invalid).toBe(
			false,
		)
		expect(machineState({ vcrd_github: "GOOD", vcrd_gone: "1BAD" }, [github]).invalid).toBe(false)
		const twice = await renderCredentials(
			options([github, second], { vcrd_github: "TOKEN", vcrd_second: "TOKEN" }),
		)
		expect(twice).toContain("TOKEN is set for another credential")
	})

	it("shows a saved choice that is no longer in the chosen vaults as gone, and removes it", async () => {
		const hidden = Object.fromEntries(
			Array.from({ length: MAX_MACHINE_CREDENTIALS }, (_, index) => [`vcrd_hidden${index}`, ""]),
		)
		let next: Record<string, string> | undefined
		const page = await mountView("/sessions/new", (container) =>
			BrowserHost.mountEffect(WorkspaceCredentialOptions, options([github], hidden), container, {
				onEmit: (event) => {
					if (event._tag === "Changed") {
						next = { ...event.workspace.machine }
					}
				},
			}),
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
			await page.unmount()
		}
		const waiting = await renderCredentials(options([github], { vcrd_gone: "" }, true))
		expect(waiting).not.toContain("unavailable in the selected vaults")
	})

	it("lists each credential with its addresses and, once chosen, a variable field", async () => {
		const unchosen = await renderCredentials(options([github], {}))
		expect(unchosen).toContain("GitHub CLI")
		expect(unchosen).toContain("Work")
		expect(unchosen).toContain("https://api.github.com/")
		expect(unchosen).not.toContain("GH_TOKEN")
		const chosen = await renderCredentials(options([github], { vcrd_github: "GH_TOKEN" }))
		expect(chosen).toContain('value="GH_TOKEN"')
		expect(chosen).toContain("never the token")
	})

	it("leaves out a credential with an exact scope, which is for one MCP server", async () => {
		const server: JsonVaultCredential = {
			...github,
			id: "vcrd_server",
			display_name: "Docs server",
			auth: { ...github.auth, scope: { match: "exact", targets: ["https://docs.example/mcp"] } },
		}
		const listed = await renderCredentials(options([server], {}))
		expect(listed).not.toContain("Docs server")
		expect(listed).toContain("needs a prefix scope")
		expect(machineState({ vcrd_server: "" }, [server]).bindings).toEqual([])
	})

	it("shows the session's machine credentials, and nothing when it has none", async () => {
		const shown = await renderResources([
			{ credential_id: "vcrd_github", vault_id: "vlt_a", env: "GH_TOKEN" },
		])
		expect(shown).toContain("Machine credential")
		expect(shown).toContain("$GH_TOKEN")
		expect(await renderResources([])).not.toContain("Machine credential")
	})
})
