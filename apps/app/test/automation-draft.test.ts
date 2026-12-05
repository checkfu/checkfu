import { showsChanges } from "../src/automation-receipt.ts"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { describe, expect, it, vi } from "vitest"
import { makeFiringLabel } from "../src/automation-firing-label.ts"
import {
	changesOf,
	conflictsOf,
	createBodyOf,
	draftOf,
	emptyDraft,
	firingLabel,
	rebaseDraft,
} from "../src/automation-draft.ts"
import type { Credential } from "../src/effect-ui/WorkspaceCredentials.ts"
import { emptyWorkspace } from "../src/effect-ui/WorkspaceData.ts"
import { workspaceMachine } from "../src/pages/workspace-machine.ts"

const schedule = {
	type: "cron" as const,
	expression: "0 9 * * 1-5",
	timezone: "America/New_York",
}

const automation: JsonAutomation = {
	id: "auto_1",
	type: "automation",
	start: "agent",
	nodes: { agent: { type: "agent" } },
	name: "Morning report",
	description: "Every weekday.",
	agent: { id: "agent_1", version: 2 },
	environment_id: "env_1",
	initial_events: [
		{ type: "user.message", content: [{ type: "text", text: "Write the morning report." }] },
	],
	schedule,
	status: "active",
	pause_reason: null,
	resources: [],
	vault_ids: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	custom_tools: "refuse" as const,
	run_count: 0,
	revision: 1,
	upcoming_runs_at: [],
	last_run_at: null,
	created_at: "2026-01-05T12:00:00.000Z",
	updated_at: "2026-01-05T12:00:00.000Z",
	archived_at: null,
}

const contextual: JsonAutomation = {
	...automation,
	resources: [
		{ type: "file", file_id: "file_input", mount_path: "input.ts" },
		{
			type: "memory_store",
			memory_store_id: "mstr_source",
			access: "read_only",
			instructions: "  Keep this indentation.\n",
		},
		{
			type: "github_repository",
			url: "https://github.com/acme/parser",
			checkout: null,
			access: "read_only",
		},
	],
	vault_ids: ["vlt_tools"],
	mcp_server_credentials: [{ mcp_server_name: "tools", credential_id: "cred_saved" }],
	custom_tools: "wait",
}

it("keeps saved context and the agent pin out of an unrelated name edit", () => {
	const opened = draftOf(contextual)
	expect(changesOf(opened, { ...opened, name: "Review parser" })).toEqual({ name: "Review parser" })
	expect(createBodyOf(opened)).toMatchObject({
		agent: { type: "agent", id: contextual.agent.id, version: contextual.agent.version },
		resources: contextual.resources,
		vault_ids: contextual.vault_ids,
		mcp_server_credentials: contextual.mcp_server_credentials,
		custom_tools: "wait",
	})
})

it("rebases a mount edit without replacing another editor's new vault and credential binding", () => {
	const opened = draftOf(contextual)
	const edited = {
		...opened,
		context: {
			...opened.context,
			resources: opened.context.resources.map((row) =>
				row.type === "file" ? { ...row, mountPath: "parser.ts" } : row,
			),
		},
	}
	const newest: JsonAutomation = {
		...contextual,
		vault_ids: ["vlt_new"],
		mcp_server_credentials: [{ mcp_server_name: "tools", credential_id: "cred_new" }],
		revision: 2,
	}
	const latest = draftOf(newest)
	const rebased = rebaseDraft(opened, edited, latest)
	expect(rebased.context.vaultIds).toEqual(newest.vault_ids)
	expect(rebased.context.bindings).toEqual(newest.mcp_server_credentials)
	expect(changesOf(latest, rebased)).toEqual({
		resources: [
			{ type: "file", file_id: "file_input", mount_path: "parser.ts" },
			...contextual.resources.slice(1),
		],
	})
	expect(conflictsOf(contextual, newest, changesOf(opened, edited))).toEqual([])
})

