// @vitest-environment happy-dom
import { BrowserHost } from "effect/ui/html"
import type { JsonVault, JsonVaultCredential } from "@checkfu/sdk/client"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { afterEach, describe, expect, it, vi } from "vitest"
import { VaultDetail } from "../src/pages/VaultDetail.ts"
import { waitFor, within } from "@testing-library/dom"
import { checkfu } from "../src/api.ts"
import { CreateResource } from "../src/pages/CreateResource.ts"
import {
	button,
	choose,
	click,
	mountView,
	refreshFromVisibility,
	settle,
	stubApi,
	submit,
	type,
} from "./native-dom.ts"

const AT = "2026-11-24T00:00:00.000Z"
const erasedVaultCustody = { storing: 0, held: 0, erasing: 0 }
const TOKEN = "sk-live-do-not-show-9f3a"

const vault: JsonVault = {
	id: "vlt_1",
	type: "vault",
	metadata: {},
	display_name: "Acme",
	custody: { storing: 0, held: 1, erasing: 0 },
	created_at: AT,
	updated_at: AT,
	archived_at: null,
}

const credential: JsonVaultCredential = {
	id: "vcrd_1",
	type: "vault_credential",
	metadata: {},
	vault_id: "vlt_1",
	display_name: "GitHub",
	auth: {
		type: "static_secret",
		scope: { match: "exact", targets: ["https://mcp.example.com/mcp"] },
		send: { type: "header", name: "Authorization", value: "Bearer {token}" },
	},
	custody: "held",
	created_at: AT,
	updated_at: AT,
	archived_at: null,
}

const pageOf = (credentials: ReadonlyArray<JsonVaultCredential>) => ({
	data: credentials,
	next_page: null,
})

const vaultPath = "/vaults/" + vault.id
const ownerPath = "/v1" + vaultPath
const openVault = async (
	record: JsonVault | null = vault,
	rows?: ReadonlyArray<JsonVaultCredential>,
	selected?: string,
) => {
	const transport = globalThis.fetch
	let seedVault = record
	let seedRows = rows
	vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
		if (init?.method === undefined || init.method === "GET") {
			if (path === ownerPath && seedVault !== null) {
				const body = seedVault
				seedVault = null
				return Promise.resolve(Response.json(body))
			}
			if (path.startsWith(ownerPath + "/credentials?") && seedRows !== undefined) {
				const body = pageOf(seedRows)
				seedRows = undefined
				return Promise.resolve(Response.json(body))
			}
		}
		return transport(path, init).then(async (reply) => {
			if (record === null || path !== ownerPath || (init?.method ?? "GET") !== "GET" || !reply.ok) {
				return reply
			}
			const body: unknown = await reply.clone().json()
			return typeof body === "object" && body !== null && "custody" in body
				? reply
				: Response.json(record)
		})
	})
	const page = await mountView(vaultPath, (container) =>
		BrowserHost.mountEffect(
			VaultDetail,
			{ vaultId: vault.id, ...(selected === undefined ? {} : { credential: selected }) },
			container,
		),
	)
	await waitFor(() =>
		expect(page.container.querySelector("h1")?.textContent).toBe(vault.display_name),
	)
	await settle()
	return page
}

const openCredentialForm = async (container: HTMLElement) => {
	await click(within(container).getByText("Add a credential", { selector: "summary" }))
	return waitFor(() => {
		const form = container.querySelector<HTMLFormElement>("#vault-credential-create")
		if (form === null) {
			throw new Error("The credential form did not open.")
		}
		return form
	})
}

const held = (container: HTMLElement): string =>
	[
		container.innerHTML,
		...Array.from(container.querySelectorAll("input"), (input) => input.value),
	].join("\n")

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
	document.body.innerHTML = ""
})

