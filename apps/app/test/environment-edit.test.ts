// @vitest-environment happy-dom
import type { UpdateEnvironmentBody } from "@checkfu/sdk/Api"
import type { JsonEnvironment } from "@checkfu/sdk/client"
import { BrowserHost } from "effect/ui/html"
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import {
	button,
	click,
	flush,
	mountView,
	refreshFromVisibility,
	stubApi,
	submit,
	type,
} from "./native-dom.ts"
import { EnvironmentPage } from "../src/pages/Environment.ts"
import { NewEnvironment } from "../src/pages/NewEnvironment.ts"

const at = "2026-01-05T12:00:00.000Z"
const environment: JsonEnvironment = {
	id: "env_reports",
	type: "environment",
	metadata: {},
	runner_key: null,
	version: 1,
	name: "Reports",
	description: "Used for reporting.",
	config: {
		type: "cloud",
		networking: {
			type: "limited",
			allowed_hosts: ["reports.example.test"],
			allow_mcp_servers: false,
			allow_package_managers: true,
		},
	},
	created_at: at,
	updated_at: at,
	archived_at: null,
}
const endpoint = `/v1/environments/${environment.id}`

const field = (container: HTMLElement, label: string) => {
	const control = [...container.querySelectorAll("label")].find(
		(element) => element.textContent?.trim() === label,
	)?.control
	if (control === null || control === undefined) {
		throw new Error(`Missing environment field ${label}.`)
	}
	return control
}

const text = (container: HTMLElement, label: string) => {
	const associated = field(container, label)
	const control = [
		...container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea"),
	].find((item) => item === associated)
	if (control === undefined) {
		throw new Error(`Expected a text field for ${label}.`)
	}
	return control
}

const selectField = async (container: HTMLElement, label: string, value: string) => {
	const associated = field(container, label)
	const selector = Array.from(container.querySelectorAll("select")).find(
		(item) => item === associated,
	)
	if (selector === undefined) {
		throw new Error(`Expected a selector for ${label}.`)
	}
	await flush(async () => {
		selector.value = value
		selector.dispatchEvent(new Event("change", { bubbles: true }))
	})
}

const host = (container: HTMLElement, index = 1) => {
	const input = container.querySelector<HTMLTextAreaElement>(
		`textarea[aria-label="Allowed host ${index}"]`,
	)
	if (input === null) {
		throw new Error(`Expected allowed host field ${index}.`)
	}
	return input
}

const showEnvironment = async (limitedNetworking = false) => {
	const page = await mountView("/environments/" + environment.id, (container) =>
		BrowserHost.mountEffect(EnvironmentPage, { id: environment.id, limitedNetworking }, container),
	)
	await page.findByRole("heading", { name: environment.name })
	return page
}

const newEnvironment = (limitedNetworking = false) =>
	mountView("/environments/new", (container) =>
		BrowserHost.mountEffect(NewEnvironment, { limitedNetworking }, container),
	)

const editor = async (
	initial = environment,
	{ staleReadAfterConflict = false, limitedNetworking = false } = {},
) => {
	let current = initial
	let staleAfterConflict = false
	let delayedRead = false
	const sent = stubApi((request) => {
		if (request.method === "POST" && request.path === endpoint) {
			const body = request.body as UpdateEnvironmentBody
			if (body.version !== current.version) {
				delayedRead = staleAfterConflict
				return {
					status: 409,
					body: { error: { type: "conflict_error", message: "The environment changed." } },
				}
			}
			const { config, metadata: _metadata, ...changes } = body
			current = {
				...current,
				...changes,
				config:
					config?.networking === undefined
						? current.config
						: { type: current.config.type, networking: config.networking },
				version: current.version + 1,
			}
			return { body: current }
		}
		if (request.path === endpoint) {
			const snapshot = delayedRead ? initial : current
			delayedRead = false
			return { body: snapshot }
		}
		return { body: { data: [], next_page: null } }
	})
	const page = await showEnvironment(limitedNetworking)
	await click(button(page.container, "Edit"))
	return {
		...page,
		advance: (fields: Partial<JsonEnvironment>) => {
			current = { ...current, ...fields, version: current.version + 1 }
			staleAfterConflict = staleReadAfterConflict
		},
		writes: () => sent.filter(({ method, path }) => method === "POST" && path === endpoint),
	}
}

afterEach(() => {
	vi.unstubAllGlobals()
	document.body.innerHTML = ""
})