it("preserves untouched instruction bytes when another field of that memory mount changes", () => {
	const opened = draftOf(contextual)
	const edited = {
		...opened,
		context: {
			...opened.context,
			resources: opened.context.resources.map((row) =>
				row.type === "memory_store" ? { ...row, memoryStoreId: "mstr_replacement" } : row,
			),
		},
	}
	expect(changesOf(opened, edited).resources?.[1]).toEqual({
		type: "memory_store",
		memory_store_id: "mstr_replacement",
		access: "read_only",
		instructions: "  Keep this indentation.\n",
	})
})

it("clears each saved input explicitly when the user removes it", () => {
	const opened = draftOf(contextual)
	expect(
		changesOf(opened, {
			...opened,
			context: {
				resources: [],
				vaultIds: [],
				bindings: [],
				forMachine: false,
				machine: {},
				customTools: "refuse",
			},
		}),
	).toEqual({
		resources: [],
		vault_ids: [],
		mcp_server_credentials: [],
		custom_tools: "refuse",
	})
})

it("confirms saved context independently of JSON member order and refuses a missing binding", () => {
	const changes = {
		resources: [{ mount_path: "input.ts", file_id: "file_input", type: "file" as const }],
		mcp_server_credentials: contextual.mcp_server_credentials,
	}
	const saved: JsonAutomation = { ...contextual, resources: [contextual.resources[0]!] }
	expect(showsChanges(saved, changes)).toBe(true)
	expect(showsChanges({ ...saved, mcp_server_credentials: [] }, changes)).toBe(false)
})

describe("editing an automation", () => {
	it("sends nothing when nothing changed, so the server keeps every field as it is", () => {
		expect(changesOf(draftOf(automation), draftOf(automation))).toEqual({})
	})

	it("does not turn surrounding whitespace into an edit during a rebase", () => {
		const opened = draftOf(automation)
		const submitted = { ...opened, name: " Morning report ", timezone: " America/New_York " }
		const refreshed = { ...opened, name: "Server name", timezone: "Asia/Tokyo" }
		expect(changesOf(opened, submitted)).toEqual({})
		expect(rebaseDraft(opened, submitted, refreshed)).toEqual(refreshed)
	})

	it("sends only the fields the edit changed", () => {
		const draft = { ...draftOf(automation), name: " Noon report ", expression: "0 12 * * *" }
		expect(changesOf(draftOf(automation), draft)).toEqual({
			name: "Noon report",
			schedule: { expression: "0 12 * * *" },
		})
	})

	it("clears a blanked description and pins the current version of a newly chosen agent", () => {
		const draft = { ...draftOf(automation), description: "  ", agentId: "agent_2" }
		expect(changesOf(draftOf(automation), draft)).toEqual({ description: null, agent: "agent_2" })
	})

	it("keeps the agent's pinned version while the agent stays the same", () => {
		const draft = { ...draftOf(automation), message: "Write the evening report." }
		expect(changesOf(draftOf(automation), draft)).toEqual({
			initial_events: [
				{ type: "user.message", content: [{ type: "text", text: "Write the evening report." }] },
			],
		})
	})
})