describe("vault pages", () => {
	it("checks a prefix credential only against an MCP server the person names, never its REST base URL", async () => {
		const restApi: JsonVaultCredential = {
			...credential,
			id: "vcrd_2",
			display_name: "GitHub REST",
			auth: {
				type: "static_secret",
				scope: { match: "prefix", targets: ["https://api.github.com/"] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			},
		}
		const sent = stubApi(() => ({ body: pageOf([credential, restApi]) }))
		const page = await openVault(vault, [credential, restApi])
		await waitFor(() =>
			expect(
				page.container.querySelector('[aria-label="Check an MCP server with GitHub REST"]'),
			).not.toBeNull(),
		)
		expect(
			page.container.querySelector('[aria-label="Check connection for GitHub"]'),
		).not.toBeNull()
		expect(
			page.container.querySelector('[aria-label="Check connection for GitHub REST"]'),
		).toBeNull()
		await click(button(page.container, "Check an MCP server"))
		const check = await waitFor(() => {
			const section = page.container.querySelector<HTMLElement>("#vault-connection-check")
			if (section === null) {
				throw new Error("The check did not open.")
			}
			return section
		})
		expect(within(check).getByLabelText<HTMLInputElement>("MCP server URL").value).toBe("")
		expect(check.textContent).toContain(
			"Enter the address of an MCP server under https://api.github.com/. A REST API has no tools to list; an Agent uses it through an OpenAPI toolset.",
		)
		expect(sent.filter(({ path }) => path === "/connections/tools")).toEqual([])
	})

	it("creates a vault from its trimmed name, once per submission, and opens it", async () => {
		const sent = stubApi(() => ({ body: { ...vault, id: "vlt_9" } }))
		const page = await mountView("/vaults/new", (container) =>
			BrowserHost.mountEffect(CreateResource, { kind: "vaults" }, container),
		)
		await type(page.container.querySelector("input"), "  Acme  ")
		await submit(page.container.querySelector("form"))
		expect(sent).toHaveLength(1)
		expect(sent[0]).toMatchObject({
			method: "POST",
			path: "/v1/vaults",
			body: { display_name: "Acme" },
		})
		expect(sent[0]?.headers.get("idempotency-key")).toBeTruthy()
		expect(page.location().url).toBe("/vaults/vlt_9")
		await page.unmount()
	})

	it.each([
		{ kind: "vaults", path: "/vaults/new", answer: { ...vault, id: "vlt_9" } },
		{
			kind: "memory-stores",
			path: "/memory-stores/new",
			answer: { id: "mem_9", type: "memory_store", name: "Acme" },
		},
	] as const)(
		"keeps what was typed for new $kind when the sign-in has expired",
		async ({ kind, path, answer }) => {
			let signedIn = false
			const sent = stubApi(() =>
				signedIn
					? { body: answer }
					: {
							status: 401,
							body: { error: { type: "authentication_error", message: "Sign in to continue." } },
						},
			)
			const page = await mountView(path, (container) =>
				BrowserHost.mountEffect(CreateResource, { kind }, container),
			)
			await type(page.container.querySelector("input"), "Acme")
			await submit(page.container.querySelector("form"))
			await settle()

			expect(page.location().url).toBe(path)
			expect(page.container.querySelector("input")?.value).toBe("Acme")
			expect(page.getByRole("link", { name: "Sign in (new tab)" }).getAttribute("target")).toBe(
				"_blank",
			)
			signedIn = true
			await submit(page.container.querySelector("form"))
			await settle()
			expect(sent).toHaveLength(2)
			expect(page.location().url).toBe(`/${kind}/${answer.id}`)
			await page.unmount()
		},
	)

	it.each([{ rows: [credential] }, { rows: [] }])(
		"keeps a credential being typed when a later read finds the sign-in expired ($rows.length saved)",
		async ({ rows }) => {
			let signedIn = false
			stubApi(({ path }) =>
				signedIn
					? { body: path === ownerPath ? vault : pageOf(rows) }
					: {
							status: 401,
							body: { error: { type: "authentication_error", message: "Sign in to continue." } },
						},
			)
			const page = await openVault(vault, rows)
			const form = await openCredentialForm(page.container)
			const name = form.querySelector<HTMLInputElement>('input[type="text"]')
			const token = form.querySelector<HTMLInputElement>('input[type="password"]')
			await type(name, "Linear")
			await type(token, TOKEN)
			await refreshFromVisibility()

			expect(page.location().url).toBe(vaultPath)
			expect(page.getByRole("link", { name: "Sign in (new tab)" })).toBeTruthy()
			expect(name?.isConnected).toBe(true)
			expect(name?.value).toBe("Linear")
			expect(token?.value).toBe(TOKEN)

			signedIn = true
			await refreshFromVisibility()
			expect(page.queryByRole("link", { name: "Sign in (new tab)" })).toBeNull()
			expect(name?.isConnected).toBe(true)
			expect(name?.value).toBe("Linear")
			expect(token?.value).toBe(TOKEN)
			await page.unmount()
		},
	)

	it("sends a new credential's token to the API and keeps no copy of it", async () => {
		const saved = { ...credential, id: "vcrd_2", display_name: "Linear" }
		const sent = stubApi((request) =>
			request.method === "POST" ? { body: saved } : { body: pageOf([credential, saved]) },
		)
		const page = await openVault(vault, [credential])
		const form = await openCredentialForm(page.container)
		const [name] = [...(form?.querySelectorAll<HTMLInputElement>('input[type="text"]') ?? [])]
		await type(name ?? null, "Linear")
		await type(form?.querySelector('input[type="url"]') ?? null, "https://mcp.linear.app/mcp")
		await type(form?.querySelector('input[type="password"]') ?? null, TOKEN)
		await submit(form)

		const create = sent.find((request) => request.method === "POST")
		expect(create).toMatchObject({
			path: "/v1/vaults/vlt_1/credentials",
			body: {
				display_name: "Linear",
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: ["https://mcp.linear.app/mcp"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token: TOKEN,
				},
			},
		})
		expect(page.container.textContent).toContain("Linear")
		expect(held(page.container)).not.toContain(TOKEN)
		await page.unmount()
	})

	it.each([
		{
			sendAs: "header",
			send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			shown: "Authorization: Bearer {token}",
		},
		{
			sendAs: "basic",
			send: { type: "basic", username: "{token}", password: "X" },
			shown: "Basic auth, user {token}",
		},
	])(
		"creates an API token for other services, sent as a $sendAs",
		async ({ sendAs, send, shown }) => {
			const saved: JsonVaultCredential = {
				...credential,
				id: "vcrd_api",
				display_name: "Billing API",
				auth: {
					type: "static_secret",
					scope: {
						match: "prefix",
						targets: ["https://api.billing.example/v1/", "https://files.billing.example/"],
					},
					send: send as Extract<JsonVaultCredential["auth"], { type: "static_secret" }>["send"],
				},
			}
			const sent = stubApi((request) =>
				request.method === "POST" ? { body: saved } : { body: pageOf([saved]) },
			)
			const page = await openVault(vault, [])
			const form = await openCredentialForm(page.container)
			const [kind] = [...(form?.querySelectorAll("select") ?? [])]
			await choose(kind ?? null, "prefix")
			expect(form?.querySelector('input[type="url"]')).toBeNull()
			const [name] = [...(form?.querySelectorAll<HTMLInputElement>('input[type="text"]') ?? [])]
			await type(name ?? null, "Billing API")
			await type(
				form?.querySelector("textarea") ?? null,
				"https://api.billing.example/v1/\n\nhttps://files.billing.example/",
			)
			if (sendAs === "basic") {
				await choose([...(form?.querySelectorAll("select") ?? [])][1] ?? null, "basic")
			}
			await type(form?.querySelector('input[type="password"]') ?? null, TOKEN)
			await submit(form)

			expect(sent.find((request) => request.method === "POST")).toMatchObject({
				path: "/v1/vaults/vlt_1/credentials",
				body: {
					display_name: "Billing API",
					auth: {
						type: "static_secret",
						scope: {
							match: "prefix",
							targets: ["https://api.billing.example/v1/", "https://files.billing.example/"],
						},
						send,
						token: TOKEN,
					},
				},
			})
			await waitFor(() => expect(page.container.textContent).toContain(shown))
			expect(page.container.textContent).toContain("https://files.billing.example/")
			expect(held(page.container)).not.toContain(TOKEN)
			await page.unmount()
		},
	)

	it.each([
		[{ type: "header", name: "X-Api-Key", value: "Key {token}" }, "X-Api-Key: Key {token}"],
		[{ type: "basic", username: "ada", password: "{token}" }, "Basic auth, user ada"],
		[{ type: "basic", username: "", password: "{token}" }, "Basic auth, user (empty)"],
		[{ type: "path_prefix", prefix: "/bot{token}" }, "Path prefix /bot{token}"],
		[{ type: "query", name: "api_key" }, "Query parameter api_key"],
		[{ type: "jwt_bearer" }, "Signed token request (jwt_bearer)"],
		[
			{ type: "jwt_bearer", token_url: "https://auth.example.com/token" },
			"Access token from https://auth.example.com/token (jwt_bearer)",
		],
		[
			{ type: "client_credentials", token_url: "https://auth.example.com/token" },
			"Access token from https://auth.example.com/token (client_credentials)",
		],
		[{ type: "added_later", name: "X-New" }, "added_later"],
	])("shows how a credential is sent: %j", async (send, shown) => {
		const target = "https://api.billing.example/v1/"
		const saved = {
			...credential,
			auth: { type: "static_secret", scope: { match: "prefix", targets: [target] }, send },
		} as JsonVaultCredential
		stubApi(({ path }) => ({ body: path === ownerPath ? vault : pageOf([saved]) }))
		const page = await openVault(vault, [saved])
		await waitFor(() => expect(page.container.textContent).toContain(target + shown))
		await page.unmount()
	})

	it("keeps the form when a credential is created without its token, and saving again sends the same key", async () => {
		const refusal =
			"Credential vcrd_2 was created, but its token was not stored. Send the token again: send the same request again."
		let attempts = 0
		const sent = stubApi((request) => {
			if (request.method !== "POST") {
				return { body: pageOf([credential]) }
			}
			attempts += 1
			return attempts === 1
				? { status: 503, body: { error: { type: "service_unavailable", message: refusal } } }
				: { body: { ...credential, id: "vcrd_2" } }
		})
		const page = await openVault(vault, [credential])
		const form = await openCredentialForm(page.container)
		const secret = form?.querySelector<HTMLInputElement>('input[type="password"]') ?? null
		await type(form?.querySelector('input[type="url"]') ?? null, "https://mcp.linear.app/mcp")
		await type(secret, TOKEN)
		expect(page.container.innerHTML).not.toContain(TOKEN)
		await submit(form)
		expect(page.container.textContent).toContain(refusal)
		expect(secret?.value).toBe(TOKEN)
		expect(secret?.getAttribute("value")).toBeNull()
		expect(page.container.innerHTML).not.toContain(TOKEN)

		await submit(form)
		const creates = sent.filter((request) => request.method === "POST")
		expect(creates).toHaveLength(2)
		expect(creates[0]?.headers.get("idempotency-key")).toBeTruthy()
		expect(creates[1]?.headers.get("idempotency-key")).toBe(
			creates[0]?.headers.get("idempotency-key"),
		)
		expect(creates[1]?.body).toEqual(creates[0]?.body)
		expect(secret?.value).toBe("")
		expect(held(page.container)).not.toContain(TOKEN)
		await page.unmount()
	})

	it("keeps the API's own conflict, such as a full vault, without guessing at an earlier attempt", async () => {
		const full = "The vault already holds its maximum number of credentials."
		let attempts = 0
		stubApi((request) => {
			if (request.method !== "POST") {
				return { body: pageOf([credential]) }
			}
			attempts += 1
			return attempts === 1
				? { status: 503, body: { error: { type: "service_unavailable", message: "unavailable" } } }
				: { status: 409, body: { error: { type: "invalid_request_error", message: full } } }
		})
		const page = await openVault(vault, [credential])
		const form = await openCredentialForm(page.container)
		const secret = form?.querySelector<HTMLInputElement>('input[type="password"]') ?? null
		await type(form?.querySelector('input[type="url"]') ?? null, "https://mcp.linear.app/mcp")
		await type(secret, TOKEN)
		await submit(form)
		await type(secret, `${TOKEN}-2`)
		await submit(form)
		expect(page.container.textContent).toContain(full)
		expect(page.container.textContent).not.toContain("may already have created this credential")
		await page.unmount()
	})

	it("gives an edited token its own key, and says an earlier attempt may have created the credential", async () => {
		let attempts = 0
		const sent = stubApi((request) => {
			if (request.method !== "POST") {
				return { body: pageOf([credential]) }
			}
			attempts += 1
			return attempts === 1
				? { status: 503, body: { error: { type: "service_unavailable", message: "unavailable" } } }
				: {
						status: 409,
						body: {
							error: {
								type: "conflict_error",
								message: "A credential already exists for this server.",
								code: ERROR_CODES.credentialUrlTaken,
							},
						},
					}
		})
		const page = await openVault(vault, [credential])
		const form = await openCredentialForm(page.container)
		const secret = form?.querySelector<HTMLInputElement>('input[type="password"]') ?? null
		await type(form?.querySelector('input[type="url"]') ?? null, "https://mcp.linear.app/mcp")
		await type(secret, TOKEN)
		await submit(form)
		await type(secret, `${TOKEN}-2`)
		await submit(form)
		const creates = sent.filter((request) => request.method === "POST")
		expect(creates).toHaveLength(2)
		expect(creates[1]?.headers.get("idempotency-key")).not.toBe(
			creates[0]?.headers.get("idempotency-key"),
		)
		expect(page.container.textContent).toContain("may already have created this credential")
		expect(page.container.textContent).toContain("Replace token")
		await page.unmount()
	})

	it("keeps an unsure create for one URL from explaining another URL's conflict", async () => {
		let attempts = 0
		const taken = "The vault already holds an active credential for this MCP server URL."
		stubApi((request) => {
			if (request.method !== "POST") {
				return { body: pageOf([credential]) }
			}
			attempts += 1
			return attempts === 1
				? { status: 503, body: { error: { type: "service_unavailable", message: "unavailable" } } }
				: {
						status: 409,
						body: {
							error: {
								type: "conflict_error",
								message: taken,
								code: ERROR_CODES.credentialUrlTaken,
							},
						},
					}
		})
		const page = await openVault(vault, [credential])
		const form = await openCredentialForm(page.container)
		const url = form?.querySelector<HTMLInputElement>('input[type="url"]') ?? null
		await type(url, "https://mcp.linear.app/mcp")
		await type(form?.querySelector<HTMLInputElement>('input[type="password"]') ?? null, TOKEN)
		await submit(form)
		await type(url, "https://mcp.example.com/mcp")
		await submit(form)
		expect(attempts).toBe(2)
		expect(page.container.textContent).toContain(taken)
		expect(page.container.textContent).not.toContain("may already have created this credential")
		await page.unmount()
	})

	it("treats URLs that differ only in their fragment as the same server, as the API does", async () => {
		let attempts = 0
		const taken = "The vault already holds an active credential for this MCP server URL."
		stubApi((request) => {
			if (request.method !== "POST") {
				return { body: pageOf([credential]) }
			}
			attempts += 1
			return attempts === 1
				? { status: 503, body: { error: { type: "service_unavailable", message: "unavailable" } } }
				: {
						status: 409,
						body: {
							error: {
								type: "conflict_error",
								message: taken,
								code: ERROR_CODES.credentialUrlTaken,
							},
						},
					}
		})
		const page = await openVault(vault, [credential])
		const form = await openCredentialForm(page.container)
		const url = form?.querySelector<HTMLInputElement>('input[type="url"]') ?? null
		await type(url, "https://mcp.linear.app/mcp#one")
		await type(form?.querySelector<HTMLInputElement>('input[type="password"]') ?? null, TOKEN)
		await submit(form)
		await type(url, "https://mcp.linear.app/mcp#two")
		await submit(form)
		expect(attempts).toBe(2)
		expect(page.container.textContent).toContain("may already have created this credential")
		await page.unmount()
	})

	it("freezes the replacement token while it is being saved", async () => {
		let release = (): void => undefined
		const json = (body: unknown) =>
			new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })
		vi.stubGlobal("fetch", async (_path: string, init: RequestInit = {}) => {
			if ((init.method ?? "GET") !== "POST") {
				return json(pageOf([credential]))
			}
			await new Promise<void>((resolve) => {
				release = resolve
			})
			return json(credential)
		})
		const page = await openVault(vault, [credential])
		await click(button(page.container, "Replace token"))
		const field = page.container.querySelector<HTMLInputElement>('td input[type="password"]')
		await type(field, TOKEN)
		await submit(field?.closest("form"))
		expect(field?.closest("fieldset")?.disabled).toBe(true)
		release()
		await settle()
		expect(page.container.querySelector('td input[type="password"]')).toBeNull()
		await page.unmount()
	})

	it("closes a token being replaced once its credential is archived", async () => {
		let archived = false
		stubApi(({ path }) => ({
			body:
				path === ownerPath
					? vault
					: pageOf([
							archived ? { ...credential, archived_at: AT, custody: "erasing" } : credential,
						]),
		}))
		const page = await openVault(vault, [credential])
		await click(button(page.container, "Replace token"))
		await type(page.container.querySelector<HTMLInputElement>('td input[type="password"]'), TOKEN)
		archived = true
		await refreshFromVisibility()
		expect(page.container.querySelector('td input[type="password"]')).toBeNull()
		expect(page.container.textContent).not.toContain("Save new token")
		await page.unmount()
	})

	it("says how many secrets are still being erased, whether or not their rows are listed", async () => {
		const erasing = { ...vault, custody: { storing: 0, held: 0, erasing: 2 } }
		const unexpected = stubApi(() => ({ status: 500, body: {} }))
		const page = await openVault(erasing, [])
		expect(page.container.textContent).toContain("2 secrets are still being erased.")
		await page.unmount()
		expect(unexpected).toHaveLength(0)
	})

	it.each(["list", "focused"])(
		"lets slow %s credential reads finish while erasure is pending",
		async (mode) => {
			vi.useFakeTimers()
			const erasing = { ...vault, custody: { storing: 0, held: 0, erasing: 1 } }
			const older = { ...credential, id: "vcrd_old", display_name: "Older" }
			const selected = mode === "focused"
			const held = Promise.withResolvers<Response>()
			const refresh = Promise.withResolvers<Response>()
			const reads: Array<RequestInit> = []
			let vaultReads = 0
			vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
				if (path.startsWith("/connections/status?")) {
					return Promise.resolve(
						Response.json({
							state: "unavailable",
							issuer: null,
							server_url: null,
							expires_at: null,
						}),
					)
				}
				if (path === ownerPath) {
					vaultReads++
					return Promise.resolve(Response.json(vaultReads > 2 ? vault : erasing))
				}
				if (!selected && !path.includes("page=older")) {
					return Promise.resolve(Response.json({ data: [credential], next_page: "older" }))
				}

				reads.push(init)
				if (reads.length === 1) {
					return held.promise
				}
				if (reads.length === 2) {
					return refresh.promise
				}
				return Promise.resolve(Response.json(selected ? older : pageOf([older])))
			})
			const mounting = openVault(null, undefined, selected ? older.id : undefined)
			await vi.advanceTimersByTimeAsync(300)
			const page = await mounting
			try {
				if (!selected) {
					button(page.container, "Load older credentials").click()
				}
				await vi.advanceTimersByTimeAsync(2200)
				expect(vaultReads).toBe(1)
				expect(reads).toHaveLength(1)
				expect(reads[0]?.signal?.aborted).toBe(false)
				held.resolve(Response.json(selected ? older : pageOf([older])))
				await vi.advanceTimersByTimeAsync(100)
				expect(page.container.textContent).toContain("Older")
				const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
				await vi.advanceTimersByTimeAsync(2100)
				expect(reads).toHaveLength(1)
				visibility.mockRestore()
				const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false)
				await vi.advanceTimersByTimeAsync(2100)
				expect(reads).toHaveLength(1)
				online.mockRestore()
				await vi.advanceTimersByTimeAsync(2100)
				expect(reads).toHaveLength(2)
				await vi.advanceTimersByTimeAsync(2200)
				expect(vaultReads).toBe(2)
				expect(reads[1]?.signal?.aborted).toBe(false)
				refresh.resolve(Response.json(selected ? older : pageOf([older])))
				await vi.advanceTimersByTimeAsync(5000)
				expect(page.container.textContent).not.toContain("still being erased")
				expect(page.container.textContent).toContain("Older")
				expect(reads).toHaveLength(3)
			} finally {
				await page.unmount()
			}
		},
	)

	it("loads exactly the queries the vault's page reads, once each", async () => {
		const sent = stubApi((request) =>
			request.path.includes("/credentials") ? { body: pageOf([credential]) } : { body: vault },
		)
		const page = await openVault(null)
		await waitFor(() =>
			expect(page.container.querySelector("tbody")?.textContent).toContain(credential.display_name),
		)
		expect(sent.map(({ path }) => path).filter((path) => path.startsWith(ownerPath))).toEqual([
			ownerPath,
			ownerPath + "/credentials?limit=100&order=desc&include_archived=true",
		])
	})

	it(
		"keeps a reserved credential in the vault when starting another OAuth connection",
		{ tags: ["acceptance"] },
		async () => {
			const notesServer = "https://tools.workspace.test/notes"
			const reportsServer = "https://tools.workspace.test/reports"
			const callback = "https://dashboard.workspace.test/connections/callback/notes"
			const reportsCallback = "https://dashboard.workspace.test/connections/callback/reports"
			const pending: JsonVaultCredential = {
				...credential,
				display_name: "Workspace notes",
				custody: "storing",
				auth: { ...credential.auth, scope: { match: "exact", targets: [notesServer] } },
			}
			const reports: JsonVaultCredential = {
				...pending,
				id: "vcrd_reports",
				display_name: "Workspace reports",
				auth: { ...credential.auth, scope: { match: "exact", targets: [reportsServer] } },
			}
			const reservations: Array<JsonVaultCredential> = []
			const vaultRequests = stubApi((request) => {
				if (request.path.startsWith("/connections/status?")) {
					return {
						body: { state: "unavailable", issuer: null, server_url: null, expires_at: null },
					}
				}
				if (request.path.startsWith(`/v1/vaults/${vault.id}/credentials`)) {
					return { body: pageOf(reservations) }
				}
				return {
					body: { ...vault, custody: { storing: reservations.length, held: 0, erasing: 0 } },
				}
			})
			const needsClient = (id: string, redirect: string) =>
				Response.json(
					{
						type: "refused",
						reason: "client_required",
						credential_id: id,
						redirect_uri: redirect,
					},
					{ status: 409 },
				)
			const retry = Promise.withResolvers<Response>()
			const starts: Array<Readonly<Record<string, string>>> = []
			let retrySignal: AbortSignal | null | undefined
			const vaultFetch = globalThis.fetch
			vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
				if (path !== "/connections/start") {
					return vaultFetch(path, init)
				}
				expect(init?.method).toBe("POST")
				const fields = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")))
				starts.push(fields)
				if (fields["server_url"] === reportsServer) {
					reservations.push(reports)
					return needsClient(reports.id, reportsCallback)
				}
				expect(fields["server_url"]).toBe(notesServer)
				if (starts.length === 2) {
					retrySignal = init?.signal
					return retry.promise
				}
				if (starts.length === 1) {
					reservations.push(pending)
				}
				return needsClient(pending.id, callback)
			})
			const page = await openVault(null)
			try {
				await within(page.container).findByText("No credentials in this vault.")
				await click(button(page.container, "Connect an MCP server"))
				const server = within(page.container).getByLabelText<HTMLInputElement>("Server URL")
				const form = server.closest("form")
				if (form === null) {
					throw new Error("Missing OAuth form")
				}
				const setup = within(form)
				const field = (label: string) => setup.getByLabelText<HTMLInputElement>(label)
				await type(server, notesServer)
				expect(server.value).toBe(notesServer)
				await type(field("Connection name"), "Workspace notes")
				await submit(form)
				await setup.findByText(/This server requires an OAuth client ID/u)
				expect(field("Redirect URI").value).toBe(callback)
				await waitFor(() =>
					expect(page.container.querySelector("tbody")?.textContent).toContain("Workspace notes"),
				)
				expect(page.container.querySelector("tbody")?.textContent).toContain("Storing")
				expect(page.container.textContent).toContain("Secrets being stored1")
				await type(field("Scopes"), "notes:read")
				await type(field("OAuth client ID"), "synthetic-notes-client")
				await type(field("OAuth client secret"), "synthetic-notes-secret")
				await submit(form)
				await waitFor(() =>
					expect(starts[1]).toMatchObject({
						credential_id: pending.id,
						server_url: notesServer,
						display_name: "Workspace notes",
						scope: "notes:read",
						client_id: "synthetic-notes-client",
						client_secret: "synthetic-notes-secret",
					}),
				)
				expect(retrySignal?.aborted).toBe(false)
				await click(button(form, "Start another connection"))
				await waitFor(() => expect(retrySignal?.aborted).toBe(true))
				expect(field("Server URL").disabled).toBe(false)
				expect(field("Server URL").value).toBe("")
				expect(document.activeElement).toBe(field("Server URL"))
				expect(setup.queryByLabelText("Redirect URI")).toBeNull()
				await type(field("Server URL"), reportsServer)
				await submit(form)
				await waitFor(() => expect(field("Redirect URI").value).toBe(reportsCallback))
				expect(starts[2]).toEqual({
					vault_id: vault.id,
					credential_id: "",
					server_url: reportsServer,
					display_name: "",
					scope: "",
					client_id: "",
					client_secret: "",
				})

				const credentialsPath = ownerPath + "/credentials?"
				const reads = () =>
					vaultRequests.filter(({ path }) => path.startsWith(credentialsPath)).length
				const beforeRefresh = reads()
				retry.resolve(needsClient(pending.id, callback + "/late"))
				await refreshFromVisibility()
				await waitFor(() => expect(reads()).toBeGreaterThan(beforeRefresh))
				expect(field("Redirect URI").value).toBe(reportsCallback)
				expect(field("Server URL").value).toBe(reportsServer)
				expect(field("Server URL").disabled).toBe(true)
				const row = within(page.container).getByRole("row", { name: /Workspace notes/u })
				expect(row.textContent).toContain("Storing")
				expect(row.textContent).toContain(notesServer)
				expect(
					within(page.container).getByRole("row", { name: /Workspace reports/u }).textContent,
				).toContain(reportsServer)
				expect(vaultRequests.every(({ method }) => method === "GET")).toBe(true)
				await click(button(row, "Connect with OAuth"))
				const savedServer = within(row).getByLabelText<HTMLInputElement>("Server URL")
				expect(savedServer.value).toBe(notesServer)
				await submit(savedServer.closest("form"))
				await waitFor(() =>
					expect(starts[3]).toMatchObject({ credential_id: pending.id, server_url: notesServer }),
				)
			} finally {
				retry.resolve(needsClient(pending.id, callback))
				await page.unmount()
			}
		},
	)

	it.each([{ tokens: ["   "] }, { tokens: ["A", "A"] }, { tokens: ["A", "B", "A"] }])(
		"stops an incomplete credential list at $tokens",
		async ({ tokens }) => {
			const cursors: Array<string | null> = []
			const sent = stubApi(({ path }) => {
				if (!path.startsWith(ownerPath + "/credentials?")) {
					return { body: path === ownerPath ? vault : pageOf([]) }
				}
				cursors.push(new URL(path, "http://dashboard.test").searchParams.get("page"))
				return {
					body: {
						data: cursors.length === 2 ? [] : [credential],
						next_page: tokens[cursors.length - 1] ?? null,
					},
				}
			})
			const page = await openVault()
			try {
				for (let i = 1; i < tokens.length; i++) {
					await click(button(page.container, "Load older credentials"))
				}
				expect(page.container.textContent).not.toContain("Load older credentials")
				expect(page.container.textContent).toContain("Credential list may be incomplete")
				expect(page.container.querySelectorAll("tbody tr")).toHaveLength(1)
				expect(cursors).toEqual([null, ...tokens.slice(0, -1)])
				await click(button(page.container, "Try again"))
				await waitFor(() =>
					expect(page.container.textContent).not.toContain("Credential list may be incomplete"),
				)
				expect(cursors.at(-1)).toBeNull()
				expect(cursors).toHaveLength(tokens.length + 1)
				expect(sent.every((request) => request.method === "GET")).toBe(true)
			} finally {
				await page.unmount()
			}
		},
	)

	it("reaches a credential older than the first page", async () => {
		const older = { ...credential, id: "vcrd_old", display_name: "Older" }
		const sent = stubApi((request) =>
			request.path.includes("page=cursor-1")
				? { body: pageOf([older]) }
				: { body: { data: [credential], next_page: "cursor-1" } },
		)
		const page = await openVault()
		expect(page.container.textContent).not.toContain("Older")
		await click(button(page.container, "Load older credentials"))
		const last = new URL(
			sent.filter((request) => request.path.startsWith("/v1/vaults/vlt_1/credentials")).at(-1)
				?.path ?? "",
			"http://dashboard.test",
		)
		expect(last.pathname).toBe("/v1/vaults/vlt_1/credentials")
		expect(Object.fromEntries(last.searchParams)).toEqual({
			limit: "100",
			order: "desc",
			include_archived: "true",
			page: "cursor-1",
		})
		const rows = [...page.container.querySelectorAll<HTMLElement>("tbody tr")]
		expect(rows.map((row) => row.querySelector("td")?.textContent)).toEqual(["GitHub", "Older"])
		expect(button(rows[1] ?? page.container, "Replace token").closest("tr")).toBe(rows[1])
		await page.unmount()
	})

	it("replaces a token in a password field, then closes it without keeping the token", async () => {
		const sent = stubApi((request) =>
			request.method === "POST"
				? { body: { ...credential, updated_at: "2026-11-24T01:00:00.000Z" } }
				: { body: pageOf([credential]) },
		)
		const page = await openVault(vault, [credential])
		await click(button(page.container, "Replace token"))
		const field = page.container.querySelector<HTMLInputElement>('td input[type="password"]')
		expect(field?.autocomplete).toBe("off")
		await type(field, TOKEN)
		await submit(field?.closest("form"))

		expect(sent.find((request) => request.method === "POST")).toMatchObject({
			path: "/v1/vaults/vlt_1/credentials/vcrd_1",
			body: { token: TOKEN },
		})
		expect(page.container.querySelector('td input[type="password"]')).toBeNull()
		expect(held(page.container)).not.toContain(TOKEN)
		await page.unmount()
	})

	it("never writes a token being replaced into the markup, even when the save fails, and clears it on cancel", async () => {
		stubApi((request) =>
			request.method === "POST"
				? { status: 503, body: { error: { type: "service_unavailable", message: "try again" } } }
				: { body: pageOf([credential]) },
		)
		const page = await openVault(vault, [credential])
		await click(button(page.container, "Replace token"))
		const field = page.container.querySelector<HTMLInputElement>('td input[type="password"]')
		await type(field, TOKEN)
		expect(page.container.innerHTML).not.toContain(TOKEN)
		await submit(field?.closest("form"))
		expect(page.container.textContent).toContain("try again")
		expect(field?.getAttribute("value")).toBeNull()
		expect(page.container.innerHTML).not.toContain(TOKEN)

		await click(button(page.container, "Cancel"))
		expect(field?.isConnected).toBe(false)
		await click(button(page.container, "Replace token"))
		const reopened = page.container.querySelector<HTMLInputElement>('td input[type="password"]')
		expect(reopened?.value).toBe("")
		await page.unmount()
	})

	it("points out active credentials for one address, and no others", async () => {
		const signedIn = (
			id: string,
			target: string,
			archived_at: string | null = null,
		): JsonVaultCredential => ({
			...credential,
			id,
			display_name: id,
			archived_at,
			auth: { ...credential.auth, scope: { match: "prefix", targets: [target] } },
		})
		const mail = "https://mail.example.com/"
		const calendar = "https://calendar.example.com/"
		const credentials = [
			signedIn("older", mail),
			signedIn("newer", mail),
			signedIn("calendar", calendar),
			signedIn("gone", calendar, AT),
		]
		stubApi(() => ({ body: pageOf(credentials) }))
		const page = await openVault(vault, credentials)
		const marked = [...page.container.querySelectorAll("tbody tr")].flatMap((row) =>
			row.textContent?.includes("Another active credential")
				? [row.querySelector("[id^=vault-credential-]")?.textContent]
				: [],
		)
		expect(marked).toEqual(["older", "newer"])
		await page.unmount()
	})

	it("shows where each secret stands as the API reports it", async () => {
		const erasing = { ...credential, id: "vcrd_2", archived_at: AT, custody: "erasing" as const }
		const erased = { ...credential, id: "vcrd_3", archived_at: AT, custody: "erased" as const }
		const credentials = [credential, erasing, erased]
		stubApi(() => ({ body: pageOf(credentials) }))
		const page = await openVault(
			{ ...vault, custody: { storing: 0, held: 1, erasing: 1 } },
			credentials,
		)
		const secrets = [...page.container.querySelectorAll("tbody tr")].map(
			(row) => row.querySelectorAll("td")[3]?.textContent,
		)
		expect(secrets).toEqual(["Held", "Erasing", "Erased"])
		expect(page.container.textContent).toContain("Secrets being erased1")
		expect(page.container.textContent).not.toContain("nothing can use the secret")
		await page.unmount()
	})

	it("keeps refreshing an ended vault's credentials until every row is erased", async () => {
		const ended = { ...vault, archived_at: AT, custody: { storing: 0, held: 1, erasing: 0 } }
		const erased = { ...credential, archived_at: AT, custody: "erased" as const }
		let finished = false
		const sent = stubApi(({ path }) =>
			path.includes("/credentials")
				? { body: pageOf(finished ? [erased] : [credential]) }
				: { body: finished ? { ...ended, custody: erasedVaultCustody } : ended },
		)
		const page = await openVault(null)
		await waitFor(() =>
			expect(page.container.querySelector("tbody")?.textContent).toContain("Held"),
		)
		finished = true
		await page.findByText("Erased", {}, { timeout: 8000 })
		expect(sent.filter(({ path }) => path.includes("/credentials")).length).toBeGreaterThanOrEqual(
			2,
		)
		expect(page.queryByRole("button", { name: "Replace token" })).toBeNull()
	}, 10_000)

	it("lists archived vaults for management and only active ones for the picker", async () => {
		const sent = stubApi(() => ({ body: { data: [], next_page: null } }))
		await checkfu.vaults.list(undefined, undefined, true)
		await checkfu.vaults.list()
		const [management, picker] = sent.map((request) => request.path)
		expect(management).toContain("include_archived=true")
		expect(picker).not.toContain("include_archived")
	})

	it("takes a credential archive whose erasure is still under way as done, and shows it erasing", async () => {
		const archived = { ...credential, archived_at: AT, custody: "erasing" as const }
		const sent = stubApi((request) => {
			if (request.method === "POST" && request.path.endsWith("/archive")) {
				return { body: archived }
			}
			if (request.path === `/v1/vaults/${vault.id}/credentials/${credential.id}`) {
				return { body: archived }
			}
			return request.path.includes("/credentials")
				? { body: pageOf([archived]) }
				: { body: { ...vault, custody: { storing: 0, held: 0, erasing: 1 } } }
		})
		const page = await openVault(vault, [credential])
		const row = page.container.querySelector<HTMLElement>("tbody tr")
		await click(button(row ?? page.container, "Archive"))
		await click(button(row ?? page.container, "Archive credential"))
		await settle()
		const reads = sent.filter(
			(request) =>
				request.method === "GET" &&
				request.path === `/v1/vaults/${vault.id}/credentials/${credential.id}`,
		)
		expect(reads).toHaveLength(0)
		expect(page.container.querySelector("tbody tr")?.textContent).toMatch(/erasing/iu)
		await page.unmount()
	})

	it.each([
		["vault", "Archive"],
		["vault", "Delete"],
		["credential", "Archive"],
		["credential", "Delete"],
	] as const)("asks before erasing: %s %s sends nothing until confirmed", async (kind, action) => {
		const sent = stubApi(() => ({ body: pageOf([credential]) }))
		const page = await openVault(vault, [credential])
		try {
			const controls =
				kind === "vault"
					? within(page.container).getByRole("region", { name: "Vault details" })
					: page.container.querySelector<HTMLElement>("tbody tr")
			await click(button(controls ?? page.container, action))
			expect(sent.filter(({ method }) => method !== "GET")).toEqual([])
			expect(button(page.container, `${action} ${kind}`)).toBeDefined()
			await click(button(page.container, "Cancel"))
			expect(sent.filter(({ method }) => method !== "GET")).toEqual([])
			expect(document.activeElement).toBe(button(controls ?? page.container, action))
		} finally {
			await page.unmount()
		}
	})

	it("deletes a credential and lists the vault's credentials again", async () => {
		const sent = stubApi((request) =>
			request.method === "DELETE"
				? { body: { id: credential.id, type: "vault_credential_deleted" } }
				: request.path.includes("/credentials")
					? { body: pageOf([]) }
					: { body: { ...vault, custody: { storing: 0, held: 0, erasing: 1 } } },
		)
		const page = await openVault(vault, [credential])
		const row = page.container.querySelector<HTMLElement>("tbody tr")
		await click(button(row ?? page.container, "Delete"))
		await click(button(row ?? page.container, "Delete credential"))
		expect(sent.find((request) => request.method === "DELETE")?.path).toBe(
			"/v1/vaults/vlt_1/credentials/vcrd_1",
		)
		expect(page.container.textContent).toContain("No credentials in this vault.")
		await page.unmount()
	})

	it("keeps a deleted credential's erasure on the vault until a newer read says it is done", async () => {
		let deleted = false
		let erased = false
		stubApi((request) => {
			if (request.method === "DELETE") {
				deleted = true
				return { body: { id: credential.id, type: "vault_credential_deleted" } }
			}
			if (request.path.includes("/credentials")) {
				return { body: pageOf([]) }
			}
			return {
				body: erased
					? {
							...vault,
							updated_at: "2026-11-24T00:02:00.000Z",
							custody: { storing: 0, held: 0, erasing: 0 },
						}
					: deleted
						? { ...vault, custody: { storing: 0, held: 0, erasing: 1 } }
						: vault,
			}
		})
		const page = await openVault(vault, [credential])
		const row = page.container.querySelector<HTMLElement>("tbody tr")
		await click(button(row ?? page.container, "Delete"))
		await click(button(row ?? page.container, "Delete credential"))
		await settle()
		expect(page.container.textContent).toContain("No credentials in this vault.")
		await waitFor(() =>
			expect(page.container.textContent).toContain("1 secret is still being erased."),
		)
		expect(page.container.textContent).toContain("New requests using these credentials are refused")
		await refreshFromVisibility()
		expect(page.container.textContent).toContain("1 secret is still being erased.")
		erased = true
		await refreshFromVisibility()
		await waitFor(() => expect(page.container.textContent).not.toContain("still being erased"))
		await page.unmount()
	})

	it("leaves a deleted vault's page for the list, and asks for the vault no more", async () => {
		const sent = stubApi((request) =>
			request.method === "DELETE"
				? { body: { id: vault.id, type: "vault_deleted" } }
				: request.path === "/v1/vaults/vlt_1" || request.path.includes("/credentials")
					? { status: 404, body: { error: { type: "not_found", message: "gone" } } }
					: { body: pageOf([]) },
		)
		const page = await openVault({ ...vault, custody: { storing: 0, held: 0, erasing: 0 } }, [
			credential,
		])
		const requestsBeforeDeletion = sent.length
		const details = within(page.container).getByRole("region", { name: "Vault details" })
		await click(button(details, "Delete"))
		await click(button(page.container, "Delete vault"))
		expect(sent.find((request) => request.method === "DELETE")?.path).toBe("/v1/vaults/vlt_1")
		expect(page.location().url).toBe("/vaults")
		expect(
			sent
				.slice(requestsBeforeDeletion)
				.filter((request) => request.method === "GET" && request.path.startsWith(ownerPath)),
		).toEqual([])
		await page.unmount()
	})

	it("shows the error of the action tried last, not an earlier one", async () => {
		stubApi((request) =>
			request.method === "POST"
				? {
						status: 503,
						body: { error: { type: "service_unavailable", message: "replace failed" } },
					}
				: request.method === "DELETE"
					? {
							status: 503,
							body: { error: { type: "service_unavailable", message: "delete failed" } },
						}
					: { body: pageOf([credential]) },
		)
		const page = await openVault(vault, [credential])
		await click(button(page.container, "Replace token"))
		const field = page.container.querySelector<HTMLInputElement>('td input[type="password"]')
		await type(field, TOKEN)
		await submit(field?.closest("form"))
		expect(page.container.textContent).toContain("replace failed")
		await click(button(page.container, "Cancel"))
		const row = page.container.querySelector<HTMLElement>("tbody tr")
		await click(button(row ?? page.container, "Delete"))
		await click(button(row ?? page.container, "Delete credential"))
		expect(page.container.textContent).toContain("delete failed")
		expect(page.container.textContent).not.toContain("replace failed")
		await page.unmount()
	})

	it("stays on a vault deleted before its secrets are confirmed erased, and says so", async () => {
		stubApi((request) =>
			request.method === "DELETE"
				? { body: { id: vault.id, type: "vault_deleted" } }
				: { body: pageOf([credential]) },
		)
		const page = await openVault(vault, [credential])
		const details = within(page.container).getByRole("region", { name: "Vault details" })
		await click(button(details, "Delete"))
		await click(button(page.container, "Delete vault"))
		expect(page.location().url).toBe(vaultPath)
		expect(page.container.textContent).toContain("still being erased")
		expect(page.container.textContent).toContain("using these credentials are refused")
		expect(page.container.querySelector("form")).toBeNull()
		expect(page.container.querySelector("tbody")).toBeNull()
		expect(
			[...page.container.querySelectorAll("button")].flatMap((each) => {
				const label = each.textContent?.trim() ?? ""
				return label === "" ? [] : [label]
			}),
		).toEqual(["Back to vaults"])
		await click(button(page.container, "Back to vaults"))
		expect(page.location().url).toBe("/vaults")
		await page.unmount()
	})

	it.each([
		{
			target: "https://api.github.com/",
			status: { state: "reconnect", reason: "no_refresh_token" },
			shows: ["Sign-in required", "This sign-in expired and the provider gave no way to renew it."],
			signIn: "github",
		},
		{
			target: "https://graph.microsoft.com/",
			status: { state: "connected", reason: null },
			shows: ["Connected"],
			signIn: null,
		},
		{
			target: "https://api.github.com/",
			status: { state: "connected", reason: null, managed_by: "api" },
			shows: ["Connected · Managed through the Vault API"],
			signIn: null,
		},
	])(
		"shows an API sign-in's OAuth status at $target and signs in again from its service",
		async ({ target, status, shows, signIn }) => {
			const signedIn: JsonVaultCredential = {
				...credential,
				auth: {
					type: "api_oauth",
					scope: { match: "prefix", targets: [target] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					expires_at: null,
					refresh: null,
				},
			}
			const sent = stubApi((request) =>
				request.path.startsWith("/connections/status?")
					? { body: { ...status, issuer: null, server_url: null, expires_at: null } }
					: { body: pageOf([]) },
			)
			const page = await openVault(vault, [signedIn])
			const row = within(page.container).getByRole("row", { name: /GitHub/u })
			await waitFor(() => {
				for (const text of shows) {
					expect(row.textContent).toContain(text)
				}
			})
			const action = { name: "Sign in again" }
			if (signIn === null) {
				expect(within(row).queryByRole("button", action)).toBeNull()
			} else {
				const starts: Array<Record<string, string>> = []
				const original = globalThis.fetch
				vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
					if (path !== "/connections/start") {
						return original(path, init)
					}
					starts.push(Object.fromEntries(new URLSearchParams(String(init?.body))))
					return Response.json(
						{ type: "refused", reason: "already_exists", credential_id: "vcrd_other" },
						{ status: 409 },
					)
				})
				await click(await within(row).findByRole("button", action))
				const client = await within(row).findByLabelText<HTMLInputElement>("Client ID")
				expect(within(row).queryByLabelText("Vault")).toBeNull()
				await type(client, "fixture-client")
				await submit(client.closest("form"))
				await within(row).findByText(/already has a credential in this vault/u)
				expect(starts).toEqual([
					expect.objectContaining({
						service: signIn,
						vault_id: vault.id,
						credential_id: signedIn.id,
					}),
				])
			}
			expect(sent.map(({ path }) => path)).toContain(
				`/connections/status?vault=${vault.id}&credential=${signedIn.id}`,
			)
			expect(within(row).queryByText("Replace token")).toBeNull()
			expect(within(row).queryByLabelText("Server URL")).toBeNull()
			expect(
				within(row).queryByRole("button", { name: /Reconnect|Connect with OAuth/u }),
			).toBeNull()
			await page.unmount()
		},
	)

	it("offers only deletion for an archived credential", async () => {
		stubApi(() => ({ body: pageOf([]) }))
		const archived = { ...credential, archived_at: AT, custody: "erased" as const }
		const page = await openVault(vault, [archived])
		const row = page.container.querySelector<HTMLElement>("tbody tr")
		const labels = [...(row?.querySelectorAll("button") ?? [])].map((each) =>
			each.textContent?.trim(),
		)
		expect(labels).toEqual(["Delete"])
		await page.unmount()
	})
})
