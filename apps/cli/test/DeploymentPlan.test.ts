import { USAGE_EXIT_CODE } from "../src/Errors.ts"
import { expect, it } from "@effect/vitest"
import * as Alchemy from "alchemy"
import * as Alchemist from "alchemy/Alchemist"
import * as Provider from "alchemy/Provider"
import { isResolved } from "alchemy/Diff"
import { Resource } from "alchemy/Resource"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Sink from "effect/Sink"
import * as Stdio from "effect/Stdio"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
	applyManagedPlan,
	deploymentJournal,
	requirePlannedSandbox,
} from "../scripts/Deployment.ts"
import { clearRevisions, prepareDestroy, readRevisions } from "../src/Deployment/Revision.ts"
import { cliProcessEnv } from "./helpers/ProcessEnv.ts"

it("prints actionable destroy guidance from the real helper when confirmation is missing", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "checkfu-confirmation-"))
	try {
		const failure = await promisify(execFile)(
			"bun",
			[
				"--no-env-file",
				`--config=${fileURLToPath(new URL("../bunfig.toml", import.meta.url))}`,
				fileURLToPath(new URL("../scripts/Deployment.ts", import.meta.url)),
				"destroy",
				"--stage",
				"confirmation-qa",
				"--log-level",
				"warn",
			],
			{ cwd, env: cliProcessEnv(), timeout: 10_000 },
		).then(
			() => {
				throw new Error("Unconfirmed destroy succeeded")
			},
			(error: unknown) =>
				Schema.decodeUnknownSync(
					Schema.Struct({ code: Schema.Int, stdout: Schema.String, stderr: Schema.String }),
				)(error),
		)
		expect(failure.code).toBe(USAGE_EXIT_CODE)
		expect(failure.stdout).toBe("")
		expect(failure.stderr).toContain("checkfu destroy --stage confirmation-qa --yes")
	} finally {
		await rm(cwd, { recursive: true, force: true })
	}
})

type DataStore = Resource<
	"Checkfu.Test.DataStore",
	{ revision: string; generation: string },
	{ id: string; revision: string; generation: string }
>
const DataStore = Resource<DataStore>("Checkfu.Test.DataStore")

it.live("shows the failing resource's reason while another resource is still applying", () =>
	Effect.gen(function* () {
		const observed = yield* Deferred.make<void>()
		const errorText =
			"fail: Dashboard (DashboardStartFailed: The dashboard Worker could not start.)"
		const terminal: Array<string> = []
		let finishedWithReason = false
		const provider = Provider.succeed(DataStore, {
			stables: ["id"],
			read: ({ output }) => Effect.succeed(output),
			reconcile: ({ news }) =>
				news.revision === "dashboard"
					? Effect.fail({
							_tag: "DashboardStartFailed",
							message: "The dashboard Worker could not start.",
						})
					: Deferred.await(observed).pipe(
							Effect.as(true),
							Effect.timeoutOrElse({
								duration: "2 seconds",
								orElse: () => Effect.succeed(false),
							}),
							Effect.map((received) => {
								finishedWithReason = received
								return { id: "sibling", revision: news.revision, generation: news.generation }
							}),
						),
			delete: () => Effect.void,
		})
		const stack = Alchemy.Stack(
			"CheckfuDeployOutputQualification",
			{ state: Alchemy.inMemoryState(), providers: provider },
			Effect.gen(function* () {
				yield* DataStore("Dashboard", { revision: "dashboard", generation: "1" })
				yield* DataStore("Other", { revision: "other", generation: "1" })
				return {}
			}),
		)
		const plan = yield* Alchemist.plan({ stack, operation: "deploy", stage: "staging" })
		const result = yield* Effect.result(
			applyManagedPlan(plan, "deploy", true, { before: Effect.void, after: Effect.void }).pipe(
				Effect.provide(
					Stdio.layerTest({
						stderr: () =>
							Sink.forEach((chunk) => {
								const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
								terminal.push(text)
								return text.includes(errorText)
									? Deferred.succeed(observed, undefined).pipe(Effect.asVoid)
									: Effect.void
							}),
					}),
				),
			),
		)
		expect(result._tag).toBe("Failure")
		expect(terminal.join("")).toContain(errorText)
		expect(finishedWithReason).toBe(true)
	}).pipe(Effect.scoped, Effect.provide(Alchemist.layer())),
)