describe("editing against the snapshot the editor opened", () => {
	it("compares each edited field with the newest snapshot, including the effective agent pin", () => {
		const latest = {
			...automation,
			name: "Server name",
			agent: { ...automation.agent, version: 3 },
			schedule: { ...schedule, timezone: "Asia/Tokyo" },
			revision: 2,
		}
		const opened = draftOf(automation)
		const edited = { ...opened, name: "My name", agentId: "agent_2", expression: "0 11 * * *" }
		expect(conflictsOf(automation, latest, changesOf(opened, edited))).toEqual([
			{ label: "Name", value: "Server name" },
			{ label: "Agent", value: "agent_1 (version 3)" },
		])
		expect(conflictsOf(automation, latest, changesOf(opened, opened))).toEqual([])
		const rebased = rebaseDraft(opened, edited, draftOf(latest))
		expect(rebased).toMatchObject({
			name: "My name",
			agentId: "agent_2",
			expression: "0 11 * * *",
			timezone: "Asia/Tokyo",
		})
		expect(changesOf(draftOf(latest), rebased)).toEqual({
			name: "My name",
			agent: "agent_2",
			schedule: { expression: "0 11 * * *" },
		})
	})

	it("leaves a refreshed agent pin and schedule fields the user did not edit alone", () => {
		const latest = {
			...automation,
			agent: { ...automation.agent, version: 3 },
			schedule: { ...schedule, expression: "0 18 * * *" },
			revision: 2,
		}
		const opened = draftOf(automation)
		const edited = { ...opened, timezone: "Asia/Tokyo" }
		expect(conflictsOf(automation, latest, changesOf(opened, edited))).toEqual([])
		expect(changesOf(draftOf(latest), rebaseDraft(opened, edited, draftOf(latest)))).toEqual({
			schedule: { timezone: "Asia/Tokyo" },
		})
	})

	it("leaves another editor's newer schedule alone when only the name was edited", () => {
		const opened = draftOf(automation)
		const draft = { ...opened, name: "Renamed" }
		expect(changesOf(opened, draft)).toEqual({ name: "Renamed" })
	})

	it("keeps stored text the user never touched, even when it is not trimmed", () => {
		const stored = {
			...automation,
			description: "",
			initial_events: [
				{
					type: "user.message" as const,
					content: [{ type: "text" as const, text: "  indented\n" }],
				},
			],
		}
		const opened = draftOf(stored)
		expect(changesOf(opened, { ...opened, name: "Renamed" })).toEqual({ name: "Renamed" })
	})
})

describe("editing one schedule field", () => {
	it("keeps the selected trigger when a concurrent edit changes the trigger type", () => {
		const opened = draftOf(automation)
		const once = { type: "once", at: "2027-03-18T14:25:00.000Z" } as const
		const edited = { ...opened, expression: "0 11 * * *" }
		const changed = { ...automation, schedule: once, revision: 2 }
		const latest = draftOf(changed)
		expect(conflictsOf(automation, changed, changesOf(opened, edited))).toEqual([
			{ label: "Schedule", value: once.at },
		])
		expect(changesOf(latest, rebaseDraft(opened, edited, latest))).toEqual({
			schedule: { type: "cron", expression: "0 11 * * *", timezone: schedule.timezone },
		})
		const removed = { ...opened, expression: "", timezone: "" }
		expect(changesOf(latest, rebaseDraft(opened, removed, latest))).toEqual({ schedule: null })
	})

	it("sends only that field, so another editor's change to the other survives", () => {
		const opened = draftOf(automation)
		expect(changesOf(opened, { ...opened, timezone: "Asia/Tokyo" })).toEqual({
			schedule: { timezone: "Asia/Tokyo" },
		})
	})
})

describe("waiting for an update to show", () => {
	it("checks that the requested agent version was pinned", () => {
		const pinned = { ...automation, agent: { id: "agent_2", version: 1 } }
		expect(showsChanges(pinned, { agent: "agent_2" })).toBe(true)
		expect(showsChanges(automation, { agent: "agent_2" })).toBe(false)
		expect(showsChanges(pinned, { agent: { type: "agent", id: "agent_2", version: 2 } })).toBe(
			false,
		)
	})

	it("accepts a read only once every submitted field is visible", () => {
		const changes = {
			name: "Noon report",
			schedule: { ...schedule, expression: "0 12 * * *" },
		}
		expect(showsChanges(automation, changes)).toBe(false)
		expect(showsChanges({ ...automation, name: "Noon report" }, changes)).toBe(false)
		expect(showsChanges({ ...automation, schedule: changes.schedule }, changes)).toBe(false)
		expect(
			showsChanges({ ...automation, name: "Noon report", schedule: changes.schedule }, changes),
		).toBe(true)
		expect(showsChanges(automation, {})).toBe(true)
	})
})

