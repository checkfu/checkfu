// @vitest-environment happy-dom
import { pickWhileUploading } from "./saved-file-upload.ts"
import { fireEvent, waitFor, within } from "@testing-library/dom"
// The native browser journey covers cold loading; this suite drives editor behavior.
import type { UpdateAutomationBody } from "@checkfu/sdk/Api"
import { strFromU8, unzipSync } from "fflate"
import { parseProjectDocument } from "@checkfu/authoring/document"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { afterEach, expect, it, vi } from "vitest"
import {
	DASHBOARD_SCOPE_CHANGED,
	DASHBOARD_SCOPE_HEADER,
	DASHBOARD_SCOPE_REQUEST,
} from "../session-scope.ts"
import { DASHBOARD_KEY_HEADER } from "../tab-key.ts"
import { visitWithKey } from "../src/signed-in-key.ts"
import { agentWrites, automationWrites, environmentWrites } from "../src/resource-writes-api.ts"
import type { JsonAutomationRun } from "../src/api.ts"
import { BrowserHost } from "effect/ui/html"
import { Automation } from "../src/pages/Automation.ts"
import { readCatalogPage } from "../src/effect-ui/catalog-queries.ts"
import { NewAutomation } from "../src/pages/NewAutomation.ts"
import {
	button,
	choose,
	click,
	flush,
	mountRoute,
	mountView,
	refreshFromVisibility,
	settle,
	stubApi,
	submit,
	type,
	signedInKey,
} from "./native-dom.ts"

const noResults = {
	runs: 0,
	completed: 0,
	completion_95: null,
	p50_duration_ms: null,
	cost_micro_usd: 0,
	unpriced_requests: 0,
}

const schedule = { type: "cron" as const, expression: "0 9 * * *", timezone: "UTC" }

const automation = {
	id: "auto_1",
	type: "automation",
	metadata: {},
	start: "agent",
	nodes: { agent: { type: "agent" } },
	name: "Morning report",
	description: null,
	agent: { id: "agent_1", version: 2 },
	environment_id: "env_1",
	initial_events: [
		{ type: "user.message", content: [{ type: "text", text: "Write the report." }] },
	],
	schedule,
	status: "active",
	pause_reason: null,
	resources: [],
	vault_ids: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	custom_tools: "refuse" as const,
	approvals: "refuse" as const,
	run_count: 0,
	revision: 1,
	upcoming_runs_at: [],
	last_run_at: null,
	created_at: "2026-01-05T12:00:00.000Z",
	updated_at: "2026-01-05T12:00:00.000Z",
	archived_at: null,
} satisfies JsonAutomation

const endpoint = "/v1/automations/auto_1"
const scopeFixture = {
	status: 204,
	headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-owner-scope" },
	body: null,
}
const emptyPage = { data: [], next_page: null }
const conflict = {
	status: 409,
	body: { error: { type: "conflict_error", message: "The automation changed." } },
}

const mountInventory = mountRoute

const openAutomation = async (id = automation.id) => {
	const page = await mountView("/automations/" + id, (container) =>
		BrowserHost.mountEffect(Automation, { id }, container),
	)
	await waitFor(() =>
		expect(page.container.querySelector("h1")?.textContent).not.toMatch(/^Automation$/u),
	)
	return page
}

const startAutomation = () =>
	mountView("/automations/new", (container) =>
		BrowserHost.mountEffect(NewAutomation, {}, container),
	)

it("links a follow-up Automation to its creating Session", async () => {
	stubApi(({ path }) => ({
		body: path === endpoint ? { ...automation, creator_session_id: "sesn_origin" } : emptyPage,
	}))
	const page = await openAutomation()
	try {
		const configuration = await page.findByRole("region", { name: "Automation configuration" })
		const creator = await within(configuration).findByRole("link", { name: "Session" })
		expect(creator.getAttribute("href")).toBe("/sessions/sesn_origin")
	} finally {
		await page.unmount()
	}
})

it("leads from the list to the last run of an Automation when it failed", async () => {
	const lastRun = (outcome: string) => ({
		id: "arun_auto_1_7",
		run: 7,
		outcome,
		ended_at: "2026-01-06T09:00:00.000Z",
	})
	stubApi(({ path }) =>
		path.startsWith("/v1/automations?")
			? {
					body: {
						data: [
							{ ...automation, last_run: lastRun("failed") },
							{
								...automation,
								id: "auto_2",
								name: "Weekly review",
								last_run: lastRun("succeeded"),
							},
							{ ...automation, id: "auto_3", name: "Never run" },
						],
						next_page: null,
					},
				}
			: scopeFixture,
	)
	const page = await mountInventory("/automations")
	try {
		const failed = await page.findByRole("link", { name: "Last run failed" })
		expect(failed.getAttribute("href")).toBe("/automations/auto_1/runs/7")
		expect(failed.closest("tr")?.textContent).toContain("Morning report")
	} finally {
		await page.unmount()
	}
})

it("continues through sparse Automation inventory pages to the scheduled row", async () => {
	const next = "cursor with /+"
	const last = "older cursor"
	const reads: Array<string | null> = []
	stubApi(({ path }) => {
		const url = new URL(path, "http://dashboard.test")
		if (url.pathname === "/auth/session") {
			return { body: { authenticated: true } }
		}
		if (url.pathname !== "/v1/automations") {
			return { status: 404, body: { error: { message: "Missing." } } }
		}
		const page = url.searchParams.get("page")
		reads.push(page)
		return {
			body:
				page === last
					? { data: [automation], next_page: null }
					: { data: [], next_page: page === next ? last : next },
		}
	})
	const page = await mountInventory("/automations")
	try {
		await page.findByText("No automations on this page.")
		for (const token of [next, last]) {
			fireEvent.click(await page.findByRole("link", { name: "Older" }))
			await waitFor(() => expect(reads.at(-1)).toBe(token))
			if (token === next) {
				await page.findByRole("link", { name: "Newest" })
			}
		}
		const row = await page.findByRole("link", { name: automation.name })
		const target = new URL(row.getAttribute("href") ?? "", "http://dashboard.test")
		expect(target.pathname).toBe("/automations/auto_1")
		expect(target.searchParams.get("from")).toBe(
			`/automations?${new URLSearchParams({ page: last })}`,
		)
		expect(page.queryByText("No active automations.")).toBeNull()
		expect(reads).toEqual([null, next, last])
	} finally {
		await page.unmount()
	}
})

it("shares the same date formatters across a fetched Automation page", async () => {
	const data = Array.from({ length: 100 }, (_, index) => ({
		...automation,
		id: `auto_${index + 1}`,
		upcoming_runs_at: [new Date(Date.UTC(2027, 0, 1, 9, index)).toISOString()],
	}))
	stubApi(() => ({ body: { data, next_page: null } }))
	const DateTimeFormat = Intl.DateTimeFormat
	function measuredDateTimeFormat(...args: Parameters<typeof DateTimeFormat>) {
		return new DateTimeFormat(...args)
	}
	const constructors = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(measuredDateTimeFormat)
	try {
		const page = await readCatalogPage("automations", undefined, new AbortController().signal)
		expect(page.rows).toHaveLength(100)
		expect(page.rows[99]?.cells[2]).toMatchObject({
			_tag: "Text",
			value: expect.stringContaining("10:39"),
		})
		expect(constructors).toHaveBeenCalledTimes(2)
	} finally {
		constructors.mockRestore()
	}
})

it.each([false, true])(
	"distinguishes an empty starting inventory from an empty final page (%s)",
	async (paged) => {
		stubApi(() => ({ body: emptyPage }))
		const page = await mountInventory(paged ? "/automations?page=older" : "/automations")
		try {
			await page.findByText(paged ? "No automations on this page." : "No active automations.")
			expect(page.queryByRole("link", { name: "Newest" }) !== null).toBe(paged)
			expect(page.queryByRole("link", { name: "Older" })).toBeNull()
		} finally {
			await page.unmount()
		}
	},
)

const field = (container: HTMLElement, label: string): HTMLInputElement => {
	const found = [...container.querySelectorAll("label")].find(
		(element) => element.textContent === label,
	)?.control
	if (found?.tagName !== "INPUT") {
		throw new Error("Missing automation field " + label)
	}
	return found as HTMLInputElement
}

const agentFixture = {
	type: "agent",
	id: "agent_1",
	name: "Reporter",
	model: { id: "model" },
	system: null,
	description: null,
	mcp_servers: [],
	skills: [],
	subagents: null,
	tools: [],
	created_at: automation.created_at,
	updated_at: automation.updated_at,
	archived_at: null,
}