it("keeps the loaded environment on a temporary failure and clears it on a confirmed 404", async () => {
	let status = 200
	const reads = stubApi(({ path }) =>
		path !== endpoint || status === 200
			? { body: environment }
			: {
					status,
					body: { error: { message: status === 404 ? "Environment not found." : "Try later." } },
				},
	)
	const page = await showEnvironment()
	try {
		const count = () => reads.filter(({ path }) => path === endpoint).length
		const first = count()
		status = 503
		await refreshFromVisibility()
		await vi.waitFor(() => expect(count()).toBeGreaterThan(first))
		expect(page.getByRole("heading", { name: environment.name })).toBeTruthy()
		status = 404
		await refreshFromVisibility()
		await page.findByText("Environment not found.")
		expect(page.getByRole("heading", { name: "Environment not found" })).toBeTruthy()
		expect(page.getByRole("link", { name: "Environments" }).getAttribute("href")).toBe(
			"/environments",
		)
		expect(page.queryByRole("button", { name: "Try again" })).toBeNull()
		expect(page.queryByRole("heading", { name: environment.name })).toBeNull()
		expect(page.queryByRole("button", { name: "Edit" })).toBeNull()
	} finally {
		await page.unmount()
	}
})

it("uses the host's limited policy for a new managed environment", async () => {
	const sent = stubApi(() => ({ body: environment }))
	const page = await newEnvironment(true)
	try {
		await type(text(page.container, "Name"), "Reports")
		await submit(page.container.querySelector("form"))
		expect(sent.find(({ method }) => method === "POST")?.body).toMatchObject({
			config: {
				type: "cloud",
				networking: {
					type: "limited",
					allowed_hosts: [],
					allow_mcp_servers: false,
					allow_package_managers: false,
				},
			},
		})
	} finally {
		await page.unmount()
	}
})

it("keeps runner networking independent of the managed machine policy", async () => {
	const sent = stubApi(() => ({ body: environment }))
	const page = await newEnvironment(true)
	try {
		await type(text(page.container, "Name"), "Local")
		await selectField(page.container, "Run machines on", "self_hosted")
		expect(page.container.querySelector("#network-access")).toBeNull()
		await submit(page.container.querySelector("form"))
		expect(sent.find(({ method }) => method === "POST")?.body).toMatchObject({
			config: { type: "self_hosted", networking: { type: "unrestricted" } },
		})
	} finally {
		await page.unmount()
	}
})

it("renames a previously unrestricted machine without changing its policy", async () => {
	const page = await editor(
		{
			...environment,
			config: { type: "cloud", networking: { type: "unrestricted" } },
		},
		{ limitedNetworking: true },
	)
	try {
		await type(text(page.container, "Name"), "Updated")
		await submit(page.container.querySelector("form"))
		expect(page.writes()[0]?.body).toEqual({ version: 1, name: "Updated" })
	} finally {
		await page.unmount()
	}
})

it("keeps the host's limited policy when editing allowed hosts", async () => {
	const page = await editor(environment, { limitedNetworking: true })
	try {
		expect(page.queryByRole("option", { name: /Unrestricted/ })).toBeNull()
		await type(host(page.container), "new.example.test")
		await submit(page.container.querySelector("form"))
		expect(page.writes()[0]?.body).toMatchObject({
			config: { networking: { type: "limited", allowed_hosts: ["new.example.test"] } },
		})
	} finally {
		await page.unmount()
	}
})

it("requires choosing Limited before saving setup for a previously unrestricted machine", async () => {
	const page = await editor(
		{
			...environment,
			config: { type: "cloud", networking: { type: "unrestricted" } },
		},
		{ limitedNetworking: true },
	)
	try {
		await type(text(page.container, "Setup script"), "echo done")
		await submit(page.container.querySelector("form"))
		expect(page.writes()).toHaveLength(0)
		expect(button(page.container, "Save changes").disabled).toBe(true)
		await selectField(page.container, "Network access", "limited")
		await submit(page.container.querySelector("form"))
		expect(page.writes()[0]?.body).toMatchObject({
			config: { networking: { type: "limited" }, setup: { script: "echo done" } },
		})
	} finally {
		await page.unmount()
	}
})

it.each(["unrestricted", "limited"] as const)(
	"creates an environment with the selected %s policy",
	async (mode) => {
		const sent = stubApi(() => ({ body: environment }))
		const page = await newEnvironment()
		try {
			const associated = field(page.container, "Network access")
			const selector = [...page.container.querySelectorAll("select")].find(
				(item) => item === associated,
			)
			if (selector === undefined) {
				throw new Error("Expected the network access selector.")
			}
			expect(selector.value).toBe("unrestricted")
			await type(text(page.container, "Name"), "New environment")
			if (mode === "limited") {
				await selectField(page.container, "Network access", "limited")
				await click(button(page.container, "Add host"))
				await type(host(page.container), "reports.example.test")
				await click(button(page.container, "Add host"))
				await type(host(page.container, 2), "data.example.test")
				await click(field(page.container, "Allow MCP servers"))
			}
			await submit(page.container.querySelector("form"))
			const created = sent.find(
				({ method, path }) => method === "POST" && path === "/v1/environments",
			)
			expect(created?.headers.get("idempotency-key")).toBeTruthy()
			expect(created?.body).toEqual({
				name: "New environment",
				description: null,
				config: {
					type: "cloud",
					networking:
						mode === "limited"
							? {
									type: "limited",
									allowed_hosts: ["reports.example.test", "data.example.test"],
									allow_mcp_servers: true,
									allow_package_managers: false,
								}
							: { type: "unrestricted" },
				},
			})
		} finally {
			await page.unmount()
		}
	},
)

