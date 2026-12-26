// @vitest-environment happy-dom
import { waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { button, click, mountRoute, stubApi } from "./native-dom.ts"

const at = "2026-11-24T00:00:00.000Z"
const vault = {
	id: "vlt_1",
	type: "vault",
	metadata: {},
	display_name: "Acme",
	custody: { storing: 0, held: 1, erasing: 0 },
	created_at: at,
	updated_at: at,
	archived_at: null,
}
const credential = {
	id: "vcrd_1",
	type: "vault_credential",
	metadata: {},
	vault_id: vault.id,
	display_name: "Registry",
	auth: {
		type: "static_secret",
		scope: { match: "exact", targets: ["https://orders.example.com/x"] },
		send: { type: "header", name: "Authorization", value: "Bearer {token}" },
	},
	custody: "held",
	created_at: at,
	updated_at: at,
	archived_at: null,
}
const automation = (
	id: string,
	uses: { readonly vault_ids?: ReadonlyArray<string>; readonly nodes?: typeof inStep.nodes },
) => ({
	id,
	type: "automation",
	name: `Report ${id}`,
	status: "active",
	archived_at: null,
	vault_ids: [],
	nodes: {},
	...uses,
})
const mounted = { vault_ids: [vault.id] }
const inStep = {
	nodes: {
		register: { type: "http", credential: { vault_id: vault.id, credential_id: credential.id } },
	},
}

const open = (automations: (page: string | null) => { status?: number; body: unknown }) => {
	const sent = stubApi(({ path, method }) => {
		const { pathname, searchParams } = new URL(path, "https://dashboard.test")
		if (pathname === "/v1/automations") {
			return automations(searchParams.get("page"))
		}
		if (pathname.startsWith("/v1/automations/")) {
			return { status: 404, body: { error: { message: "Not found." } } }
		}
		return {
			body:
				pathname === `/v1/vaults/${vault.id}`
					? method === "GET"
						? vault
						: { id: vault.id, type: "vault_deleted" }
					: {
							data: pathname.endsWith("/credentials") ? [credential] : [],
							next_page: null,
						},
		}
	})
	return mountRoute(`/vaults/${vault.id}`).then((page) => ({ page, sent }))
}
const last = (container: HTMLElement, name: string) => {
	const found = [...container.querySelectorAll("button")].findLast(
		({ textContent }) => textContent === name,
	)
	if (found === undefined) {
		throw new Error(`No button "${name}"`)
	}
	return found
}

afterEach(() => vi.unstubAllGlobals())

it("says which automations lose a vault before it is archived, over every page of them", async () => {
	const { page } = await open((cursor) => ({
		body:
			cursor === null
				? {
						data: [
							automation("auto_1", mounted),
							automation("auto_2", {}),
							automation("auto_3", inStep),
							automation("auto_4", mounted),
						],
						next_page: "more",
					}
				: {
						data: ["auto_5", "auto_6", "auto_7"].map((id) => automation(id, mounted)),
						next_page: null,
					},
	}))
	try {
		await page.findByText("Registry", {}, { timeout: 10_000 })
		await click(last(page.container, "Archive"))
		await page.findByText(
			/6 live Automations use this vault\. Their next runs will fail until you choose another vault there and resume them/u,
		)
		const links = [...page.container.querySelectorAll('a[href^="/automations/auto_"]')]
		expect(links.map((link) => link.getAttribute("href"))).toEqual(
			["auto_1", "auto_3", "auto_4", "auto_5", "auto_6"].map((id) => `/automations/${id}`),
		)
		expect(page.container.textContent).toContain("and 1 more")
		expect(page.container.textContent).toContain(
			"erased and cannot be brought back. Sessions that use the vault lose them too.",
		)
		await click(await page.findByText("Report auto_3"))
		await waitFor(() => expect(page.location().url).toBe("/automations/auto_3"))
	} finally {
		await page.unmount()
	}
})

it("lets a vault be deleted at once, also when its automations cannot be read", async () => {
	const { page, sent } = await open(() => ({
		status: 503,
		body: { error: { message: "Unavailable." } },
	}))
	try {
		await page.findByText("Registry", {}, { timeout: 10_000 })
		await click(last(page.container, "Delete"))
		await page.findByText(/Could not check which Automations use this vault/u)
		await click(button(page.container, "Delete vault"))
		await waitFor(() =>
			expect(sent.some(({ method, path }) => method === "DELETE" && path.endsWith(vault.id))).toBe(
				true,
			),
		)
	} finally {
		await page.unmount()
	}
})

it("warns before one credential is archived", async () => {
	const { page } = await open(() => ({
		body: { data: [automation("auto_1", mounted)], next_page: null },
	}))
	try {
		await page.findByText("Registry", {}, { timeout: 10_000 })
		await click(button(page.container, "Archive"))
		await page.findByText(
			/1 live Automation uses this vault\. Runs that need this credential will fail/u,
		)
		await click(await page.findByText("Report auto_1"))
		await waitFor(() => expect(page.location().url).toBe("/automations/auto_1"))
	} finally {
		await page.unmount()
	}
})

it("warns before archiving when a blank cursor interrupts the Automation list", async () => {
	let reads = 0
	const { page } = await open(() => ({
		body: { data: [], next_page: ++reads === 1 ? " " : null },
	}))
	try {
		await page.findByText("Registry", {}, { timeout: 10_000 })
		await click(last(page.container, "Archive"))
		await page.findByText(/Could not check which Automations use this vault/u)
		expect(reads).toBe(1)
	} finally {
		await page.unmount()
	}
})