const editor = async ({
	initial = automation,
	lagOnConflict = false,
	openEditor = true,
	latestAgentVersion = automation.agent.version,
	agentArchived = false,
	experiment,
	paginateChoices = false,
	omitRevision,
	beforeWrite,
}: {
	readonly initial?: JsonAutomation
	readonly lagOnConflict?: boolean
	readonly openEditor?: boolean
	readonly latestAgentVersion?: number
	readonly agentArchived?: boolean
	readonly experiment?: { readonly baseline: number; readonly candidate: number }
	readonly paginateChoices?: boolean
	readonly omitRevision?: "opening" | "refresh"
	readonly beforeWrite?: (
		advance: (fields: Partial<JsonAutomation>) => void,
	) => ReturnType<Parameters<typeof stubApi>[0]> | void
} = {}) => {
	let current = initial
	let previous: JsonAutomation | undefined
	let delayedConflict = false
	const advance = (fields: Partial<JsonAutomation>) => {
		current = { ...current, ...fields, revision: current.revision + 1 }
	}
	const sent = stubApi((request) => {
		if (request.path === "/auth/session") {
			expect(request.headers.get(DASHBOARD_SCOPE_HEADER)).toBe(DASHBOARD_SCOPE_REQUEST)
			return scopeFixture
		}
		if (request.path === `${endpoint}/run` && request.method === "POST") {
			return {
				status: 409,
				body: { error: { type: "conflict_error", message: "Run could not start." } },
			}
		}
		if (request.path === endpoint && request.method === "POST") {
			const response = beforeWrite?.(advance)
			if (response !== undefined) {
				return response
			}
			const body = request.body as UpdateAutomationBody
			if (body.revision !== current.revision) {
				if (lagOnConflict && !delayedConflict) {
					previous = initial
					delayedConflict = true
				}
				return conflict
			}
			advance({
				agent:
					typeof body.agent === "object" &&
					body.agent !== null &&
					body.agent.id === current.agent?.id
						? { id: body.agent.id, version: body.agent.version ?? latestAgentVersion }
						: current.agent,
				name: body.name ?? current.name,
				schedule:
					body.schedule === undefined
						? current.schedule
						: body.schedule === null
							? null
							: body.schedule.type === "once"
								? body.schedule
								: {
										...(current.schedule?.type === "cron" ? current.schedule : schedule),
										...body.schedule,
									},
			})
			return { body: current }
		}
		if (request.path === endpoint) {
			const body = previous ?? current
			previous = undefined
			if (omitRevision === "opening" || (omitRevision === "refresh" && current.revision > 1)) {
				const { revision: _revision, ...revisionless } = body
				return { body: revisionless }
			}
			return { body }
		}
		if (request.path === "/v1/agents/agent_1/experiment") {
			return experiment === undefined
				? { status: 404, body: { error: { type: "not_found_error", message: "Not found." } } }
				: {
						body: {
							id: "exp_1",
							state: "running",
							share: 50,
							confirmation: "confirm_1",
							baseline: { ...noResults, version: experiment.baseline },
							candidate: { ...noResults, version: experiment.candidate },
						},
					}
		}
		if (request.path.split("?")[0] === "/v1/agents/agent_1") {
			const requested = new URL(request.path, "https://app.test").searchParams.get("version")
			return {
				body: {
					...agentFixture,
					version: requested === null ? latestAgentVersion : Number(requested),
					archived_at: agentArchived ? automation.created_at : null,
				},
			}
		}
		if (request.path.startsWith("/v1/agents?")) {
			if (paginateChoices && !request.path.includes("page=next")) {
				return {
					body: {
						data: [
							{
								id: "agent_peer",
								name: "Reporter",
								version: initial.agent?.version ?? latestAgentVersion,
								archived_at: null,
								model: { id: "model" },
							},
						],
						next_page: "next",
					},
				}
			}
			return {
				body: {
					...emptyPage,
					data: [
						{
							id: "agent_1",
							name: "Reporter",
							version: latestAgentVersion,
							archived_at: null,
							model: { id: "model" },
						},
					],
				},
			}
		}
		const environmentId = /^\/v1\/environments\/(env_1|env_peer)$/u.exec(request.path)?.[1]
		if (environmentId !== undefined) {
			return { body: { id: environmentId, name: "Cloud", version: 1, archived_at: null } }
		}
		if (request.path.startsWith("/v1/environments?")) {
			if (paginateChoices) {
				return request.path.includes("page=next")
					? {
							body: {
								...emptyPage,
								data: [{ id: "env_1", name: "Cloud", version: 1, archived_at: null }],
							},
						}
					: {
							body: {
								data: [{ id: "env_peer", name: "Cloud", version: 1, archived_at: null }],
								next_page: "next",
							},
						}
			}
			return {
				body: {
					...emptyPage,
					data: [{ id: "env_1", name: "Cloud", version: 1, archived_at: null }],
				},
			}
		}
		return { body: emptyPage }
	})
	const page = await openAutomation()
	await waitFor(() => expect(button(page.container, "Edit")).toBeTruthy())
	if (openEditor) {
		await click(button(page.container, "Edit"))
		await waitFor(() => expect(page.container.querySelector("form")).not.toBeNull(), {
			timeout: 5000,
		})
	}
	return {
		...page,
		advance,
		current: () => current,
		writes: () =>
			sent.flatMap(({ method, path, body }) =>
				method === "POST" && path === endpoint ? [body] : [],
			),
		archiveRequests: () => sent.filter(({ path }) => path.startsWith(`${endpoint}/archive`)),
	}
}

it.each([
	["30  17 * * 1,3", "17:30", "30 17 * * 1-5"],
	["30 17 * * 1", "17:30", "30 17 * * 1-5"],
	["0 0 15 JAN *", "00:00", "0 0 * * 1-5"],
	["30-30 17,17 * * MON,WED", "17:30", "30 17 * * 1-5"],
	["59/59 17-18/2 * * 1,3", "17:59", "59 17 * * 1-5"],
	["30 9,17 * * 1,3", "09:00", "0 9 * * 1-5"],
	["30 17/6 * * 1,3", "09:00", "0 9 * * 1-5"],
	["15 30 17 * * 1,3", "09:00", "0 9 * * 1-5"],
])("uses %s to set the repeat preset at %s when editing", async (expression, time, expected) => {
	const timezone = "America/Los_Angeles"
	const page = await editor({
		initial: { ...automation, schedule: { ...schedule, expression, timezone } },
	})
	try {
		const repeat = await within(page.container).findByRole<HTMLSelectElement>("combobox", {
			name: "Repeat",
		})
		expect(field(page.container, "Schedule").value).toBe(expression)
		expect(page.writes()).toEqual([])
		await choose(repeat, "1-5")
		expect(field(page.container, "Local time").value).toBe(time)
		expect(field(page.container, "Schedule").value).toBe(expected)
		expect(field(page.container, "Timezone").value).toBe(timezone)
		await submit(page.container.querySelector("form"))
		await waitFor(() =>
			expect(page.writes()).toEqual([{ revision: 1, schedule: { expression: expected } }]),
		)
		expect(page.current().schedule).toEqual({ ...schedule, expression: expected, timezone })
	} finally {
		await page.unmount()
	}
})

it("preserves the local clock when choosing a repeat preset during creation", async () => {
	const timezone = "America/Los_Angeles"
	const expected = { ...schedule, expression: "30 17 * * 1-5", timezone }
	const agent = {
		id: "agent_1",
		name: "Reporter",
		version: 2,
		archived_at: null,
		model: { id: "model" },
		mcp_servers: [],
		skills: [],
		subagents: null,
		tools: [],
	}
	const environment = { id: "env_1", name: "Cloud", version: 1, archived_at: null }
	const sent = stubApi(({ path, method }) => {
		const pathname = path.split("?")[0]
		switch (pathname) {
			case "/auth/session":
				return scopeFixture
			case "/v1/agents":
				return { body: { ...emptyPage, data: [agent] } }
			case "/v1/agents/agent_1":
				return { body: agent }
			case "/v1/environments":
				return { body: { ...emptyPage, data: [environment] } }
			case "/v1/environments/env_1":
				return { body: environment }
			case "/v1/automations":
				if (method === "POST") {
					return { body: { ...automation, schedule: expected } }
				}
				return { body: emptyPage }
			default:
				return { body: emptyPage }
		}
	})
	const page = await startAutomation()
	try {
		const screen = within(page.container)
		for (const [label, id] of [
			["Agent", agent.id],
			["Environment", environment.id],
		] as const) {
			const picker = await screen.findByRole<HTMLSelectElement>("combobox", { name: label })
			await waitFor(() => expect(picker.querySelector(`option[value="${id}"]`)).not.toBeNull())
			await choose(picker, id)
		}
		await type(field(page.container, "Name"), "Report")
		await type(
			screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" }),
			"Write the report.",
		)
		await click(button(page.container, "On a schedule"))
		await type(field(page.container, "Schedule"), "30 17 * * 1,3")
		const repeat = await screen.findByRole<HTMLSelectElement>("combobox", { name: "Repeat" })
		await screen.findByRole("textbox", { name: "Timezone" })
		await type(field(page.container, "Timezone"), timezone)
		await choose(repeat, "1-5")
		expect(field(page.container, "Local time").value).toBe("17:30")
		expect(field(page.container, "Schedule").value).toBe(expected.expression)
		await submit(page.container.querySelector("form"))
		await waitFor(() =>
			expect(sent.filter(({ method }) => method === "POST").map(({ body }) => body)).toEqual([
				expect.objectContaining({ schedule: expected }),
			]),
		)
	} finally {
		await page.unmount()
	}
})

it("keeps a pull request's checkout options when making the repository read-only", async () => {
	const repository = {
		type: "github_repository",
		url: "https://github.com/acme/api",
		checkout: { type: "pull_request", number: 12 },
		depth: 3,
		sparse_paths: ["packages/api"],
	} as const
	const page = await editor({ initial: { ...automation, resources: [repository] } })
	try {
		const readOnly = await within(page.container).findByRole("checkbox", { name: "Read-only" })
		await click(readOnly)
		await waitFor(() => expect(button(page.container, "Save").disabled).toBe(false))
		await submit(page.container.querySelector("form"))
		await waitFor(() => expect(page.writes()).toHaveLength(1))
		expect(page.writes()).toEqual([
			expect.objectContaining({ resources: [{ ...repository, access: "read_only" }] }),
		])
	} finally {
		await page.unmount()
	}
})

it.each([false, true])(
	"keeps an Automation upload blocking after picking a saved File (failed %s)",
	async (failed) => {
		const page = await editor()
		try {
			await pickWhileUploading(page.container, "Save", failed, page.writes)
		} finally {
			await page.unmount()
		}
	},
)