it("renames a limited environment without sending a policy change", async () => {
	const page = await editor()
	try {
		expect(host(page.container).value).toBe("reports.example.test")
		await type(text(page.container, "Name"), "Reports renamed")
		await submit(page.container.querySelector("form"))
		expect(page.writes().map(({ body }) => body)).toEqual([{ name: "Reports renamed", version: 1 }])
		await waitFor(() => expect(page.container.querySelector("form")).toBeNull())
		expect(page.container.textContent).toContain("Reports renamed")
		expect(page.container.textContent).toContain("reports.example.test")
		expect(page.container.textContent).toContain("v2")
	} finally {
		await page.unmount()
	}
})

it("keeps edits across a conflict and waits for review before saving to a newer version", async () => {
	const page = await editor(environment, { staleReadAfterConflict: true })
	try {
		await type(text(page.container, "Name"), "Draft name")
		await click(field(page.container, "Allow MCP servers"))
		page.advance({
			description: "New description.",
			config: {
				type: "cloud",
				networking: {
					type: "limited",
					allowed_hosts: ["new.example.test"],
					allow_mcp_servers: false,
					allow_package_managers: false,
				},
			},
		})
		await submit(page.container.querySelector("form"))
		expect(button(page.container, "Save changes").disabled).toBe(true)
		expect(page.writes().map(({ body }) => body)).toEqual([
			{
				name: "Draft name",
				version: 1,
				config: {
					type: "cloud",
					networking: {
						type: "limited",
						allowed_hosts: ["reports.example.test"],
						allow_mcp_servers: true,
						allow_package_managers: true,
					},
				},
			},
		])
		await click(button(page.container, "Check latest version"))
		expect(button(page.container, "Save changes").disabled).toBe(true)
		expect(page.writes()).toHaveLength(1)
		await click(button(page.container, "Check latest version"))
		await waitFor(() => expect(page.container.textContent).toContain("new.example.test"))
		expect(button(page.container, "Save changes").disabled).toBe(true)
		expect(text(page.container, "Name").value).toBe("Draft name")
		await click(button(page.container, "Use v2 as the base"))
		expect(text(page.container, "Description").value).toBe("New description.")
		expect(host(page.container).value).toBe("new.example.test")
		await submit(page.container.querySelector("form"))
		expect(page.writes()[1]?.body).toEqual({
			name: "Draft name",
			version: 2,
			config: {
				type: "cloud",
				networking: {
					type: "limited",
					allowed_hosts: ["new.example.test"],
					allow_mcp_servers: true,
					allow_package_managers: false,
				},
			},
		})
		await waitFor(() => expect(page.container.querySelector("form")).toBeNull())
		expect(page.container.textContent).toContain("v3")
	} finally {
		await page.unmount()
	}
})

it("keeps the saved variables, files, setup steps, crates and machine when only an allowance changes", async () => {
	const kept = {
		packages: { cargo: ["tokei"], go: ["golang.org/x/tools/gopls@v0.16.2"] },
		env: { NODE_ENV: "test" },
		files: [{ path: "/etc/app.toml", content: "a = 1\n" }],
		setup: { steps: [{ command: "make", cwd: "/workspace/app" }] },
		machine: { instance_type: "standard-2" as const },
	}
	const networking = {
		type: "limited" as const,
		allowed_hosts: ["reports.example.test"],
		allow_mcp_servers: false,
		allow_package_managers: true,
	}
	const page = await editor({
		...environment,
		config: { type: "cloud", networking, ...kept },
	})
	try {
		await click(field(page.container, "Allow MCP servers"))
		await submit(page.container.querySelector("form"))
		expect(page.writes()[0]?.body).toEqual({
			version: 1,
			config: { type: "cloud", networking: { ...networking, allow_mcp_servers: true }, ...kept },
		})
	} finally {
		await page.unmount()
	}
})

it("preserves the exact saved hosts when only an allowance changes", async () => {
	const allowedHosts = [" reports.example.test ", "one.example.test,two.example.test"]
	const page = await editor({
		...environment,
		name: " Reports ",
		description: "",
		config: {
			type: "cloud",
			networking: {
				type: "limited",
				allowed_hosts: allowedHosts,
				allow_mcp_servers: false,
				allow_package_managers: true,
			},
		},
	})
	try {
		await click(field(page.container, "Allow MCP servers"))
		await submit(page.container.querySelector("form"))
		expect(page.writes()[0]?.body).toEqual({
			version: 1,
			config: {
				type: "cloud",
				networking: {
					type: "limited",
					allowed_hosts: allowedHosts,
					allow_mcp_servers: true,
					allow_package_managers: true,
				},
			},
		})
	} finally {
		await page.unmount()
	}
})