it.live("shows Cloudflare data index progress before a managed deploy finishes", () =>
	Effect.gen(function* () {
		const observed = yield* Deferred.make<void>()
		const terminal: Array<string> = []
		const first =
			"Backfilling view:Sessions reading history 34% (34/100 subtrees, 4 instances) (1s) ..."
		const next =
			"Backfilling view:Sessions reading history 35% (35/100 subtrees, 4 instances) (2s) ..."
		const provider = Provider.succeed(DataStore, {
			stables: ["id"],
			read: ({ output }) => Effect.succeed(output),
			reconcile: ({ news, session }) =>
				Effect.gen(function* () {
					yield* session.note("private provider diagnostics", { kind: "output" })
					yield* session.note(first, { kind: "status" })
					yield* session.note(next, { kind: "status" })
					yield* Deferred.await(observed).pipe(Effect.timeout("2 seconds"))
					return { id: "views", revision: news.revision, generation: news.generation }
				}),
			delete: () => Effect.void,
		})
		const stack = Alchemy.Stack(
			"CheckfuDeployBackfillQualification",
			{ state: Alchemy.inMemoryState(), providers: provider },
			Effect.gen(function* () {
				yield* DataStore("Checkfu.DomainBackfillRun", { revision: "new", generation: "1" })
				return {}
			}),
		)
		const plan = yield* Alchemist.plan({ stack, operation: "deploy", stage: "staging" })
		yield* applyManagedPlan(plan, "deploy", true, { before: Effect.void, after: Effect.void }).pipe(
			Effect.provide(
				Stdio.layerTest({
					stderr: () =>
						Sink.forEach((chunk) => {
							const line = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
							terminal.push(line)
							return line.includes(first)
								? Deferred.succeed(observed, undefined).pipe(Effect.asVoid)
								: Effect.void
						}),
				}),
			),
		)
		const output = terminal.join("")
		expect(output).toContain("Cloudflare is preparing data indexes")
		expect(output).toContain(first)
		expect(output).not.toContain(next)
		expect(output).not.toContain("private provider diagnostics")
	}).pipe(Effect.scoped, Effect.provide(Alchemist.layer())),
)