it("preserves both Automation upload IDs while correcting overlapping paths", async () => {
	const page = await editor()
	const fetch = globalThis.fetch
	const ids = ["file_one", "file_two"]
	let uploads = 0
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		if (typeof input === "string" && input.startsWith("/v1/files?")) {
			return Response.json({ id: ids[uploads++], filename: "report.csv" }, { status: 201 })
		}
		if (typeof input === "string" && ids.some((id) => input === `/v1/files/${id}`)) {
			return Response.json({ type: "file", id: input.split("/").at(-1), filename: "report.csv" })
		}
		return fetch(input, init)
	})
	try {
		const screen = within(page.container)
		const loaded = { timeout: 8000 }
		for (const [index, id] of ids.entries()) {
			const input = await waitFor(() => {
				const field = page.container.querySelector<HTMLInputElement>('input[type="file"]')
				if (field === null || field.disabled) {
					throw new Error(`The file picker is not ready for ${id}.`)
				}
				return field
			}, loaded)
			await flush(async () =>
				fireEvent.change(input, { target: { files: [new File([id], "report.csv")] } }),
			)
			await waitFor(() => expect(uploads).toBe(index + 1), loaded)
			await waitFor(
				() =>
					expect(screen.getAllByRole("textbox", { name: "File mount path" })).toHaveLength(
						index + 1,
					),
				loaded,
			)
		}
		await waitFor(() =>
			expect(screen.getAllByRole("textbox", { name: "File mount path" })).toHaveLength(2),
		)
		const paths = screen.getAllByRole<HTMLInputElement>("textbox", { name: "File mount path" })
		await waitFor(() =>
			expect(paths.map((input) => input.getAttribute("aria-invalid"))).toEqual(["true", "true"]),
		)
		await type(paths[1]!, "report.csv/weekly")
		expect(paths.map((input) => input.getAttribute("aria-invalid"))).toEqual(["true", "true"])
		await submit(page.container.querySelector("form"))
		expect(page.writes()).toEqual([])
		await type(paths[0]!, "q1/report.csv")
		await type(paths[1]!, "q2/report.csv")
		await waitFor(() => expect(button(page.container, "Save").disabled).toBe(false))
		await submit(page.container.querySelector("form"))
		await waitFor(() => expect(page.writes()).toHaveLength(1))
		expect(page.writes()).toEqual([
			expect.objectContaining({
				resources: [
					{ type: "file", file_id: ids[0], mount_path: "q1/report.csv" },
					{ type: "file", file_id: ids[1], mount_path: "q2/report.csv" },
				],
			}),
		])
		expect(uploads).toBe(2)
	} finally {
		await page.unmount()
	}
})

it("preserves profile selection when reviewing an Environment change across a conflict", async () => {
	const initial = { ...automation, agent: { ...automation.agent, profile: "stable" } }
	const page = await editor({ initial, paginateChoices: true, latestAgentVersion: 3 })
	try {
		const screen = within(page.container)
		const environments = screen.getByRole<HTMLSelectElement>("combobox", { name: "Environment" })
		await click(await screen.findByRole("button", { name: "Load more agents" }))
		await click(await screen.findByRole("button", { name: "Load more environments" }))
		const peer = await within(environments).findByRole<HTMLOptionElement>("option", {
			name: "Cloud · env_peer",
		})
		fireEvent.change(environments, { target: { value: peer.value } })
		await settle()
		await waitFor(() => expect(button(page.container, "Save").disabled).toBe(false))
		page.advance({ agent: { ...automation.agent, profile: "preview" } })
		await submit(page.container.querySelector("form"))
		await waitFor(() =>
			expect(page.writes()).toEqual([
				{ revision: 1, environment_id: "env_peer" },
				{ revision: 2, environment_id: "env_peer" },
			]),
		)
		expect(page.current().agent?.profile).toBe("preview")
	} finally {
		await page.unmount()
	}
})

it("keeps the saved Agent pin and stable selection when namesakes load during editing", async () => {
	const page = await editor({ paginateChoices: true, latestAgentVersion: 3 })
	try {
		const screen = within(page.container)
		const agents = screen.getByRole<HTMLSelectElement>("combobox", { name: "Agent" })
		const environments = screen.getByRole<HTMLSelectElement>("combobox", { name: "Environment" })
		expect(agents.value).toBe(automation.agent.id)
		expect(environments.value).toBe(automation.environment_id)
		const pinnedLabel = "Reporter v2 (model) · agent_1"
		await waitFor(() => expect(agents.selectedOptions[0]?.textContent).toBe(pinnedLabel))
		await click(await screen.findByRole("button", { name: "Load more agents" }))
		await click(await screen.findByRole("button", { name: "Load more environments" }))
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: "Load more agents" })).toBeNull(),
		)
		expect(agents.selectedOptions[0]?.textContent).toBe(pinnedLabel)
		expect(agents.value).toBe(automation.agent.id)
		expect(environments.value).toBe(automation.environment_id)
		const peer = await within(environments).findByRole<HTMLOptionElement>("option", {
			name: "Cloud · env_peer",
		})
		expect(page.writes()).toEqual([])
		expect(environments.value).toBe(automation.environment_id)
		expect(environments.selectedOptions[0]?.textContent).toBe("Cloud · env_1")
		fireEvent.change(environments, { target: { value: peer.value } })
		await type(field(page.container, "Name"), "Updated report")
		await waitFor(() => expect(button(page.container, "Save").disabled).toBe(false))
		await submit(page.container.querySelector("form"))
		await waitFor(() => expect(page.writes()).toHaveLength(1))
		expect(page.writes()).toEqual([
			{ revision: 1, name: "Updated report", environment_id: "env_peer" },
		])
		expect(page.current().agent).toEqual(automation.agent)
	} finally {
		await page.unmount()
	}
})

it("creates an Automation with the selected namesake Agent revision and Environment ID", async () => {
	const sent = stubApi(({ method, path }) => {
		if (path === "/auth/session") {
			return scopeFixture
		}
		if (method === "POST") {
			return { status: 201, body: automation }
		}
		if (path === endpoint) {
			return { body: automation }
		}
		if (path === "/v1/agents/agent_peer") {
			return {
				body: {
					type: "agent",
					id: "agent_peer",
					version: 12,
					name: "Reporter",
					model: { id: "model" },
					system: null,
					description: null,
					mcp_servers: [],
					skills: [],
					subagents: null,
					tools: [],
					created_at: automation.created_at,
					updated_at: automation.updated_at,
					archived_at: null,
				},
			}
		}
		if (path === "/v1/environments/env_peer") {
			return { body: { id: "env_peer", name: "Cloud", version: 1, archived_at: null } }
		}
		if (path.startsWith("/v1/agents?")) {
			return {
				body: {
					...emptyPage,
					data: ["agent_1", "agent_peer"].map((id) => ({
						id,
						name: "Reporter",
						version: 1,
						archived_at: null,
						model: { id: "model" },
					})),
				},
			}
		}
		return {
			body: {
				...emptyPage,
				data: ["env_1", "env_peer"].map((id) => ({
					id,
					name: "Cloud",
					version: 1,
					archived_at: null,
				})),
			},
		}
	})
	const page = await startAutomation()
	try {
		await waitFor(() => expect(page.container.querySelector("form")).not.toBeNull())
		const screen = within(page.container)
		for (const [name, label] of [
			["Agent", "Reporter v1 (model) · agent_peer"],
			["Environment", "Cloud · env_peer"],
		] as const) {
			const picker = screen.getByRole("combobox", { name })
			const option = await within(picker).findByRole<HTMLOptionElement>("option", { name: label })
			fireEvent.change(picker, { target: { value: option.value } })
		}
		await type(field(page.container, "Name"), "Namesake report")
		await type(
			screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" }),
			"Run the report.",
		)
		await waitFor(() => expect(screen.getByText("Runs use agent v12.")).toBeTruthy())
		await waitFor(() => expect(button(page.container, "Create automation").disabled).toBe(false))
		await submit(page.container.querySelector("form"))
		await waitFor(() => expect(page.location().url).toBe(`/automations/${automation.id}`))
		expect(sent.filter(({ method }) => method === "POST").map(({ body }) => body)).toEqual([
			expect.objectContaining({
				agent: { type: "agent", id: "agent_peer", version: 12 },
				environment_id: "env_peer",
			}),
		])
		expect(
			sent
				.find(({ method, path }) => method === "POST" && path === "/v1/automations")
				?.headers.get(DASHBOARD_SCOPE_HEADER),
		).toBe("fixture-owner-scope")
	} finally {
		await page.unmount()
	}
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
	sessionStorage.clear()
	document.body.innerHTML = ""
})