it("adds a host without changing other saved host entries", async () => {
	const saved = [" reports.example.test ", "other.example.test\nmore.example.test"]
	const page = await editor({
		...environment,
		config: {
			type: "cloud",
			networking: {
				type: "limited",
				allowed_hosts: saved,
				allow_mcp_servers: false,
				allow_package_managers: true,
			},
		},
	})
	try {
		await click(button(page.container, "Add host"))
		await type(host(page.container, 3), "added.example.test")
		await submit(page.container.querySelector("form"))
		expect(page.writes()[0]?.body).toMatchObject({
			version: 1,
			config: { networking: { allowed_hosts: [...saved, "added.example.test"] } },
		})
	} finally {
		await page.unmount()
	}
})

it("keeps edited limited fields visible after reviewing a concurrent mode change", async () => {
	const page = await editor()
	try {
		await type(host(page.container), "draft.example.test")
		page.advance({ config: { type: "cloud", networking: { type: "unrestricted" } } })
		await submit(page.container.querySelector("form"))
		expect(button(page.container, "Save changes").disabled).toBe(true)
		await click(button(page.container, "Check latest version"))
		await waitFor(() => expect(page.container.textContent).toContain("Use v2 as the base"))
		await click(button(page.container, "Use v2 as the base"))
		expect(host(page.container).value).toBe("draft.example.test")
		await submit(page.container.querySelector("form"))
		expect(page.writes()[1]?.body).toEqual({
			version: 2,
			config: {
				type: "cloud",
				networking: {
					type: "limited",
					allowed_hosts: ["draft.example.test"],
					allow_mcp_servers: false,
					allow_package_managers: true,
				},
			},
		})
	} finally {
		await page.unmount()
	}
})

it.each(["saved", "draft"] as const)(
	"requires a choice to keep the %s allowlist after concurrent changes",
	async (choice) => {
		const page = await editor()
		try {
			await type(text(page.container, "Name"), "New name")
			await click(button(page.container, "Add host"))
			await type(host(page.container, 2), "added.example.test")
			page.advance({
				config: {
					type: "cloud",
					networking: {
						type: "limited",
						allowed_hosts: [],
						allow_mcp_servers: false,
						allow_package_managers: true,
					},
				},
			})
			await submit(page.container.querySelector("form"))
			await click(button(page.container, "Check latest version"))
			await waitFor(() => expect(page.container.textContent).toContain("Choose the list to keep"))
			expect(button(page.container, "Save changes").disabled).toBe(true)
			await click(button(page.container, `Keep ${choice} allowlist`))
			await submit(page.container.querySelector("form"))
			expect(page.writes()[1]?.body).toEqual({
				version: 2,
				name: "New name",
				...(choice === "saved"
					? {}
					: {
							config: {
								type: "cloud",
								networking: {
									type: "limited",
									allowed_hosts: ["reports.example.test", "added.example.test"],
									allow_mcp_servers: false,
									allow_package_managers: true,
								},
							},
						}),
			})
		} finally {
			await page.unmount()
		}
	},
)

it("preserves disjoint changes when both reviewers select limited networking", async () => {
	const page = await editor({
		...environment,
		config: { type: "cloud", networking: { type: "unrestricted" } },
	})
	try {
		await selectField(page.container, "Network access", "limited")
		await click(field(page.container, "Allow MCP servers"))
		page.advance({
			config: {
				type: "cloud",
				networking: {
					type: "limited",
					allowed_hosts: ["saved.example.test"],
					allow_mcp_servers: false,
					allow_package_managers: true,
				},
			},
		})
		await submit(page.container.querySelector("form"))
		await click(button(page.container, "Check latest version"))
		await waitFor(() => expect(page.container.textContent).toContain("Use v2 as the base"))
		await click(button(page.container, "Use v2 as the base"))
		await submit(page.container.querySelector("form"))
		expect(page.writes()[1]?.body).toEqual({
			version: 2,
			config: {
				type: "cloud",
				networking: {
					type: "limited",
					allowed_hosts: ["saved.example.test"],
					allow_mcp_servers: true,
					allow_package_managers: true,
				},
			},
		})
	} finally {
		await page.unmount()
	}
})

it("displays archived environments without editing or archive controls", async () => {
	stubApi(() => ({ body: { ...environment, archived_at: at } }))
	const page = await showEnvironment()
	try {
		expect(page.container.textContent).toContain("Archived")
		expect(page.container.textContent).toContain("reports.example.test")
		expect(page.container.querySelector("form")).toBeNull()
		expect(
			[...page.container.querySelectorAll("button")].map((control) => control.textContent),
		).not.toContain("Edit")
		expect(
			[...page.container.querySelectorAll("button")].map((control) => control.textContent),
		).not.toContain("Archive")
	} finally {
		await page.unmount()
	}
})