describe("creating an automation", () => {
	it("builds the create body from the form, trimming what the user typed", () => {
		expect(
			createBodyOf({
				...emptyDraft("UTC"),
				name: " Report ",
				description: "",
				agentId: "agent_1",
				environmentId: "env_1",
				message: " Go. ",
				expression: " 0 9 * * * ",
				timezone: " UTC ",
			}),
		).toEqual({
			name: "Report",
			description: null,
			agent: "agent_1",
			environment_id: "env_1",
			initial_events: [{ type: "user.message", content: [{ type: "text", text: "Go." }] }],
			schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
		})
	})
})

describe("firing times in other years and unknown zones", () => {
	const now = Date.parse("2026-11-25T00:00:00.000Z")

	it("show the year only when it is not this one", () => {
		expect(firingLabel("2026-12-01T14:00:00.000Z", "UTC", now)).not.toContain("2026")
		expect(firingLabel("2032-02-29T23:59:00.000Z", "UTC", now)).toContain("2032")
	})

	it("includes the year across local New Year even within one UTC year", () => {
		const before = Date.parse("2026-12-31T09:00:00Z")
		expect(firingLabel("2026-12-31T11:00:00Z", "Pacific/Kiritimati", before)).toContain("2027")
	})

	it("omits the year when only UTC crosses New Year", () => {
		const before = Date.parse("2026-12-31T23:00:00Z")
		expect(firingLabel("2027-01-01T02:00:00Z", "America/Los_Angeles", before)).not.toMatch(
			/202[67]/,
		)
	})

	it("compares years in UTC when the requested zone is unsupported", () => {
		const before = Date.parse("2026-12-31T23:00:00Z")
		expect(firingLabel("2027-01-01T02:00:00Z", "Mars/Olympus", before)).toContain("2027")
	})

	it("fall back to UTC when the browser does not know the zone", () => {
		const label = firingLabel("2026-12-01T14:00:00.000Z", "Mars/Olympus", now)
		expect(label).toContain("UTC")
		expect(label).toContain("2:00")
	})
})

describe("firing times", () => {
	it("includes nonzero seconds in the automation timezone", () => {
		const now = Date.parse("2027-03-12T12:00:00.000Z")
		const zone = "America/New_York"
		expect(firingLabel("2027-03-13T14:00:00Z", zone, now)).not.toContain("9:00:00")
		expect(firingLabel("2027-03-13T14:00:30Z", zone, now)).toContain("9:00:30")
		expect(firingLabel("2027-03-14T13:00:30Z", zone, now)).toContain("9:00:30")
		const future = firingLabel("2032-03-13T14:00:30Z", "UTC", now)
		expect(future).toContain("2032")
		expect(future).toContain(":00:30")
	})

	it("uses two formatters for a page of 100 runs with the same zone and precision", () => {
		const now = Date.parse("2027-03-12T12:00:00Z")
		const zone = "America/New_York"
		const times = Array.from({ length: 100 }, (_, hour) =>
			new Date(Date.parse("2027-03-12T14:00:00Z") + hour * 3_600_000).toISOString(),
		)
		const DateTimeFormat = Intl.DateTimeFormat
		function measuredDateTimeFormat(...args: Parameters<typeof DateTimeFormat>) {
			return new DateTimeFormat(...args)
		}
		const constructors = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(measuredDateTimeFormat)
		try {
			const expected = times.map((time) => firingLabel(time, zone, now))
			expect(constructors).toHaveBeenCalledTimes(200)
			constructors.mockClear()

			const label = makeFiringLabel(now)
			expect(times.map((time) => label(time, zone))).toEqual(expected)
			expect(constructors).toHaveBeenCalledTimes(2)
		} finally {
			constructors.mockRestore()
		}
	})

	it("keeps date choices local to each page and each time zone", () => {
		const before = Date.parse("2026-12-31T23:00:00Z")
		const after = Date.parse("2027-01-01T04:00:00Z")
		const times = [
			["2027-01-01T02:00:00Z", "America/Los_Angeles"],
			["2027-01-01T02:00:30Z", "Pacific/Kiritimati"],
			["2027-01-01T02:00:30Z", "Mars/Olympus"],
			["2027-03-13T14:00:00Z", "America/New_York"],
			["2027-03-14T13:00:30Z", "America/New_York"],
			["2032-03-14T13:00:00Z", "America/New_York"],
		] as const
		for (const now of [before, after]) {
			const label = makeFiringLabel(now)
			expect(times.map(([time, zone]) => label(time, zone))).toEqual(
				times.map(([time, zone]) => firingLabel(time, zone, now)),
			)
		}
	})

	it("are shown in the automation's own timezone", () => {
		const label = firingLabel("2026-01-05T14:00:00.000Z", "America/New_York")
		expect(label).toContain("9:00")
		expect(label).not.toContain("2:00")
	})
})