it("opens the Artifact manifest declared by a saved Automation instead of the owner's head", async () => {
	const rendered = { timeout: 8000 }
	const pin = { type: "artifact", artifact_id: "art_report", version: 3 } as const
	const configured: JsonAutomation = {
		...automation,
		resources: [
			pin,
			{ type: "skill", artifact_id: "art_report", version: 2 },
			{ type: "artifact", artifact_id: "art_floating" },
		],
	}
	const file = (path: string) => ({
		path,
		sha256: "a".repeat(64),
		content_type: "text/plain",
		size: 4,
	})
	const owner = (id: string) => ({
		type: "artifact",
		id,
		name: "Report",
		version: 4,
		made_from: null,
		file_count: 1,
		total_bytes: 4,
		files: [file("current-only.txt")],
		created_at: automation.created_at,
		updated_at: automation.updated_at,
	})
	const sent = stubApi(({ path }) => {
		if (path === "/auth/session") {
			return { body: { authenticated: true } }
		}
		if (path === endpoint) {
			return { body: configured }
		}
		if (path === "/v1/artifacts/art_report" || path === "/v1/artifacts/art_floating") {
			return { body: owner(path.split("/").at(-1) ?? "") }
		}
		if (path === "/v1/artifacts/art_report/versions/3") {
			return {
				body: {
					...owner("art_report"),
					type: "artifact_version",
					artifact_id: "art_report",
					version: 3,
					files: [file("pinned-only.txt")],
				},
			}
		}
		if (path === "/v1/artifacts/art_report/versions/2") {
			return { status: 404, body: { error: { message: "Historical manifest unavailable." } } }
		}
		return { body: emptyPage }
	})
	const page = await mountInventory("/automations/" + automation.id)
	const follow = async (href: string) => {
		await click(await page.findByText("Session inputs", undefined, rendered))
		const link = await waitFor(() => {
			const target = page.container.querySelector<HTMLAnchorElement>(
				`details[open] a[href="${href}"]`,
			)
			expect(target).not.toBeNull()
			return target!
		}, rendered)
		await click(link)
	}
	try {
		await follow("/artifacts/art_report?version=3")
		await page.findByText("pinned-only.txt", undefined, rendered)
		expect(page.queryByText("current-only.txt")).toBeNull()
		expect(page.location().url).toBe("/artifacts/art_report?version=3")
		expect(sent.some(({ path }) => path === "/v1/artifacts/art_report/versions/3")).toBe(true)

		await page.navigate("/automations/" + automation.id)
		await follow("/artifacts/art_floating")
		await page.findByText("current-only.txt", undefined, rendered)
		expect(page.queryByText("pinned-only.txt")).toBeNull()
		expect(page.location().url).toBe("/artifacts/art_floating")

		await page.navigate("/automations/" + automation.id)
		await follow("/artifacts/art_report?version=2")
		await page.findByText("Historical manifest unavailable.", undefined, rendered)
		expect(page.queryByText("current-only.txt")).toBeNull()
		expect(page.location().url).toBe("/artifacts/art_report?version=2")
	} finally {
		await page.unmount()
	}
}, 30_000)