it("refreshes the environment after a stale archive and settles an explicit retry", async () => {
	const archive = `${endpoint}/archive`
	const updated = { ...environment, version: 2, name: "Updated reports" }
	let ownerHasUpdated = false
	let archived = false
	const sent = stubApi(({ path, method }) => {
		if (method === "POST" && path.startsWith(archive)) {
			if (path !== `${archive}?version=2`) {
				return {
					status: 409,
					body: { error: { type: "conflict_error", message: "The environment changed." } },
				}
			}
			archived = true
			return { body: { ...updated, archived_at: at } }
		}
		return {
			body: archived ? { ...updated, archived_at: at } : ownerHasUpdated ? updated : environment,
		}
	})
	const page = await showEnvironment()
	try {
		const archives = () => sent.filter(({ method }) => method === "POST").map(({ path }) => path)
		await click(button(page.container, "Archive"))
		expect(archives()).toEqual([])
		ownerHasUpdated = true
		await refreshFromVisibility()
		await waitFor(() => expect(page.container.textContent).toContain(updated.name))
		expect(page.container.textContent).toContain("Archive Reports (v1)?")
		await click(button(page.container, "Archive environment"))
		await waitFor(() => expect(page.container.textContent).toContain("The environment changed."))
		expect(page.container.textContent).toContain(updated.name)
		expect(archives()).toEqual([`${archive}?version=1`])
		await click(button(page.container, "Archive"))
		await click(button(page.container, "Archive environment"))
		await waitFor(() => expect(page.container.textContent).toContain("Archived"))
		expect(archives()).toEqual([`${archive}?version=1`, `${archive}?version=2`])
		expect(
			[...page.container.querySelectorAll("button")].map((button) => button.textContent),
		).not.toContain("Archive")
	} finally {
		await page.unmount()
	}
})

const setupField = (container: HTMLElement, label: string) => {
	const control = container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)
	if (control === null) {
		throw new Error(`Expected the ${label} field.`)
	}
	return control
}

it.each(["saved", "draft"] as const)(
	"reviews overlapping setup and allowlist changes before keeping the %s script",
	async (scriptChoice) => {
		const config = {
			...environment.config,
			packages: { apt: ["curl"], npm: ["typescript"] },
			setup: { script: "echo baseline" },
		}
		const page = await editor({ ...environment, config })
		try {
			await type(setupField(page.container, "Setup script"), "")
			await type(setupField(page.container, "apt packages"), "  curl\n")
			await type(setupField(page.container, "npm packages"), "local-package")
			await type(host(page.container), "local.example.test")
			if (config.networking.type !== "limited") {
				throw new Error("Expected a limited environment")
			}
			page.advance({
				config: {
					...config,
					networking: { ...config.networking, allowed_hosts: ["saved.example.test"] },
					packages: { apt: ["jq", "curl"], npm: ["saved-package"] },
					setup: { script: "echo remote" },
				},
			})
			await submit(page.container.querySelector("form"))
			await click(button(page.container, "Check latest version"))
			await waitFor(() => expect(page.container.textContent).toContain("echo remote"))
			expect(page.container.textContent).toContain("saved-package")
			expect(page.container.textContent).toContain("local-package")
			expect(button(page.container, "Use v2 as the base").disabled).toBe(true)
			await click(button(page.container, "Keep draft allowlist"))
			await click(button(page.container, `Keep ${scriptChoice} setup script`))
			expect(button(page.container, "Use v2 as the base").disabled).toBe(true)
			await click(button(page.container, "Keep draft npm packages"))
			expect(button(page.container, "Use v2 as the base").disabled).toBe(false)
			await click(button(page.container, "Use v2 as the base"))
			await submit(page.container.querySelector("form"))
			expect(page.writes()[1]?.body).toEqual({
				version: 2,
				config: {
					type: "cloud",
					networking: { ...config.networking, allowed_hosts: ["local.example.test"] },
					packages: { apt: ["jq", "curl"], npm: ["local-package"] },
					...(scriptChoice === "saved" ? { setup: { script: "echo remote" } } : {}),
				},
			})
		} finally {
			await page.unmount()
		}
	},
)