describe("an automation's machine credentials", () => {
	const credentialIn = (id: string, vault_id: string): Credential => ({
		id,
		vault_id,
		display_name: id,
		scope: { match: "prefix", targets: ["https://api.github.com/"] },
	})
	const kept = credentialIn("vcrd_kept", "vlt_a")
	const elsewhere = credentialIn("vcrd_elsewhere", "vlt_b")
	const choices = (draft: ReturnType<typeof draftOf>, listed: ReadonlyArray<Credential>) =>
		workspaceMachine(
			{ ...emptyWorkspace, vaultIds: draft.context.vaultIds, machine: draft.context.machine },
			listed,
		)
	const sent = (draft: ReturnType<typeof draftOf>, listed: ReadonlyArray<Credential>) => ({
		...draft,
		context: {
			...draft.context,
			machine: Object.fromEntries(
				choices(draft, listed).bindings.map(({ credential_id, env }) => [credential_id, env ?? ""]),
			),
		},
	})

	it("creates with only the credentials of the chosen vaults", () => {
		const draft = emptyDraft("UTC")
		const chosen = {
			...draft,
			context: {
				...draft.context,
				vaultIds: ["vlt_a"],
				forMachine: true,
				machine: { vcrd_kept: "GH_TOKEN", vcrd_elsewhere: "" },
			},
		}
		expect(createBodyOf(sent(chosen, [kept])).machine_credentials).toEqual([
			{ credential_id: "vcrd_kept", env: "GH_TOKEN" },
		])
	})

	it("drops a credential whose vault was deselected", () => {
		const saved = draftOf({
			...automation,
			vault_ids: ["vlt_a", "vlt_b"],
			machine_credentials: [{ credential_id: "vcrd_elsewhere" }],
		})
		const deselected = { ...saved, context: { ...saved.context, vaultIds: ["vlt_a"] } }
		expect(choices(deselected, [kept, elsewhere]).gone).toEqual(["vcrd_elsewhere"])
		expect(changesOf(saved, sent(deselected, [kept]))).toEqual({
			vault_ids: ["vlt_a"],
			machine_credentials: [],
		})
	})

	it("edits past a saved credential that was since archived, and knows when the edit shows", () => {
		const opened = draftOf({
			...automation,
			vault_ids: ["vlt_a"],
			machine_credentials: [
				{ credential_id: "vcrd_kept", env: "GH_TOKEN" },
				{ credential_id: "vcrd_archived" },
			],
		})
		expect(choices(opened, [kept]).gone).toEqual(["vcrd_archived"])
		const edited = { ...opened, context: { ...opened.context, customTools: "wait" as const } }
		const changes = changesOf(opened, sent(edited, [kept, elsewhere]))
		expect(changes).toEqual({
			machine_credentials: [{ credential_id: "vcrd_kept", env: "GH_TOKEN" }],
			custom_tools: "wait",
		})
		const saved = (machine_credentials: JsonAutomation["machine_credentials"]) => ({
			...automation,
			custom_tools: "wait" as const,
			machine_credentials,
		})
		expect(showsChanges(saved([{ credential_id: "vcrd_kept", env: "GH_TOKEN" }]), changes)).toBe(
			true,
		)
		expect(
			showsChanges(
				saved([
					{ credential_id: "vcrd_kept", env: "GH_TOKEN" },
					{ credential_id: "vcrd_archived" },
				]),
				changes,
			),
		).toBe(false)
	})
})