it.each(["default", "configured", "archived"] as const)(
	"shows %s saved input settings and leaves them unqueried while closed",
	async (mode) => {
		const configured: JsonAutomation = {
			...automation,
			resources: [
				{ type: "artifact", artifact_id: "art_report", version: 3, mount_path: "report" },
				{ type: "skill", artifact_id: "art_skill", version: 2 },
				{ type: "artifact", artifact_id: "art_floating" },
				{ type: "memory_store", memory_store_id: "memstore_notes", access: "read_only" },
				{
					type: "github_repository",
					url: "https://github.com/example/fixture",
					checkout: { type: "branch", name: "release" },
					access: "read_only",
				},
			],
			vault_ids: ["vlt_reports"],
			mcp_server_credentials: [{ mcp_server_name: "docs", credential_id: "vcrd_docs" }],
			machine_credentials: [{ credential_id: "vcrd_fixture_machine_identifier", env: "GH_TOKEN" }],
			custom_tools: "wait",
		}
		const given: JsonAutomation =
			mode === "default"
				? automation
				: mode === "configured"
					? configured
					: { ...configured, status: "archived", archived_at: automation.created_at }
		const sent = stubApi(({ path }) => ({ body: path === endpoint ? given : emptyPage }))
		const page = await openAutomation()
		try {
			await settle()
			const before = sent.length
			const disclosure = page.container.querySelector("details")
			const summary = disclosure?.querySelector("summary")
			expect(summary?.textContent).toBe("Session inputs")
			expect(disclosure?.open).toBe(false)
			expect(sent.some(({ path }) => /^\/v1\/(?:artifacts|memory_stores)\//u.test(path))).toBe(
				false,
			)
			if (summary === null || summary === undefined) {
				throw new Error("The declared inputs have no disclosure control.")
			}
			await click(summary)
			await settle()
			expect(disclosure?.open).toBe(true)
			const text = disclosure?.textContent
			expect(text).toContain(
				mode === "archived"
					? "Inputs saved for this archived Automation."
					: "Each new run uses these settings.",
			)
			if (mode === "default") {
				expect(text).toContain("No explicit bindings")
				expect(text).toContain("Refuse tools that need an application response.")
				expect(sent).toHaveLength(before)
			} else {
				for (const detail of [
					"Artifact · pinned to v3 · report",
					"Skill · pinned to v2",
					"Artifact · current version when the run starts",
					"Memory store · read-only",
					"https://github.com/example/fixture · release · read-only",
					"vlt_reports",
					"docs · vcrd_docs",
					"vcrd_fixture_machine_identifier · $GH_TOKEN",
					"Wait for my application to respond.",
				]) {
					expect(text).toContain(detail)
				}
				for (const href of [
					"/artifacts/art_report?version=3",
					"/artifacts/art_skill?version=2",
					"/artifacts/art_floating",
					"/memory-stores/memstore_notes",
				]) {
					expect(disclosure?.querySelector(`a[href="${href}"]`)).not.toBeNull()
				}
			}
		} finally {
			await page.unmount()
		}
	},
	30_000,
)

it("keeps the declared Vault list current on refresh", async () => {
	let current = { ...automation, vault_ids: ["vlt_reports", "vlt_reports", "vlt_other"] }
	stubApi(({ path }) => ({ body: path === endpoint ? current : emptyPage }))
	const page = await openAutomation()
	try {
		await click(await page.findByText("Session inputs"))
		const declaredVaults = () =>
			[...page.container.querySelectorAll('details a[href^="/vaults/"]')].map(
				(entry) => entry.textContent,
			)
		await waitFor(() => expect(declaredVaults()).toEqual(["vlt_reports", "vlt_other"]))
		current = { ...current, vault_ids: ["vlt_other"] }
		await refreshFromVisibility()
		await waitFor(() => expect(declaredVaults()).toEqual(["vlt_other"]))
	} finally {
		await page.unmount()
	}
}, 30_000)

it("names the vault a paused automation lost and opens the form that sets another", async () => {
	const paused: JsonAutomation = {
		...automation,
		status: "paused",
		pause_reason: "resource_unavailable",
		vault_ids: ["vlt_kept", "vlt_reports", "vlt_gone"],
	}
	stubApi(({ path }) => {
		if (path === "/v1/vaults/vlt_gone") {
			return { status: 404, body: { error: { message: "Vault vlt_gone not found." } } }
		}
		if (path.startsWith("/v1/vaults/vlt_")) {
			const id = path.slice("/v1/vaults/".length)
			return {
				body: {
					id,
					type: "vault",
					metadata: {},
					display_name: id === "vlt_kept" ? "Kept" : "Report accounts",
					custody: { storing: 0, held: 0, erasing: 0 },
					created_at: automation.created_at,
					updated_at: automation.created_at,
					archived_at: id === "vlt_kept" ? null : automation.created_at,
				},
			}
		}
		if (path.split("?")[0] === "/v1/agents/agent_1") {
			return { body: { ...agentFixture, version: automation.agent.version } }
		}
		if (path === "/v1/environments/env_1") {
			return { body: { id: "env_1", name: "Cloud", version: 1, archived_at: null } }
		}
		return { body: path === endpoint ? paused : emptyPage }
	})
	const page = await openAutomation()
	try {
		const link = await page.findByRole("link", { name: "Report accounts" })
		expect(link.getAttribute("href")).toBe("/vaults/vlt_reports")
		const notice = link.closest("p")?.parentElement
		expect(notice?.textContent).toContain("Report accounts is archived")
		expect(notice?.textContent).toContain("vlt_gone is deleted")
		expect(notice?.textContent).not.toContain("Kept")
		await click(button(page.container, "Change vaults"))
		await waitFor(() => expect(page.container.querySelector("form")).not.toBeNull(), {
			timeout: 5000,
		})
		expect(page.queryByText("Change vaults")).toBeNull()
	} finally {
		await page.unmount()
	}
})

it("shows guidance for the recorded pause reason and follows the current server status", async () => {
	let current: JsonAutomation = {
		...automation,
		status: "paused",
		pause_reason: "schedule_exhausted",
	}
	const archivedStoreRun = {
		id: "arun_" + automation.id + "_1",
		type: "automation_run",
		automation_id: automation.id,
		run: 1,
		status: "failed",
		steps: [],
		trigger: { type: "schedule", scheduled_at: automation.created_at },
		agent: automation.agent,
		session_id: null,
		error: { type: "resource_unavailable", message: "Memory store mem_1 is archived." },
		created_at: automation.created_at,
	} satisfies JsonAutomationRun
	const sent = stubApi(({ method, path }) => {
		if (method === "POST" && path === endpoint + "/unpause") {
			current = { ...current, status: "active", pause_reason: null }
			return { body: current }
		}
		if (path.startsWith(endpoint + "/runs")) {
			return { body: { data: [archivedStoreRun], next_page: null } }
		}
		return { body: path === endpoint ? current : emptyPage }
	})
	const page = await openAutomation()
	try {
		const shows = (copy: string) =>
			waitFor(() => expect(page.container.textContent).toContain(copy))
		await shows("The schedule has no upcoming runs")
		const refresh = async (reason: string | null, status: JsonAutomation["status"] = "paused") => {
			current = { ...current, status, pause_reason: reason }
			await refreshFromVisibility()
		}
		for (const [reason, copy] of [
			["agent_unavailable", "The selected agent or version is unavailable"],
			["environment_unavailable", "The selected environment is unavailable"],
			["resource_unavailable", "An input required to start the session is unavailable"],
			["graph_unusable", "A step of the workflow leads to a step that does not exist"],
			["unrecognized_reason", "This automation is paused (unrecognized_reason)"],
			[null, "This automation is paused. Check its latest run"],
		] as const) {
			await refresh(reason)
			await shows(copy)
			expect(page.container.textContent).not.toContain("The schedule has no upcoming runs")
		}
		await shows(archivedStoreRun.error.message)
		await refresh("manual")
		await waitFor(() =>
			expect(page.container.textContent).not.toContain("This automation is paused."),
		)
		await refresh("schedule_exhausted", "archived")
		await waitFor(() =>
			expect(page.container.textContent).not.toContain("The schedule has no upcoming runs"),
		)
		await refresh("schedule_exhausted")
		await shows("The schedule has no upcoming runs")
		expect(sent.filter(({ method }) => method === "POST")).toEqual([])
		await click(button(page.container, "Resume"))
		await waitFor(() => expect(button(page.container, "Pause").disabled).toBe(false))
		await waitFor(() =>
			expect(page.container.textContent).not.toContain("The schedule has no upcoming runs"),
		)
		expect(sent.filter(({ method }) => method === "POST").map(({ path }) => path)).toEqual([
			endpoint + "/unpause",
		])
	} finally {
		await page.unmount()
	}
}, 30_000)

it("refuses invalid archive guards locally without sending any writes", async () => {
	const sent = stubApi(() => ({ body: automation }))
	for (const action of [agentWrites.archive, environmentWrites.archive, automationWrites.archive]) {
		for (const version of [0, -1, 1.5, Number.NaN, 1_000_000_000_000_000]) {
			await expect(action("resource_1", version)).rejects.toThrow("Reload before archiving.")
		}
	}
	expect(sent).toEqual([])
})

it("refuses to archive an automation when the API omits its revision", async () => {
	const page = await editor({ omitRevision: "opening", openEditor: false })
	try {
		await click(button(page.container, "Archive"))
		expect(page.container.textContent).toContain("Reload before archiving.")
		expect(page.archiveRequests()).toEqual([])
	} finally {
		await page.unmount()
	}
})

it("refuses to archive a changed automation until the operator sees its new revision", async () => {
	const archive = `${endpoint}/archive`
	let current: JsonAutomation = { ...automation, name: "Review the new schedule", revision: 2 }
	let updated = false
	const sent = stubApi(({ method, path }) => {
		if (method === "POST" && path.startsWith(archive)) {
			if (path !== `${archive}?revision=2`) {
				return conflict
			}
			current = { ...current, status: "archived", archived_at: automation.created_at }
			return { body: current }
		}
		return { body: path === endpoint ? (updated ? current : automation) : emptyPage }
	})
	const page = await openAutomation()
	try {
		const archives = () => sent.filter(({ method }) => method === "POST").map(({ path }) => path)
		await click(button(page.container, "Archive"))
		expect(archives()).toEqual([])
		updated = true
		await refreshFromVisibility()
		await waitFor(() => expect(page.container.textContent).toContain("Review the new schedule"))
		expect(page.container.textContent).toContain(`Archive ${automation.name} (revision 1)?`)
		await click(button(page.container, "Archive automation"))
		await waitFor(() =>
			expect(page.container.textContent).toContain("Review the latest revision before archiving."),
		)
		expect(archives()).toEqual([`${archive}?revision=1`])
		await click(button(page.container, "Archive"))
		await click(button(page.container, "Archive automation"))
		await page.findByText("Archived")
		await click(await page.findByText("Session inputs"))
		await page.findByText("Inputs saved for this archived Automation.")
		expect(archives()).toEqual([`${archive}?revision=1`, `${archive}?revision=2`])
	} finally {
		await page.unmount()
	}
})

it("names each history action by run and replays the selected run, but not for a viewer", async () => {
	const rows = [2, 1].map(
		(run) =>
			({
				id: "arun_auto_1_" + run,
				type: "automation_run",
				automation_id: automation.id,
				run,
				status: "started",
				steps: [],
				trigger: { type: "manual" },
				agent: automation.agent,
				session_id: "sess_auto_1_" + run,
				first_turn: {
					event_seq: 5,
					status: "failed",
					stop_reason: "budget_reached",
					updated_at: automation.created_at,
				},
				error: null,
				created_at: automation.created_at,
			}) satisfies JsonAutomationRun,
	)
	let role = "member"
	let roleReads = 0
	const sent = stubApi(({ method, path }) => {
		if (path === "/auth/session") {
			return scopeFixture
		}
		if (path === "/v1/auth/verify") {
			roleReads += 1
			return { body: { role } }
		}
		if (method === "POST") {
			return { status: 202, body: { id: "arun_auto_1_3", automation_id: automation.id, run: 3 } }
		}
		if (new URL(path, "https://app.test").pathname === endpoint + "/runs") {
			return { body: { data: rows, next_page: null } }
		}
		return { body: path === endpoint ? { ...automation, run_count: rows.length } : emptyPage }
	})
	const page = await openAutomation()
	try {
		await page.findByRole("link", { name: "#2" })
		for (const { run, session_id } of rows) {
			const link = page.getByRole("link", { name: "Open session for run #" + run })
			expect(link.getAttribute("href")).toContain("/sessions/" + session_id)
			expect(link.parentElement?.textContent).toContain("Model budget limit reached")
			expect(await page.findByRole("button", { name: "Rerun #" + run })).toBeDefined()
		}
		await click(page.getByRole("button", { name: "Rerun #1" }))
		await waitFor(() =>
			expect(sent.filter(({ method }) => method === "POST").map(({ path }) => path)).toEqual([
				"/v1/automation_runs/arun_auto_1_1/rerun?start=agent",
			]),
		)
	} finally {
		await page.unmount()
	}
	role = "viewer"
	const readsAsMember = roleReads
	const viewed = await openAutomation()
	try {
		await viewed.findByRole("link", { name: "Open session for run #2" })
		await waitFor(() => expect(roleReads).toBeGreaterThan(readsAsMember))
		await new Promise((resolve) => {
			setTimeout(resolve, 50)
		})
		expect(viewed.queryByRole("button", { name: "Rerun #2" })).toBeNull()
	} finally {
		await viewed.unmount()
	}
})

it("refreshes a queued run until its session link is available", async () => {
	const queued = {
		id: "arun_auto_1_1",
		type: "automation_run",
		automation_id: automation.id,
		run: 1,
		status: "queued",
		steps: [],
		trigger: { type: "manual" },
		agent: automation.agent,
		session_id: null,
		error: null,
		created_at: automation.created_at,
	} satisfies JsonAutomationRun
	let accepted = false
	let ready = false
	const sent = stubApi(({ method, path }) => {
		if (path === "/auth/session") {
			return scopeFixture
		}
		if (method === "POST" && path === endpoint + "/run") {
			accepted = true
			return {
				status: 202,
				body: { id: queued.id, automation_id: queued.automation_id, run: queued.run },
			}
		}
		if (path === endpoint + "/runs/1") {
			return { body: queued }
		}
		if (path.startsWith(endpoint + "/runs?") && accepted) {
			const run = ready ? { ...queued, status: "started", session_id: "sess_auto_1_1" } : queued
			return { body: { data: [run], next_page: null } }
		}
		return { body: path === endpoint ? automation : emptyPage }
	})
	const page = await openAutomation()
	try {
		await page.findByText("No runs yet.")
		await click(button(page.container, "Run now"))
		await page.findByRole("cell", { name: "Queued" })
		ready = true
		await waitFor(
			() => {
				const history = within(page.getByRole("region", { name: "Runs" }))
				const link = history.getByRole("link", { name: "Open session for run #1" })
				const url = new URL(link.getAttribute("href") ?? "", "https://app.test")
				expect(url.pathname).toBe("/sessions/sess_auto_1_1")
				expect(url.searchParams.get("from")).toBe(`/automations/${automation.id}/runs/1`)
			},
			{ timeout: 3000 },
		)
		expect(sent.filter(({ method }) => method === "POST").map(({ path }) => path)).toEqual([
			endpoint + "/run",
		])
	} finally {
		await page.unmount()
	}
})

it.each([
	{
		action: "Approve",
		endpoint: "approval",
		resolution: "approved",
		result: "Approve the follow-up",
	},
	{ action: "Cancel run", endpoint: "cancel", resolution: "cancelled", result: "Cancelled" },
])("refreshes run history after $action while the workflow continues", async (operation) => {
	const run = {
		id: "arun_auto_1_1",
		type: "automation_run",
		automation_id: automation.id,
		run: 1,
		steps: [],
		trigger: { type: "manual" },
		agent: automation.agent,
		session_id: null,
		error: null,
		created_at: automation.created_at,
	} as const
	const first = {
		node: "review",
		visit: 1,
		kind: "approval",
		expires_at: "2026-01-06T12:00:00.000Z",
		message: "Approve the request",
		absent_references: ["trigger.body.amount"],
	} as const
	let accepted = false
	let acceptedReads = 0
	let settled = false
	const access = Promise.withResolvers<void>()
	const sent = stubApi(({ method, path }) => {
		const { pathname } = new URL(path, "https://app.test")
		if (pathname === "/v1/auth/verify") {
			return access.promise.then(() => ({ body: { role: "member" } }))
		}
		if (
			method === "POST" &&
			pathname === "/v1/automation_runs/" + run.id + "/" + operation.endpoint
		) {
			accepted = true
			return { body: { run_id: run.id, resolution: operation.resolution } }
		}
		if (pathname === endpoint + "/runs") {
			const row: JsonAutomationRun =
				!accepted || acceptedReads++ === 0
					? { ...run, status: "waiting", wait: first }
					: !settled
						? { ...run, status: "running" }
						: operation.resolution === "cancelled"
							? { ...run, status: "cancelled" }
							: {
									...run,
									status: "waiting",
									wait: { ...first, visit: 2, message: operation.result },
								}
			return { body: { data: [row], next_page: null } }
		}
		return { body: pathname === endpoint ? automation : emptyPage }
	})
	const page = await openAutomation()
	try {
		await page.findByText(first.message)
		expect(page.getByText("No value for trigger.body.amount")).toBeDefined()
		expect(page.queryByRole("button", { name: "Decline run #1" })).toBeNull()
		access.resolve()
		expect(await page.findByRole("button", { name: "Decline run #1" })).toBeDefined()
		await click(
			page.getByRole("button", {
				name: operation.action === "Approve" ? "Approve run #1" : "Cancel run #1",
			}),
		)
		await page.findByRole("cell", { name: "Running" })
		expect(page.getByRole("button", { name: "Cancel run #1" })).toBeDefined()
		settled = true
		await waitFor(
			() => expect(page.container.querySelector("tbody")?.textContent).toContain(operation.result),
			{ timeout: 3000 },
		)
		expect(sent.filter(({ method }) => method === "POST")).toHaveLength(1)
	} finally {
		access.resolve()
		await page.unmount()
	}
})

it("leads from a run that waits in its branches to the run's page, where they are answered", async () => {
	const wait = {
		node: "review",
		kind: "approval",
		message: "Ship?",
		expires_at: "2026-01-06T12:00:00.000Z",
	} as const
	const row: JsonAutomationRun = {
		id: "arun_auto_1_1",
		type: "automation_run",
		automation_id: automation.id,
		run: 1,
		status: "waiting",
		steps: [],
		branch_waits: [
			{ ...wait, branch_id: "b1" },
			{ ...wait, branch_id: "b2" },
		],
		trigger: { type: "manual" },
		agent: automation.agent,
		session_id: null,
		error: null,
		created_at: automation.created_at,
	}
	stubApi(({ path }) => {
		const { pathname } = new URL(path, "https://app.test")
		return {
			body:
				pathname === endpoint + "/runs"
					? { data: [row], next_page: null }
					: pathname === endpoint
						? automation
						: emptyPage,
		}
	})
	const page = await openAutomation()
	try {
		const link = await page.findByRole("link", { name: "Waiting in 2 branches" })
		expect(link.getAttribute("href")).toBe(
			page.getByRole("link", { name: "#1" }).getAttribute("href"),
		)
	} finally {
		await page.unmount()
	}
})

it("reuses the manual run key after a lost reply and gives each later run its own key", async () => {
	const page = await editor({ openEditor: false })
	const firstReply = Promise.withResolvers<void>()
	const originalFetch = globalThis.fetch
	const posts: Array<{ path: string; key: string; scope: string | null }> = []
	const receipts = new Map<string, Map<string, number>>()
	vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
		if (path === "/auth/sign-in" && init.method === "POST") {
			return new Response(null, { status: 204, headers: signedInKey })
		}
		if (path.includes("/runs/")) {
			return Response.json({ error: { message: "History unavailable." } }, { status: 500 })
		}
		if (!path.endsWith("/run") || init.method !== "POST") {
			return originalFetch(path, init)
		}
		const headers = new Headers(init.headers)
		const key = headers.get("idempotency-key")
		if (key === null || key.length === 0) {
			throw new Error("The manual run request needs a key")
		}
		posts.push({ path, key, scope: headers.get(DASHBOARD_SCOPE_HEADER) })
		if (posts.length === 2) {
			return new Response(null, { status: 401 })
		}
		const byKey = receipts.get(path) ?? new Map<string, number>()
		const run = byKey.get(key) ?? byKey.size + 1
		byKey.set(key, run)
		receipts.set(path, byKey)
		if (posts.length === 1) {
			await firstReply.promise
			throw new TypeError("The reply was lost.")
		}
		return Response.json({ run, automation_id: path.split("/").at(-2) }, { status: 202 })
	})
	const runNow = () => button(page.container, "Run now")
	const retryRun = () => button(page.container, "Retry run")
	const startingRun = () => button(page.container, "Starting run…")
	try {
		await click(runNow())
		await waitFor(() => expect(posts).toHaveLength(1))
		expect(startingRun().disabled).toBe(true)
		await click(startingRun())
		expect(posts).toHaveLength(1)
		firstReply.resolve()
		await waitFor(() => expect(retryRun().disabled).toBe(false))
		await click(retryRun())
		const signIn = await page.findByLabelText("API key")
		if (signIn.tagName !== "INPUT") {
			throw new Error("Expected an API key input.")
		}
		expect(retryRun().disabled).toBe(true)
		expect(page.location().url).toBe(`/automations/${automation.id}`)
		expect(sessionStorage.length).toBe(0)
		expect(posts).toEqual([posts[0], posts[0]])
		expect(posts[0]?.scope).toBe("fixture-owner-scope")
		await type(signIn as HTMLInputElement, "fixture-key")
		await submit(signIn.closest("form"))
		await waitFor(() => expect(page.container.ownerDocument.activeElement).toBe(retryRun()))
		expect(posts).toEqual([posts[0], posts[0]])
		await click(retryRun())
		await waitFor(() => expect(page.container.textContent).toContain("Run #1 is queued"))
		expect(posts).toEqual([posts[0], posts[0], posts[0]])
		expect(receipts.get(`${endpoint}/run`)?.size).toBe(1)

		await click(runNow())
		await waitFor(() => expect(page.container.textContent).toContain("Run #2 is queued"))
		expect(posts[3]?.key).not.toBe(posts[0]?.key)
		expect(receipts.get(`${endpoint}/run`)?.size).toBe(2)
	} finally {
		firstReply.resolve()
		await page.unmount()
	}

	const another = { ...automation, id: "auto_2" }
	const run = globalThis.fetch
	const otherEndpoint = "/v1/automations/" + another.id
	vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
		path === otherEndpoint ? Promise.resolve(Response.json(another)) : run(path, init),
	)
	const opened = await openAutomation(another.id)
	try {
		await click(button(opened.container, "Run now"))
		await waitFor(() => expect(opened.container.textContent).toContain("Run #1 is queued"))
		expect(posts.at(-1)?.path).toBe("/v1/automations/auto_2/run")
		expect(new Set(posts.map(({ key }) => key)).size).toBe(3)
	} finally {
		await opened.unmount()
	}
})