it.each(["saved", "draft"] as const)(
	"keeps the %s choice when setup steps replace a script during editing",
	async (choice) => {
		const page = await editor({
			...environment,
			config: {
				...environment.config,
				...(choice === "saved" ? { setup: { script: "echo initial" } } : {}),
			},
		})
		try {
			await type(setupField(page.container, "Setup script"), "echo local")
			await type(setupField(page.container, "npm packages"), "local-package")
			const steps = [
				{ command: "make build", cwd: "/workspace/app", env: { TOKEN: "hidden-value" } },
			]
			page.advance({ config: { ...environment.config, setup: { steps } } })
			await submit(page.container.querySelector("form"))
			await click(button(page.container, "Check latest version"))
			await waitFor(() => expect(page.container.textContent).toContain("make build"))
			expect(page.container.textContent).not.toContain("hidden-value")
			expect(button(page.container, "Use v2 as the base").disabled).toBe(true)
			await click(
				button(
					page.container,
					choice === "draft" ? "Keep draft setup script" : "Keep saved setup steps",
				),
			)
			await click(button(page.container, "Use v2 as the base"))
			if (choice === "draft") {
				expect(setupField(page.container, "Setup script").value).toBe("echo local")
			}
			await submit(page.container.querySelector("form"))
			expect(page.writes()[1]?.body).toMatchObject({
				version: 2,
				config: {
					packages: { npm: ["local-package"] },
					setup: choice === "draft" ? { script: "echo local" } : { steps },
				},
			})
		} finally {
			await page.unmount()
		}
	},
)

it("discards setup review decisions when a newer owner revision arrives", async () => {
	const config = { ...environment.config, setup: { script: "echo baseline" } }
	const page = await editor({ ...environment, config })
	try {
		await type(setupField(page.container, "Setup script"), "echo local")
		page.advance({ config: { ...config, setup: { script: "echo second" } } })
		await submit(page.container.querySelector("form"))
		await click(button(page.container, "Check latest version"))
		await waitFor(() => expect(page.container.textContent).toContain("echo second"))
		await click(button(page.container, "Keep draft setup script"))
		expect(button(page.container, "Use v2 as the base").disabled).toBe(false)
		page.advance({ config: { ...config, setup: { script: "echo third" } } })
		await refreshFromVisibility()
		await waitFor(() => expect(page.container.textContent).toContain("echo third"))
		expect(button(page.container, "Use v3 as the base").disabled).toBe(true)
		expect(button(page.container, "Save changes").disabled).toBe(true)
		await click(button(page.container, "Keep saved setup script"))
		await click(button(page.container, "Use v3 as the base"))
		expect(setupField(page.container, "Setup script").value).toBe("echo third")
		expect(button(page.container, "Save changes").disabled).toBe(true)
		expect(page.writes()).toHaveLength(1)
	} finally {
		await page.unmount()
	}
})

it("creates an environment with packages and a setup script, one package per line", async () => {
	const sent = stubApi(() => ({ body: environment }))
	const page = await newEnvironment()
	try {
		await type(text(page.container, "Name"), "Tools")
		await type(setupField(page.container, "npm packages"), "@scope/cli@1.2.3\n\n  typescript  ")
		await type(setupField(page.container, "pip packages"), "httpie==3.2.4")
		await type(setupField(page.container, "Setup script"), "cli --version")
		await submit(page.container.querySelector("form"))
		const created = sent.find(
			({ method, path }) => method === "POST" && path === "/v1/environments",
		)
		expect(created?.body).toEqual({
			name: "Tools",
			description: null,
			config: {
				type: "cloud",
				networking: { type: "unrestricted" },
				packages: { npm: ["@scope/cli@1.2.3", "typescript"], pip: ["httpie==3.2.4"] },
				setup: { script: "cli --version" },
			},
		})
	} finally {
		await page.unmount()
	}
})

it("sends the setup with the unchanged network when only a package is added", async () => {
	const page = await editor()
	try {
		await type(setupField(page.container, "apt packages"), "ripgrep")
		await submit(page.container.querySelector("form"))
		expect(page.writes().map(({ body }) => body)).toEqual([
			{
				version: 1,
				config: {
					type: "cloud",
					networking: environment.config.networking,
					packages: { apt: ["ripgrep"] },
				},
			},
		])
	} finally {
		await page.unmount()
	}
})

it("keeps the saved browser and machine when the network or setup changes", async () => {
	const machine = { instance_type: "standard-3", idle_timeout_seconds: 900 } as const
	const page = await editor({
		...environment,
		config: { ...environment.config, browser: { type: "cloud" }, machine },
	})
	try {
		await type(setupField(page.container, "apt packages"), "ripgrep")
		await submit(page.container.querySelector("form"))
		expect(page.writes().map(({ body }) => body)).toEqual([
			{
				version: 1,
				config: {
					type: "cloud",
					networking: environment.config.networking,
					packages: { apt: ["ripgrep"] },
					browser: { type: "cloud" },
					machine,
				},
			},
		])
	} finally {
		await page.unmount()
	}
})

