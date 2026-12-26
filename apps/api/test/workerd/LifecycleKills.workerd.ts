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

type Operation = "create" | "fork" | "archive" | "delete"

interface Case {
	readonly operation: Operation
	readonly sessionId: string
	// The lineage whose refs the operation may change: the session's own, or a fork's source.
	readonly lineageId: string
}

const call = async (baseUrl: string, method: string, path: string, signal?: AbortSignal) => {
	const response = await fetch(`${baseUrl}${path}`, { method, ...(signal ? { signal } : {}) })
	const raw = await response.text()
	expect(response.status, `${method} ${path}: ${raw}`).toBe(200)
	return parseResponseJson<unknown>(method, path, response.status, raw)
}

const sourceOf = (sessionId: string) => `${sessionId}_src`

const seed = async (baseUrl: string, sessionId: string, idle = false) =>
	(
		(await call(baseUrl, "POST", `/seed?session_id=${sessionId}${idle ? "&idle=1" : ""}`)) as {
			readonly lineage_id: string
		}
	).lineage_id

// Sets up what the operation acts on and names the lineage whose refs it may change.
const prepare = async (baseUrl: string, operation: Operation, sessionId: string): Promise<Case> => {
	if (operation === "create") {
		return { operation, sessionId, lineageId: "" }
	}
	if (operation === "fork") {
		return { operation, sessionId, lineageId: await seed(baseUrl, sourceOf(sessionId), true) }
	}
	return { operation, sessionId, lineageId: await seed(baseUrl, sessionId) }
}

const actPath = ({ operation, sessionId }: Case) =>
	`/act?op=${operation}&session_id=${sessionId}&source_id=${sourceOf(sessionId)}`

// A fork is undone until its object switches it to publishing; past that it is published.
const PUBLISHING = new Set(["create.directory", "create.listing"])

// The final state an operation must reach, however many processes it took.
const convergedState = ({ operation, sessionId }: Case, killedAt: string | undefined) => {
	const ownRefs = [KEPT_REF, `refs/harness-home/${sessionId}`, "refs/heads/main"].toSorted()
	const sourceRefs = [KEPT_REF, `refs/harness-home/${sourceOf(sessionId)}`, "refs/heads/main"]
	const live = {
		snapshot: { archived: false, status: "idle" },
		listed: { active: true, any: true },
		directory: true,
		archivedEvent: false,
	}
	switch (operation) {
		case "create":
			return {
				...live,
				...(killedAt === "create.publish"
					? { snapshot: null, listed: { active: false, any: false }, directory: false }
					: {}),
				refs: [],
				r2: 0,
				interrupted: false,
				discarded: false,
				terminated: false,
			}
		case "fork":
			return killedAt === undefined || PUBLISHING.has(killedAt)
				? {
						...live,
						refs: [...sourceRefs, `refs/heads/fork/${sessionId}`].toSorted(),
						r2: 1,
						interrupted: false,
						discarded: false,
						terminated: false,
					}
				: {
						snapshot: null,
						listed: { active: false, any: false },
						directory: false,
						archivedEvent: false,
						refs: sourceRefs.toSorted(),
						r2: 0,
						interrupted: false,
						// Killed before the fork existed, there was nothing to undo.
						discarded: killedAt !== "fork.init",
						terminated: false,
					}
		case "archive":
			return {
				snapshot: { archived: true, status: "terminated" },
				listed: { active: false, any: true },
				directory: true,
				archivedEvent: true,
				refs: ownRefs,
				r2: 3,
				interrupted: true,
				discarded: true,
				terminated: true,
			}
		case "delete":
			return {
				snapshot: null,
				listed: { active: false, any: false },
				directory: false,
				archivedEvent: false,
				refs: [KEPT_REF],
				r2: 0,
				interrupted: true,
				discarded: true,
				// Killed before it archived, the session never terminated, so there is nothing to announce.
				terminated: killedAt !== "delete.archive",
			}
	}
}