it.each([false, true])(
	"requires discarding a run after the operator scope changes (lost reply %s)",
	async (lostReply) => {
		const page = await editor({ openEditor: false })
		const originalFetch = globalThis.fetch
		const posts: Array<string | null> = []
		const mismatch = lostReply ? 2 : 1
		vi.stubGlobal("fetch", (path: string, init: RequestInit = {}) => {
			if (path === `${endpoint}/runs/2`) {
				return Promise.resolve(new Response(null, { status: 404 }))
			}
			if (path !== `${endpoint}/run` || init.method !== "POST") {
				return originalFetch(path, init)
			}
			posts.push(new Headers(init.headers).get("idempotency-key"))
			if (lostReply && posts.length === 1) {
				return Promise.resolve(
					Response.json({ error: { message: "Reply unavailable." } }, { status: 503 }),
				)
			}
			if (posts.length === mismatch) {
				return Promise.resolve(
					Response.json({ error: { type: DASHBOARD_SCOPE_CHANGED } }, { status: 409 }),
				)
			}
			return Promise.resolve(
				Response.json({ run: 2, automation_id: automation.id }, { status: 202 }),
			)
		})
		try {
			await click(button(page.container, "Run now"))
			if (lostReply) {
				await page.findByText("Reply unavailable.")
				await click(button(page.container, "Retry run"))
			}
			await page.findByText(/Check Automations and their runs on the original deployment/)
			expect(button(page.container, "Retry run").disabled).toBe(true)
			expect(posts).toHaveLength(mismatch)
			expect(posts[0]).toEqual(expect.any(String))
			expect(posts.every((key) => key === posts[0])).toBe(true)
			await click(button(page.container, "Discard pending run"))
			expect(posts).toHaveLength(mismatch)
			await click(button(page.container, "Run now"))
			await page.findByText(/Run #2 is queued/)
			expect(posts[mismatch]).toEqual(expect.any(String))
			expect(posts[mismatch]).not.toBe(posts[0])
		} finally {
			await page.unmount()
		}
	},
)

it("replays an archived Automation's pending run and scopes its exact receipt read", async () => {
	const page = await editor({ openEditor: false })
	const originalFetch = globalThis.fetch
	const writes: Array<string | null> = []
	const reads: Array<string | null> = []
	const firstReply = Promise.withResolvers<void>()
	let allowReceipt = false
	const saved = {
		automation_id: automation.id,
		run: 3,
		status: "started",
		trigger: { type: "manual" },
		agent: automation.agent,
		created_at: automation.created_at,
		session_id: "sess_original",
		error: null,
	}
	vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
		const headers = new Headers(init.headers)
		if (path === `${endpoint}/run` && init.method === "POST") {
			writes.push(headers.get("idempotency-key"))
			if (writes.length === 1) {
				await firstReply.promise
				return new Response(null, { status: 503 })
			}
			return Response.json({ run: saved.run, automation_id: automation.id }, { status: 202 })
		}
		if (path === `${endpoint}/runs/${saved.run}`) {
			reads.push(headers.get(DASHBOARD_SCOPE_HEADER))
			return allowReceipt
				? Response.json(saved)
				: Response.json({ error: { message: "Receipt owner changed." } }, { status: 409 })
		}
		if (path.startsWith(`${endpoint}/runs?`)) {
			return Response.json({ data: [{ ...saved, session_id: "sess_unrelated" }], next_page: null })
		}
		return originalFetch(path, init)
	})
	try {
		await click(button(page.container, "Run now"))
		await waitFor(() => expect(writes).toHaveLength(1))
		page.advance({ status: "archived", archived_at: automation.created_at })
		firstReply.resolve()
		await page.findByText("Archived")
		await click(button(page.container, "Retry run"))
		await page.findByText("Receipt owner changed.")
		const latest = await page.findByRole("group", { name: "Latest requested run" })
		expect(within(latest).queryByRole("link", { name: "Open session" })).toBeNull()
		expect(writes).toEqual([expect.any(String), writes[0]])
		expect(reads).toContain("fixture-owner-scope")
		allowReceipt = true
		await click(button(page.container, "Refresh runs"))
		const sessionLink = await within(latest).findByRole("link", { name: "Open session" })
		expect(sessionLink.getAttribute("href")).toMatch(/^\/sessions\/sess_original\?/u)
		expect(reads.every((scope) => scope === "fixture-owner-scope")).toBe(true)
	} finally {
		firstReply.resolve()
		await page.unmount()
	}
})