it("shows an environment's variables, files and setup steps, and keeps them when Machine setup is saved", async () => {
	const kept = {
		env: { FOO: "bar" },
		files: [{ path: "/etc/k.conf", content: "k" }],
		setup: { steps: [{ command: "echo a", cwd: "/tmp" }, { command: "echo b" }] },
	}
	const page = await editor({ ...environment, config: { ...environment.config, ...kept } })
	try {
		await click(button(page.container, "Cancel"))
		const facts = page.container.textContent ?? ""
		expect(facts).toContain("FOO")
		expect(facts).toContain("/etc/k.conf")
		expect(facts).toContain("echo a")
		expect(facts).toContain("in /tmp")
		expect(facts).not.toContain("Setup scriptNone")
		await click(button(page.container, "Edit"))
		expect(page.container.querySelector('textarea[aria-label="Setup script"]')).toBeNull()
		expect(page.container.textContent).toContain("runs 2 setup steps")
		await type(setupField(page.container, "apt packages"), "ripgrep")
		await submit(page.container.querySelector("form"))
		expect(page.writes().map(({ body }) => body)).toEqual([
			{
				version: 1,
				config: {
					type: "cloud",
					networking: environment.config.networking,
					packages: { apt: ["ripgrep"] },
					...kept,
				},
			},
		])
	} finally {
		await page.unmount()
	}
})

it("preserves the setup draft until its revised network can reach every required registry", async () => {
	const page = await editor()
	try {
		await type(setupField(page.container, "pip packages"), "httpie")
		await click(field(page.container, "Allow package managers"))
		expect(page.container.textContent).toContain(
			"Add pypi.org, files.pythonhosted.org to allowed hosts",
		)
		await click(button(page.container, "Add host"))
		await type(host(page.container, 2), "pypi.org")
		expect(page.container.textContent).toContain("Add files.pythonhosted.org to allowed hosts")
		expect(button(page.container, "Save changes").disabled).toBe(true)
		await submit(page.container.querySelector("form"))
		expect(page.writes()).toEqual([])

		await click(button(page.container, "Add host"))
		await type(host(page.container, 3), "files.pythonhosted.org")
		expect(page.container.textContent).not.toContain("cannot install")
		await click(button(page.container, "Save changes"))
		expect(page.writes().map(({ body }) => body)).toEqual([
			{
				version: 1,
				config: {
					type: "cloud",
					networking: {
						type: "limited",
						allow_mcp_servers: false,
						allow_package_managers: false,
						allowed_hosts: ["reports.example.test", "pypi.org", "files.pythonhosted.org"],
					},
					packages: { pip: ["httpie"] },
				},
			},
		])
	} finally {
		await page.unmount()
	}
})

it("shows what this deployment cannot give the environment's sessions", async () => {
	const message =
		"This deployment gives sessions no browser, so the browser this definition asks for is not available."
	stubApi(() => ({
		body: { ...environment, warnings: [{ type: "browser_disabled", message }] },
	}))
	const page = await showEnvironment()
	try {
		expect(await page.findByText(message)).toBeTruthy()
	} finally {
		await page.unmount()
	}
})

it("shows whether a self-hosted environment's runner is connected, and follows it", async () => {
	const selfHosted: JsonEnvironment = {
		...environment,
		config: { type: "self_hosted", networking: { type: "unrestricted" } },
	}
	let current: JsonEnvironment = { ...selfHosted, runner: null }
	stubApi(({ path }) => ({ body: path === endpoint ? current : { data: [], next_page: null } }))
	const page = await showEnvironment()
	const runner = () =>
		[...page.container.querySelectorAll("dt")].find(({ textContent }) => textContent === "Runner")
			?.nextElementSibling?.textContent
	try {
		expect(runner()).toBe("Not connected")
		current = { ...selfHosted, runner: { mounts: [], seen_at: new Date().toISOString() } }
		await refreshFromVisibility()
		await waitFor(() => expect(runner()).toMatch(/^Connectedlast call /u))
		current = selfHosted
		await refreshFromVisibility()
		await waitFor(() => expect(runner()).toBe("Could not check"))
	} finally {
		await page.unmount()
	}
})

it("shows no runner on an environment whose machines are managed", async () => {
	stubApi(({ path }) => ({ body: path === endpoint ? environment : { data: [], next_page: null } }))
	const page = await showEnvironment()
	try {
		expect(
			[...page.container.querySelectorAll("dt")].map((term) => term.textContent),
		).not.toContain("Runner")
	} finally {
		await page.unmount()
	}
})