it.live("checks both effective image pins captured by the Alchemy plan", () =>
	Effect.gen(function* () {
		const directory = yield* Effect.acquireRelease(
			Effect.promise(() => mkdtemp(join(tmpdir(), "checkfu-apply-config-"))),
			(path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
		)
		const envFile = join(directory, ".env")
		const image = `registry.cloudflare.com/${"a".repeat(32)}/checkfu-sandbox@sha256:${"b".repeat(64)}`
		const differentImage = image.replace(/b+$/, "c".repeat(64))
		const nativeImage = image.replace(/b+$/, "d".repeat(64))
		const stack = Alchemy.Stack(
			"CheckfuConfigQualification",
			{ state: Alchemy.inMemoryState(), providers: Layer.empty },
			Effect.succeed({}),
		)
		for (const [managed, configuredImage, configuredNative] of [
			["1", image, nativeImage],
			["1", image, differentImage],
			["1", differentImage, nativeImage],
			["0", image, nativeImage],
		] as const) {
			yield* Effect.promise(() =>
				writeFile(
					envFile,
					`CHECKFU_MANAGED_DEPLOYMENT=${managed}\nCHECKFU_SANDBOX_IMAGE=${configuredImage}\nCHECKFU_NATIVE_HARNESS_IMAGE=${configuredNative}\n`,
				),
			)
			const checked = yield* Alchemist.plan({
				stack,
				operation: "deploy",
				stage: "staging",
				envFile,
			}).pipe(
				Effect.flatMap((plan) => Effect.result(requirePlannedSandbox(plan, image, nativeImage))),
				Effect.scoped,
			)
			expect(checked._tag).toBe(
				managed === "1" && configuredImage === image && configuredNative === nativeImage
					? "Success"
					: "Failure",
			)
		}
	}).pipe(Effect.scoped, Effect.provide(Alchemist.layer())),
)

it.live(
	"uses real Alchemy plans to preserve data on updates, refuse replacements/deletions even with --yes, and allow explicit destroy and redeploy",
	() =>
		Effect.gen(function* () {
			const dataRoot = yield* Effect.acquireRelease(
				Effect.promise(() => mkdtemp(join(tmpdir(), "checkfu-apply-source-"))),
				(path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
			)
			const source = (key: string) => ({
				revision: key.repeat(40),
				image: `registry.cloudflare.com/${"a".repeat(32)}/checkfu-sandbox@sha256:${key.repeat(64)}`,
				nativeImage: `registry.cloudflare.com/${"a".repeat(32)}/checkfu-sandbox@sha256:${"d".repeat(64)}`,
			})
			const journal = (key: string) => deploymentJournal({ type: "deploy" }, dataRoot, source(key))
			const readJournal = Effect.promise(() => readRevisions(dataRoot))
			const data = new Map<string, string>()
			let creations = 0
			let deletions = 0
			let attempts = 0
			let failUpdate = false
			const provider = Provider.succeed(DataStore, {
				stables: ["id"],
				diff: ({ olds, news }) =>
					Effect.sync(() => {
						if (!isResolved(news)) {
							return undefined
						}
						return olds?.generation !== news.generation ? { action: "replace" as const } : undefined
					}),
				read: ({ output }) => Effect.succeed(output),
				reconcile: ({ news, output }) =>
					Effect.gen(function* () {
						attempts++
						const id = output?.id ?? `store-${++creations}`
						data.set(id, data.get(id) ?? "user-owned notes")
						if (failUpdate) {
							expect(yield* readJournal).toEqual({ applied: source("a"), candidate: source("b") })
							return yield* Effect.fail({
								_tag: "ReconcileFailed",
								message: "provider failed after a write",
							})
						}
						return { id, revision: news.revision, generation: news.generation }
					}),
				delete: ({ output }) =>
					Effect.sync(() => {
						deletions++
						if (output) {
							data.delete(output.id)
						}
					}),
			})
			const state = Alchemy.inMemoryState()
			const stack = (revision: string, generation = "1", includeData = true) =>
				Alchemy.Stack(
					"CheckfuCliQualification",
					{ state, providers: provider },
					Effect.gen(function* () {
						if (includeData) {
							yield* DataStore("Data", { revision, generation })
						}
						return {}
					}),
				)
			const plan = (
				revision: string,
				generation = "1",
				includeData = true,
				operation: "deploy" | "destroy" = "deploy",
			) =>
				Alchemist.plan({
					stack: stack(revision, generation, includeData),
					operation,
					stage: "staging",
				})
			const first = yield* plan("first")
			expect(first.summary.create).toBe(1)
			yield* applyManagedPlan(first, "deploy", true, journal("a"))
			expect(yield* readJournal).toEqual({ applied: source("a"), candidate: null })
			const identity = [...data.keys()][0]
			expect(identity).toBe("store-1")
			data.set("store-1", "notes created after the first deployment")
			const update = yield* plan("second")
			expect(update.summary.update).toBe(1)
			const failedRecord = yield* Effect.result(
				applyManagedPlan(
					update,
					"deploy",
					true,
					deploymentJournal({ type: "deploy" }, join(dataRoot, "invalid"), {
						...source("b"),
						image: "invalid image",
					}),
				),
			)
			expect(failedRecord._tag).toBe("Failure")
			expect(attempts).toBe(1)
			failUpdate = true
			expect(
				(yield* Effect.result(applyManagedPlan(update, "deploy", true, journal("b"))))._tag,
			).toBe("Failure")
			expect(yield* readJournal).toEqual({ applied: source("a"), candidate: source("b") })
			failUpdate = false
			yield* applyManagedPlan(yield* plan("second"), "deploy", true, journal("b"))
			expect(yield* readJournal).toEqual({ applied: source("b"), candidate: null })
			expect([...data]).toEqual([[identity, "notes created after the first deployment"]])
			const repeated = yield* plan("second")
			expect(repeated.summary.noop).toBe(1)
			yield* applyManagedPlan(repeated, "deploy", true, journal("b"))
			for (const destructive of [yield* plan("third", "2"), yield* plan("third", "1", false)]) {
				expect(destructive.summary.replace + destructive.summary.delete).toBe(1)
				const refused = yield* Effect.result(
					applyManagedPlan(destructive, "deploy", true, journal("c")),
				)
				expect(refused._tag).toBe("Failure")
				if (refused._tag === "Failure") {
					expect(refused.failure.message).toContain("Update refused")
				}
				expect(yield* readJournal).toEqual({ applied: source("b"), candidate: null })
				expect(data.get("store-1")).toBe("notes created after the first deployment")
				expect([creations, deletions]).toEqual([1, 0])
			}
			const declined = yield* Effect.flip(
				applyManagedPlan(
					yield* plan("third"),
					"deploy",
					false,
					journal("c"),
					Effect.succeed(false),
				),
			)
			expect(declined.message).toContain("cancelled")
			expect(yield* readJournal).toEqual({ applied: source("b"), candidate: null })
			expect([creations, deletions]).toEqual([1, 0])
			const destroy = yield* plan("second", "1", true, "destroy")
			expect(destroy.summary.delete).toBe(1)
			const ownership = { stage: "staging", owner: "fixture-owner" }
			yield* Effect.promise(() => prepareDestroy(dataRoot, ownership))
			yield* applyManagedPlan(
				destroy,
				"destroy",
				true,
				deploymentJournal({ type: "destroy", stage: ownership.stage }, dataRoot, source("b")),
			)
			expect(yield* readJournal).toEqual({
				applied: source("b"),
				candidate: null,
				destroy: { ...ownership, phase: "confirmed" },
			})
			expect(data.size).toBe(0)
			expect(deletions).toBe(1)
			yield* Effect.promise(() => clearRevisions(dataRoot))
			yield* applyManagedPlan(yield* plan("fresh"), "deploy", true, journal("c"))
			expect([...data.keys()]).toEqual(["store-2"])
		}).pipe(Effect.scoped, Effect.provide(Alchemist.layer())),
)