it("uses ordinary sign-in when access expires before the first manual run request", async () => {
	const page = await editor({ openEditor: false })
	const originalFetch = globalThis.fetch
	const writes: Array<string> = []
	vi.stubGlobal("fetch", (path: string, init: RequestInit = {}) => {
		if (path === "/auth/session" && new Headers(init.headers).has(DASHBOARD_SCOPE_HEADER)) {
			return Promise.resolve(new Response(null, { status: 401 }))
		}
		if (path === `${endpoint}/run` && init.method === "POST") {
			writes.push(path)
		}
		return originalFetch(path, init)
	})
	try {
		await click(button(page.container, "Run now"))
		await waitFor(() => expect(page.location().url).toMatch(/^\/sign-in\?/u))
		expect(writes).toEqual([])
		expect(page.queryByText("Discard pending run")).toBeNull()
		expect(sessionStorage.length).toBe(0)
	} finally {
		await page.unmount()
	}
})

it("moves the automation to the displayed agent version", async () => {
	const page = await editor({ openEditor: false, latestAgentVersion: 3 })
	try {
		await waitFor(() => expect(button(page.container, "Use v3")).toBeTruthy())
		await click(button(page.container, "Use v3"))
		await waitFor(() => expect(page.container.textContent).toContain("pinned to v3"))
		expect(page.writes()).toEqual([
			{ revision: 1, agent: { type: "agent", id: "agent_1", version: 3 } },
		])
		expect(page.container.textContent).not.toContain("Use v3")
	} finally {
		await page.unmount()
	}
})

it.each([{ latestAgentVersion: 2 }, { latestAgentVersion: 3, agentArchived: true }])(
	"offers no repin action for an already current pin or an archived agent (%j)",
	async (agent) => {
		const page = await editor({ ...agent, openEditor: false })
		try {
			await settle()
			expect(page.container.textContent).toContain("pinned to v2")
			expect(page.container.textContent).not.toContain("Use v")
		} finally {
			await page.unmount()
		}
	},
)

it.each([
	{ baseline: 2, offered: false },
	{ baseline: 3, offered: true },
])(
	"offers the baseline of a running experiment and never its candidate (%j)",
	async ({ baseline, offered }) => {
		const page = await editor({
			openEditor: false,
			latestAgentVersion: 4,
			experiment: { baseline, candidate: 4 },
		})
		try {
			await settle()
			await waitFor(() =>
				expect(page.container.textContent?.includes("Use v3") ?? false).toBe(offered),
			)
			expect(page.container.textContent).not.toContain("Use v4")
		} finally {
			await page.unmount()
		}
	},
)

it("shows a revision conflict without resubmitting the repin", async () => {
	const page = await editor({ openEditor: false, latestAgentVersion: 3 })
	try {
		await waitFor(() => expect(button(page.container, "Use v3")).toBeTruthy())
		await click(button(page.container, "Run now"))
		await waitFor(() => expect(page.container.textContent).toContain("Run could not start."))
		page.advance({ description: "External edit" })
		await click(button(page.container, "Use v3"))
		await waitFor(() => expect(page.container.textContent).toContain("The automation changed."))
		expect(page.writes()).toEqual([
			{ revision: 1, agent: { type: "agent", id: "agent_1", version: 3 } },
		])
		expect(page.container.textContent).toContain("pinned to v2")
	} finally {
		await page.unmount()
	}
})

it("waits for the newer revision and retries a disjoint edit", async () => {
	const page = await editor({ lagOnConflict: true })
	try {
		await type(field(page.container, "Schedule"), "0 10 * * *")
		page.advance({ schedule: { ...schedule, timezone: "Asia/Tokyo" } })
		await submit(page.container.querySelector("form"))
		await waitFor(() => expect(page.container.querySelector("form")).toBeNull())
		expect(page.writes()).toEqual([
			{ revision: 1, schedule: { expression: "0 10 * * *" } },
			{ revision: 2, schedule: { expression: "0 10 * * *" } },
		])
		expect(page.current()).toMatchObject({
			revision: 3,
			schedule: { expression: "0 10 * * *", timezone: "Asia/Tokyo" },
		})
	} finally {
		await page.unmount()
	}
})

it.each(["opening", "refresh"] as const)(
	"keeps the draft when the %s snapshot omits its revision",
	async (omitRevision) => {
		const page = await editor({ omitRevision })
		try {
			await type(field(page.container, "Name"), "My report")
			page.advance({ description: "External edit" })
			await submit(page.container.querySelector("form"))
			expect(page.container.querySelector('[role="alert"]')?.textContent).toContain(
				"usable automation revision",
			)
			expect(field(page.container, "Name").value).toBe("My report")
			expect(page.writes()).toEqual(
				omitRevision === "opening" ? [] : [{ name: "My report", revision: 1 }],
			)
		} finally {
			await page.unmount()
		}
	},
)

it("preserves the API error and draft when a conflict has no newer revision", async () => {
	const page = await editor({
		beforeWrite: () => ({
			status: 409,
			body: { error: { type: "conflict_error", message: "The agent is archived." } },
		}),
	})
	try {
		await type(field(page.container, "Name"), "My report")
		await submit(page.container.querySelector("form"))
		await waitFor(() =>
			expect(page.container.querySelector('[role="alert"]')?.textContent).toContain(
				"The agent is archived.",
			),
		)
		expect(field(page.container, "Name").value).toBe("My report")
		expect(page.writes()).toEqual([{ name: "My report", revision: 1 }])
	} finally {
		await page.unmount()
	}
})

it("shows the conflicting server field and keeps the draft until the user chooses to save it", async () => {
	const page = await editor()
	try {
		await type(field(page.container, "Name"), "My report")
		page.advance({ name: "Server report" })
		await submit(page.container.querySelector("form"))
		expect(page.writes()).toEqual([{ name: "My report", revision: 1 }])
		expect(page.container.querySelector('[role="alert"]')?.textContent).toContain(
			"Name Server report",
		)
		expect(field(page.container, "Name").value).toBe("My report")
		expect(page.current().name).toBe("Server report")
		await submit(page.container.querySelector("form"))
		expect(page.writes()).toEqual([{ name: "My report", revision: 1 }])
		await type(field(page.container, "Name"), "")
		await click(button(page.container, "Save my edits"))
		expect(page.writes()).toEqual([{ name: "My report", revision: 1 }])
		await type(field(page.container, "Name"), "My report")
		await click(button(page.container, "Save my edits"))
		expect(page.writes()).toEqual([
			{ name: "My report", revision: 1 },
			{ name: "My report", revision: 2 },
		])
		expect(page.current()).toMatchObject({ name: "My report", revision: 3 })
		expect(page.container.querySelector("form")).toBeNull()
	} finally {
		await page.unmount()
	}
})

it("keeps the draft and stops after a second conflict during the same save", async () => {
	const page = await editor({ beforeWrite: (advance) => advance({ description: "External edit" }) })
	try {
		await type(field(page.container, "Name"), "My report")
		await submit(page.container.querySelector("form"))
		expect(page.writes()).toEqual([
			{ name: "My report", revision: 1 },
			{ name: "My report", revision: 2 },
		])
		expect(page.container.querySelector('[role="alert"]')?.textContent).toContain("changed again")
		expect(field(page.container, "Name").value).toBe("My report")
		expect(page.current().name).toBe(automation.name)
		await click(button(page.container, "Cancel"))
		expect(page.container.querySelector("form")).toBeNull()
		expect(page.writes()).toHaveLength(2)
	} finally {
		await page.unmount()
	}
})

it("keeps input on a network failure and sends no update after cancelling and reopening unchanged", async () => {
	const page = await editor({
		beforeWrite: () => {
			throw new TypeError("Connection lost.")
		},
	})
	try {
		await type(field(page.container, "Name"), "My report")
		await submit(page.container.querySelector("form"))
		expect(page.container.querySelector('[role="alert"]')?.textContent).toContain(
			"The connection was lost before Checkfu answered.",
		)
		expect(field(page.container, "Name").value).toBe("My report")
		expect(page.writes()).toEqual([{ name: "My report", revision: 1 }])
		await click(button(page.container, "Cancel"))
		await click(button(page.container, "Edit"))
		expect(field(page.container, "Name").value).toBe(automation.name)
		expect(page.container.querySelector('[role="alert"]')).toBeNull()
		await submit(page.container.querySelector("form"))
		expect(page.container.querySelector("form")).toBeNull()
		expect(page.writes()).toHaveLength(1)
	} finally {
		await page.unmount()
	}
})

