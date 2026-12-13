import { describe, expect, it } from "vitest"
import { startKillSwitch } from "../helpers/KillSwitch.ts"
import type { BoundaryTarget, KillSwitch } from "../helpers/KillSwitch.ts"
import { KEPT_REF } from "./LifecycleKillFixture.ts"
import { lifecycleKillFixture, parseResponseJson, startAlchemyDev } from "./WorkerdStack.ts"

const UNUSED_UPSTREAM = "http://127.0.0.1:1"
const KILL_TEST_TIMEOUT = 600_000

interface SessionState {
	readonly snapshot: { readonly archived: boolean; readonly status: string } | null
	readonly events: ReadonlyArray<string>
	readonly listed: { readonly active: boolean; readonly any: boolean }
	readonly directory: boolean
	readonly refs: ReadonlyArray<string>
	readonly r2: ReadonlyArray<string>
}

type Operation = "archive" | "delete"

const call = async (baseUrl: string, method: string, path: string, signal?: AbortSignal) => {
	const response = await fetch(`${baseUrl}${path}`, { method, ...(signal ? { signal } : {}) })
	const raw = await response.text()
	expect(response.status, `${method} ${path}: ${raw}`).toBe(200)
	return parseResponseJson<unknown>(method, path, response.status, raw)
}

const seed = async (baseUrl: string, sessionId: string) =>
	(
		(await call(baseUrl, "POST", `/seed?session_id=${sessionId}`)) as {
			readonly lineage_id: string
		}
	).lineage_id

const stateOf = async (baseUrl: string, sessionId: string, lineageId: string) =>
	(await call(
		baseUrl,
		"GET",
		`/state?session_id=${sessionId}&lineage_id=${lineageId}`,
	)) as SessionState

const teardownsOf = (killSwitch: KillSwitch, sessionId: string) => {
	const own = killSwitch.teardowns.filter((report) => report.session_id === sessionId)
	return {
		interrupted: own.some((report) => report.kind === "interrupt" && report.turn === 1),
		discarded: own.some((report) => report.kind === "discard"),
	}
}

// The final state each operation must reach, however many processes it took.
const converged = {
	archive: {
		snapshot: { archived: true, status: "terminated" },
		listed: { active: false, any: true },
		directory: true,
		refs: "untouched",
		r2: "kept",
	},
	delete: {
		snapshot: null,
		listed: { active: false, any: false },
		directory: false,
		refs: [KEPT_REF],
		r2: [],
	},
} as const

const expectConverged = async (
	baseUrl: string,
	killSwitch: KillSwitch,
	operation: Operation,
	sessionId: string,
	lineageId: string,
) => {
	const want = converged[operation]
	await expect
		.poll(
			async () => {
				const state = await stateOf(baseUrl, sessionId, lineageId)
				return {
					snapshot: state.snapshot,
					listed: state.listed,
					directory: state.directory,
					archivedEvent: operation === "archive" ? state.events.includes("session.archived") : true,
					refs: Array.isArray(want.refs) ? state.refs : "untouched",
					r2: Array.isArray(want.r2) ? state.r2 : "kept",
					...teardownsOf(killSwitch, sessionId),
				}
			},
			{ timeout: 90_000, interval: 1000 },
		)
		.toEqual({
			snapshot: want.snapshot,
			listed: want.listed,
			directory: want.directory,
			archivedEvent: true,
			refs: want.refs,
			r2: want.r2,
			interrupted: true,
			discarded: true,
		})
}

describe("session lifecycle killed at every cross-object boundary under workerd", () => {
	it(
		"archive and delete converge after a SIGKILL at each boundary",
		{ timeout: KILL_TEST_TIMEOUT, tags: ["acceptance"] },
		async () => {
			const killSwitch = await startKillSwitch()
			const start = (stage?: string) =>
				startAlchemyDev(UNUSED_UPSTREAM, UNUSED_UPSTREAM, stage, {
					fixture: lifecycleKillFixture,
					lifecycleKillUrl: killSwitch.url,
				})
			let worker = await start()
			try {
				// An uninterrupted run of each operation names the boundaries it crosses.
				const traced = new Map<Operation, ReadonlyArray<BoundaryTarget>>()
				for (const operation of ["archive", "delete"] as const) {
					const sessionId = `sesn_trace_${operation}`
					const lineageId = await seed(worker.baseUrl, sessionId)
					await call(worker.baseUrl, "POST", `/act?op=${operation}&session_id=${sessionId}`)
					traced.set(operation, killSwitch.targetsFor(sessionId))
					await expectConverged(worker.baseUrl, killSwitch, operation, sessionId, lineageId)
				}
				expect(traced.get("archive")?.map(({ boundary }) => boundary)).toEqual([
					"archive.webhook",
					"archive.tenant_index",
					"archive.interrupt",
					"archive.discard",
				])
				expect(traced.get("delete")?.map(({ boundary }) => boundary)).toEqual([
					"delete.archive",
					"archive.webhook",
					"archive.tenant_index",
					"delete.interrupt",
					"delete.erase_runtime",
					"delete.automations",
					"delete.tenant_listing",
					"delete.tenant_directory",
					"delete.repo_refs",
					"delete.r2",
				])

				// One session per boundary, each parked there, then one kill takes them all down.
				const cases = [...traced].flatMap(([operation, targets]) =>
					targets.map((target, index) => ({
						operation,
						target: { ...target, session_id: `sesn_kill_${operation}_${index}` },
					})),
				)
				const lineages = new Map<string, string>()
				for (const { target } of cases) {
					lineages.set(target.session_id, await seed(worker.baseUrl, target.session_id))
				}
				killSwitch.reset()
				const held = killSwitch.hold(cases.map(({ target }) => target))
				const abandoned = new AbortController()
				const acts = cases.map(({ operation, target }) =>
					fetch(`${worker.baseUrl}/act?op=${operation}&session_id=${target.session_id}`, {
						method: "POST",
						signal: abandoned.signal,
					}).then(
						(response) => `${target.session_id} finished with ${response.status}`,
						() => "abandoned",
					),
				)
				expect(await Promise.race([held.then(() => "held"), ...acts])).toBe("held")

				const { stage } = worker
				await worker.crash()
				abandoned.abort()
				await Promise.all(acts)
				killSwitch.reset()
				worker = await start(stage)

				for (const { operation, target } of cases) {
					await expectConverged(
						worker.baseUrl,
						killSwitch,
						operation,
						target.session_id,
						lineages.get(target.session_id) ?? "",
					)
				}
			} finally {
				await worker.stop()
				await killSwitch.close()
			}
		},
	)
})