const expectConverged = async (
	baseUrl: string,
	killSwitch: KillSwitch,
	testCase: Case,
	killedAt: string | undefined,
) => {
	const { sessionId, lineageId } = testCase
	await expect
		.poll(
			async () => {
				const state = (await call(
					baseUrl,
					"GET",
					`/state?session_id=${sessionId}&lineage_id=${lineageId}`,
				)) as SessionState
				const reports = killSwitch.teardowns.filter((report) => report.session_id === sessionId)
				return {
					snapshot: state.snapshot,
					listed: state.listed,
					directory: state.directory,
					archivedEvent: state.events.includes("session.archived"),
					refs: state.refs,
					r2: state.r2.length,
					interrupted: reports.some((report) => report.kind === "interrupt" && report.turn === 1),
					discarded: reports.some((report) => report.kind === "discard"),
					terminated: reports.some(
						(report) =>
							report.kind === "webhook" && report.event_type === "session.status_terminated",
					),
				}
			},
			{ timeout: 90_000, interval: 1000 },
		)
		.toEqual(convergedState(testCase, killedAt))
}

const EXPECTED_BOUNDARIES = {
	create: ["create.publish", "create.directory", "create.listing"],
	fork: [
		"fork.init",
		"fork.ref",
		"fork.import",
		"fork.publish",
		"create.directory",
		"create.listing",
	],
	archive: ["archive.webhook", "archive.tenant_index", "archive.interrupt", "archive.discard"],
	delete: [
		"delete.archive",
		"archive.webhook",
		"archive.tenant_index",
		"delete.interrupt",
		"delete.erase_runtime",
		"delete.automations",
		"delete.tenant_listing",
		"delete.tenant_images",
		"delete.tenant_directory",
		"delete.machine",
		"delete.repo_refs",
		"delete.r2",
		"delete.outbox",
	],
} satisfies Record<Operation, ReadonlyArray<string>>

const OPERATIONS: ReadonlyArray<Operation> = ["create", "fork", "archive", "delete"]

describe("session lifecycle killed at every cross-object boundary under workerd", () => {
	it(
		"create, fork, archive and delete converge after a SIGKILL at each boundary",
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
				for (const operation of OPERATIONS) {
					const testCase = await prepare(worker.baseUrl, operation, `sesn_trace_${operation}`)
					killSwitch.reset()
					await call(worker.baseUrl, "POST", actPath(testCase))
					const targets = killSwitch.targetsFor(testCase.sessionId)
					expect(targets.map(({ boundary }) => boundary)).toEqual(EXPECTED_BOUNDARIES[operation])
					traced.set(operation, targets)
					await expectConverged(worker.baseUrl, killSwitch, testCase, undefined)
				}

				// One session per boundary, each parked there, then one kill takes them all down.
				const cases: Array<{ readonly testCase: Case; readonly target: BoundaryTarget }> = []
				for (const [operation, targets] of traced) {
					for (const [index, target] of targets.entries()) {
						const testCase = await prepare(
							worker.baseUrl,
							operation,
							`sesn_kill_${operation}_${index}`,
						)
						cases.push({ testCase, target: { ...target, session_id: testCase.sessionId } })
					}
				}
				killSwitch.reset()
				const held = killSwitch.hold(cases.map(({ target }) => target))
				const abandoned = new AbortController()
				const acts = cases.map(({ testCase }) =>
					fetch(`${worker.baseUrl}${actPath(testCase)}`, {
						method: "POST",
						signal: abandoned.signal,
					}).then(
						(response) => `${testCase.sessionId} finished with ${response.status}`,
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

				for (const { testCase, target } of cases) {
					await expectConverged(worker.baseUrl, killSwitch, testCase, target.boundary)
				}
			} finally {
				await worker.stop()
				await killSwitch.close()
			}
		},
	)
})