it.each(["available", "legacy", "missing", "changed", "other tab"] as const)(
	"exports the saved agent pin only when the historical agent and environment are %s",
	async (status) => {
		let zip: Blob | undefined
		const clicked = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
		vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
			if ("arrayBuffer" in blob) {
				zip = blob
			}
			return "blob:https://dashboard.test/export"
		})
		vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
		const saved = { ...automation, agent: { ...automation.agent, version: 1 } }
		const sent = stubApi(({ path }) => {
			if (path === "/auth/session") {
				return { status: 204, body: null }
			}
			if (path === "/v1/auth/verify") {
				return {
					body: {
						type: "authentication_verified",
						...(status === "legacy" ? {} : { workspace_id: "ws_books" }),
					},
				}
			}
			if (path === "/auth/deployment") {
				return { body: { api_url: "https://api.example.test" } }
			}
			if (path === endpoint) {
				return { body: saved }
			}
			if (path === "/v1/agents/agent_1?version=1") {
				return status === "missing"
					? { status: 404, body: { error: { message: "Missing." } } }
					: { body: { id: "agent_1", version: status === "changed" ? 3 : 1, archived_at: null } }
			}
			if (path === "/v1/agents/agent_1") {
				return { body: { id: "agent_1", version: 3, archived_at: null } }
			}
			if (path === "/v1/environments/env_1") {
				return { body: { id: "env_1", archived_at: null } }
			}
			return { body: emptyPage }
		})
		const page = await openAutomation()
		const pinnedRead = ({ path }: { readonly path: string }) =>
			path === "/v1/agents/agent_1?version=1"
		try {
			await waitFor(() => expect(sent.filter(pinnedRead)).toHaveLength(1))
			if (status === "other tab") {
				visitWithKey(new Response(null, { headers: { [DASHBOARD_KEY_HEADER]: "another" } }))
			}
			const beforeExport = sent.length
			await click(button(page.container, "Export as code"))
			if (status === "other tab") {
				await waitFor(() => expect(page.container.textContent).toContain("Reload"))
				expect(clicked).not.toHaveBeenCalled()
				return
			}
			if (status !== "available" && status !== "legacy") {
				await waitFor(() =>
					expect(page.container.textContent).toContain("Agent agent_1 version 1 is unavailable."),
				)
				expect(clicked).not.toHaveBeenCalled()
			} else {
				await waitFor(() => expect(clicked).toHaveBeenCalledOnce())
				if (zip === undefined) {
					throw new Error("Expected a project ZIP.")
				}
				const files = unzipSync(new Uint8Array(await zip.arrayBuffer()))
				const lock = JSON.parse(
					strFromU8(files["checkfu-lock.json"] ?? new Uint8Array()),
				) as unknown
				if (status === "legacy") {
					expect(lock).toMatchObject({ version: 1 })
					expect(lock).not.toHaveProperty("workspace_id")
				} else {
					expect(lock).toMatchObject({ version: 3, workspace_id: "ws_books" })
					expect(
						sent
							.slice(beforeExport)
							.filter(({ headers }) => headers.get("x-checkfu-workspace") === "ws_books")
							.map(({ path }) => path)
							.sort(),
					).toEqual([endpoint, "/v1/agents/agent_1?version=1", "/v1/environments/env_1"].sort())
				}
				const entry = files["automations/morning-report--auto_1.yaml"]
				if (entry === undefined) {
					throw new Error("Expected the automation definition in the ZIP.")
				}
				const exported = strFromU8(entry)
				expect(exported).toContain("https://api.example.test/schemas/apply/automation.json")
				expect(parseProjectDocument(exported, "mapping").body).toMatchObject({
					agent: { id: "agent_1", version: 1 },
					environment_id: "env_1",
					initial_events: saved.initial_events,
				})
			}
			expect(sent.slice(beforeExport).filter(pinnedRead)).toHaveLength(1)
			expect(sent.every(({ method }) => method === "GET")).toBe(true)
		} finally {
			await page.unmount()
		}
	},
)

it("renames a fired one-time Automation without resending its schedule", async () => {
	const page = await editor({
		initial: { ...automation, schedule: { type: "once", at: "2020-01-01T00:00:00Z" } },
	})
	try {
		await type(field(page.container, "Name"), "Renamed")
		await waitFor(() => expect(button(page.container, "Save").disabled).toBe(false))
		await submit(page.container.querySelector("form"))
		await waitFor(() => expect(page.writes()).toEqual([{ name: "Renamed", revision: 1 }]))
	} finally {
		await page.unmount()
	}
})

it("asks before a link drops an unsaved edit, and not when nothing is unsaved", async () => {
	let saved: JsonAutomation = automation
	stubApi(({ path, method, body }) => {
		if (path === "/auth/session") {
			return scopeFixture
		}
		if (path.startsWith("/v1/agents/agent_1")) {
			return { body: { ...agentFixture, version: 2 } }
		}
		if (path !== endpoint) {
			return { body: emptyPage }
		}
		if (method !== "GET") {
			const { name } = body as { readonly name: string }
			saved = { ...saved, name, revision: 2 }
		}
		return { body: saved }
	})
	const page = await mountInventory("/automations/auto_1")
	try {
		const follow = (path: string) =>
			page.container.querySelector<HTMLElement>(`nav[aria-label="Main"] a[href="${path}"]`)?.click()
		const edit = async () => {
			await click(await page.findByRole("button", { name: "Edit" }, { timeout: 10_000 }))
			return page.findByLabelText<HTMLInputElement>("Name", undefined, { timeout: 10_000 })
		}
		await type(await edit(), "Evening report")
		follow("/agents")
		await click(await page.findByRole("button", { name: "Keep editing" }, { timeout: 10_000 }))
		await waitFor(() => expect(page.queryByText("Leave without saving?")).toBeNull())
		expect(page.location().url).toBe("/automations/auto_1")
		expect(page.getByLabelText("Name")).toHaveProperty("value", "Evening report")

		await click(page.getByRole("button", { name: "Save" }))
		await page.findByRole("heading", { level: 1, name: "Evening report" })
		await edit()
		follow("/agents")
		await page.findByRole("heading", { level: 1, name: "Agents" }, { timeout: 10_000 })
	} finally {
		await page.unmount()
	}
})

it("expires a replaced one-time schedule exactly at its new deadline without another edit", async () => {
	const page = await editor({
		initial: { ...automation, schedule: { type: "once", at: "2020-01-01T00:00:00Z" } },
	})
	try {
		await waitFor(() => expect(button(page.container, "Save")).toBeDefined())
		vi.useFakeTimers()
		const now = Date.now()
		const at = field(page.container, "Run once at")
		fireEvent.input(at, { target: { value: new Date(now + 1000).toISOString() } })
		await vi.advanceTimersByTimeAsync(100)
		fireEvent.input(at, { target: { value: new Date(now + 2000).toISOString() } })
		await vi.advanceTimersByTimeAsync(1899)
		expect(button(page.container, "Save").disabled).toBe(false)
		await vi.advanceTimersByTimeAsync(1)
		expect(button(page.container, "Save").disabled).toBe(true)
		expect(page.container.textContent).toContain("This time has passed")
		expect(page.writes()).toEqual([])
	} finally {
		vi.useRealTimers()
		await page.unmount()
	}
})

it("shows a one-time run in UTC and in the reader's time zone", async () => {
	const page = await editor({
		initial: { ...automation, schedule: { type: "once", at: "2020-01-01T00:00:00Z" } },
	})
	try {
		await waitFor(() => expect(button(page.container, "Save")).toBeDefined())
		const at = "2099-03-18T14:25:00.000Z"
		fireEvent.input(field(page.container, "Run once at"), { target: { value: at } })
		await waitFor(() =>
			expect(page.container.querySelector(`time[datetime="${at}"]`)?.textContent).toBe(
				`2099-03-18 14:25:00 UTC, ${new Date(at).toLocaleString()} in your time zone`,
			),
		)
	} finally {
		await page.unmount()
	}
})

it("sends no second save once the tab loads afresh for another key", async () => {
	vi.resetModules()
	const { saveAutomationEdit } = await import("../src/automation-edit.ts")
	const { draftOf } = await import("../src/automation-draft.ts")
	const { dashboardFetch } = await import("../src/dashboard-fetch.ts")
	const { loadAfresh, visitWithKey } = await import("../src/signed-in-key.ts")
	const { createFetchClient } = await import("@checkfu/sdk/fetch")
	const visit = (key: string) =>
		visitWithKey(new Response(null, { headers: { [DASHBOARD_KEY_HEADER]: key } }))
	const reload = vi.fn()
	vi.stubGlobal("location", { reload })
	const sent: Array<string | null> = []
	let reads = 0
	vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
		if (init.method === "POST") {
			sent.push(new Headers(init.headers).get(DASHBOARD_KEY_HEADER))
			return Response.json(conflict.body, { status: conflict.status })
		}
		reads++
		return Response.json({ ...automation, revision: reads })
	})
	try {
		expect(visit("first")).toBe(true)
		void saveAutomationEdit(
			automation,
			{ ...draftOf(automation), name: "Evening report" },
			createFetchClient({ fetch: dashboardFetch }),
			new AbortController().signal,
		)
		await waitFor(() => expect(reads).toBe(1))
		expect(visit("second")).toBe(false)
		void loadAfresh()
		await new Promise((resolve) => {
			setTimeout(resolve, 600)
		})
		expect(reload).toHaveBeenCalledOnce()
		expect(sent).toEqual(["first"])
	} finally {
		vi.unstubAllGlobals()
	}
})