it.each([
	[
		"Runner",
		{
			config: { type: "self_hosted", networking: { type: "unrestricted" } },
			runner: { mounts: [], seen_at: at },
		},
		/^Connectedlast call /u,
	],
	[
		"Setup build",
		{
			config: {
				type: "cloud",
				networking: { type: "unrestricted" },
				setup: { script: "bun install" },
			},
			build: { state: "ready", started_at: at, finished_at: at },
		},
		/^Ready.*Rebuild$/u,
	],
] satisfies ReadonlyArray<readonly [string, Partial<JsonEnvironment>, RegExp]>)(
	"keeps the last known %s after a save until the environment is read again",
	async (label, reported, shown) => {
		let saved: JsonEnvironment | undefined
		stubApi(({ method, path, body }) => {
			if (path !== endpoint) {
				return { body: { data: [], next_page: null } }
			}
			if (method === "GET") {
				return saved === undefined
					? { body: { ...environment, ...reported } }
					: new Promise(() => {})
			}
			saved = { ...environment, config: reported.config, name: "Renamed", version: 2 }
			expect(body).toEqual({ version: 1, name: "Renamed" })
			return { body: saved }
		})
		const page = await showEnvironment()
		try {
			await click(button(page.container, "Edit"))
			await type(text(page.container, "Name"), "Renamed")
			await submit(page.container.querySelector("form"))
			await page.findByRole("heading", { name: "Renamed" })
			expect(
				[...page.container.querySelectorAll("dt")].find(({ textContent }) => textContent === label)
					?.nextElementSibling?.textContent,
			).toMatch(shown)
		} finally {
			await page.unmount()
		}
	},
)

it.each(["", "echo different"])(
	"drops the previous build when the script changes to %j and the refresh fails",
	async (script) => {
		let saved = false
		stubApi(({ method, path }) => {
			if (path !== endpoint) {
				return { body: { data: [], next_page: null } }
			}
			if (method === "GET") {
				return saved
					? { status: 503, body: { error: { type: "api_error", message: "Unavailable" } } }
					: {
							body: {
								...environment,
								config: { ...environment.config, setup: { script: "echo initial" } },
								build: { state: "ready", started_at: at, finished_at: at },
							},
						}
			}
			saved = true
			return {
				body: {
					...environment,
					version: 2,
					name: "Saved",
					config: { ...environment.config, ...(script === "" ? {} : { setup: { script } }) },
				},
			}
		})
		const page = await showEnvironment()
		try {
			await page.findByText("Ready")
			await click(button(page.container, "Edit"))
			await type(text(page.container, "Name"), "Saved")
			await type(setupField(page.container, "Setup script"), script)
			await submit(page.container.querySelector("form"))
			await page.findByRole("heading", { name: "Saved" })
			expect(page.container.textContent).not.toContain("Ready")
			expect(page.container.textContent).not.toContain("Rebuild")
		} finally {
			await page.unmount()
		}
	},
)

it("follows a running build to its end without a press", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] })
	let ended = false
	let failing = false
	stubApi(({ path }) => ({
		status: path === endpoint && failing ? 503 : 200,
		body:
			path === endpoint
				? {
						...environment,
						config: { ...environment.config, type: "cloud", setup: { script: "bun install" } },
						build: ended
							? { state: "ready", started_at: at, finished_at: at }
							: { state: "pending", started_at: at, finished_at: null },
					}
				: { data: [], next_page: null },
	}))
	const page = await showEnvironment()
	try {
		await page.findByText("Building")
		await click(button(page.container, "Edit"))
		await type(text(page.container, "Name"), "Not saved yet")
		failing = true
		await vi.advanceTimersByTimeAsync(5000)
		failing = false
		ended = true
		await vi.advanceTimersByTimeAsync(5000)
		expect(text(page.container, "Name").value).toBe("Not saved yet")
		await type(text(page.container, "Name"), environment.name)
		await click(button(page.container, "Cancel"))
		await page.findByText("Ready")
		button(page.container, "Rebuild")
	} finally {
		await page.unmount()
		vi.useRealTimers()
	}
})

it("shows the build that is running when a second rebuild is refused, and its message until it ends", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] })
	const message = "A rebuild of this environment has been running since 2026-01-01T00:00:00.000Z."
	const built = {
		...environment,
		config: { ...environment.config, type: "cloud", setup: { script: "bun install" } },
	}
	let refused = false
	let ended = false
	stubApi(({ method, path }) => {
		if (path === `${endpoint}/rebuild` && method === "POST") {
			refused = true
			return { status: 409, body: { type: "error", error: { type: "conflict_error", message } } }
		}
		return path === endpoint
			? {
					body: {
						...built,
						build: ended
							? { state: "ready", started_at: at, finished_at: at }
							: refused
								? { state: "pending", started_at: at, finished_at: null }
								: { state: "never_built", started_at: null, finished_at: null },
					},
				}
			: { body: { data: [], next_page: null } }
	})
	const page = await showEnvironment()
	try {
		await click(button(page.container, "Rebuild"))
		await page.findByText("Building")
		expect(page.container.textContent).toContain(message)
		await vi.advanceTimersByTimeAsync(5000)
		expect(page.container.textContent).toContain(message)
		ended = true
		await vi.advanceTimersByTimeAsync(5000)
		await page.findByText("Ready")
		expect(page.container.textContent).not.toContain(message)
	} finally {
		await page.unmount()
		vi.useRealTimers()
	}
})
