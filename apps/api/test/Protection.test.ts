import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { describe, expect, it, vi } from "@effect/vitest"
import * as Alchemy from "alchemy"
import * as Alchemist from "alchemy/Alchemist"
import type { ResourceState } from "alchemy/State"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Option from "effect/Option"
import {
	DurableObjectDeletionRefused,
	MissingStackStateError,
	PRODUCTION_STAGE,
	RETIRED_DURABLE_OBJECTS,
	inProduction,
	keepDurableObjects,
	protectInProduction,
} from "../src/Protection.ts"

const policyOn = (stage: string) =>
	Effect.serviceOption(Alchemy.RemovalPolicy.RemovalPolicy).pipe(
		protectInProduction,
		Effect.provideService(Alchemy.Stage, stage),
		Effect.map(Option.getOrUndefined),
	)

const doBinding = (className: string, scriptName?: string) => ({
	sid: className,
	data: {
		bindings: [
			{
				type: "durable_object_namespace",
				name: className,
				className,
				...(scriptName === undefined ? {} : { scriptName }),
			},
		],
	},
})

interface WorkerAttrOverride {
	readonly workerName?: string
	readonly durableObjectNamespaces?: Readonly<Record<string, string>>
}

interface WorkerRowOverride {
	readonly status?: ResourceState["status"]
	readonly bindings?: ReadonlyArray<unknown>
	readonly attr?: WorkerAttrOverride
	readonly old?: {
		readonly bindings?: ReadonlyArray<unknown>
		readonly attr?: WorkerAttrOverride
	}
}

const makeWorkerStateRow = (
	fqn: string,
	classes: ReadonlyArray<string>,
	override?: WorkerRowOverride,
): ResourceState =>
	({
		resourceType: "Cloudflare.Worker",
		fqn,
		status: override?.status ?? "created",
		props: {},
		attr: override?.attr ?? {
			durableObjectNamespaces: Object.fromEntries(classes.map((name) => [name, `ns-${name}`])),
		},
		bindings: override?.bindings ?? classes.map((name) => doBinding(name)),
		...(override?.old === undefined ? {} : { old: override.old }),
	}) as unknown as ResourceState

const dummyWorkerMain = import.meta.resolve("../src/Protection.ts")

const planWithGuard = (
	stage: string,
	classes: Readonly<Record<string, ReadonlyArray<string>>>,
	retired: Readonly<Record<string, string>> = {},
	rows: Readonly<Record<string, WorkerRowOverride>> = {},
	extraDoBindings: ReadonlyArray<{
		readonly name: string
		readonly className: string
		readonly renamedFrom?: string
	}> = [],
	devMode = false,
	retiredRegistry?: string,
) =>
	Effect.gen(function* () {
		const scratch = yield* Effect.acquireRelease(
			Effect.promise(() => mkdtemp(join(tmpdir(), "checkfu-protection-"))),
			(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
		)
		yield* Effect.acquireRelease(
			Effect.sync(() => vi.stubEnv("ALCHEMY_HOME", join(scratch, "home"))),
			() => Effect.sync(() => vi.unstubAllEnvs()),
		)
		const doEnv = Object.fromEntries([
			[
				"SESSION",
				Cloudflare.DurableObject("Checkfu.SessionAggregate", {
					className: "Checkfu.SessionAggregate",
					storage: "sqlite",
				}),
			],
			[
				"AGENT",
				Cloudflare.DurableObject("Checkfu.AgentAggregate", {
					className: "Checkfu.AgentAggregate",
					storage: "sqlite",
				}),
			],
			...extraDoBindings.map((extra) => [
				extra.name,
				extra.renamedFrom === undefined
					? Cloudflare.DurableObject(extra.className, {
							className: extra.className,
							storage: "sqlite",
						})
					: Cloudflare.DurableObject(extra.className, {
							className: extra.className,
							storage: "sqlite",
							renamedFrom: extra.renamedFrom,
						}),
			]),
		])
		const stateRows: Record<string, ResourceState> = Object.fromEntries(
			Object.entries(classes).map(([fqn, names]): [string, ResourceState] => [
				fqn,
				makeWorkerStateRow(fqn, names, rows[fqn]),
			]),
		)
		const body = Effect.gen(function* () {
			yield* Cloudflare.Worker("ApiWorker", {
				main: dummyWorkerMain,
				compatibility: { date: "2026-11-17" },
				env: doEnv,
			})
			yield* inProduction(
				keepDurableObjects(
					retired,
					retiredRegistry === undefined ? undefined : { retiredRegistry },
				),
			)
			return { ok: true }
		})
		const stack = Alchemy.Stack(
			"Checkfu",
			{
				providers: Cloudflare.providers(),
				state: Alchemy.inMemoryState({ Checkfu: { [stage]: stateRows } }),
			},
			body,
		)
		const exit = yield* stack.pipe(
			Effect.provideService(Alchemy.Stage, stage),
			Effect.scoped,
			Effect.provideService(Alchemy.AlchemyContext, {
				dotAlchemy: join(scratch, "project"),
				dev: devMode,
				adopt: false,
			}),
			Effect.provideService(
				FetchHttpClient.Fetch,
				async () => new Response("no network in protection test", { status: 503 }),
			),
			Effect.provide(Alchemist.layer()),
			Effect.exit,
		)
		return Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "guard accepted"
	}).pipe(Effect.scoped)

describe("protectInProduction", () => {
	it.effect("protects resources on the production stage only", () =>
		Effect.gen(function* () {
			expect(yield* policyOn(PRODUCTION_STAGE)).toBe("protect")
			for (const stage of ["staging", "dev_andrew", "Production", "production-copy"]) {
				expect([stage, yield* policyOn(stage)]).toEqual([stage, undefined])
			}
		}),
	)
})

describe("keepDurableObjects", () => {
	it.live("allows production plans that keep or rename all hosted Durable Object classes", () =>
		Effect.gen(function* () {
			expect(Object.keys(RETIRED_DURABLE_OBJECTS).every((key) => key.includes("/"))).toBe(true)
			const kept = yield* planWithGuard(PRODUCTION_STAGE, {
				ApiWorker: ["Checkfu.SessionAggregate", "Checkfu.AgentAggregate"],
			})
			expect(kept).not.toContain("Deploy refused")

			const renamed = yield* planWithGuard(
				PRODUCTION_STAGE,
				{ ApiWorker: ["Checkfu.SessionAggregate", "Checkfu.OldAggregate"] },
				{},
				{},
				[
					{
						name: "NEW_AGG",
						className: "Checkfu.NewAggregate",
						renamedFrom: "Checkfu.OldAggregate",
					},
				],
			)
			expect(renamed).not.toContain("Deploy refused")
		}),
	)

	it.live(
		"refuses a production deploy that drops a Durable Object class unless retired or non-prod",
		() =>
			Effect.gen(function* () {
				const hosted = {
					ApiWorker: [
						"Checkfu.SessionAggregate",
						"Checkfu.AgentAggregate",
						"Checkfu.DroppedAggregate",
					],
				}
				const refused = yield* planWithGuard(PRODUCTION_STAGE, hosted)
				expect(refused).toContain(DurableObjectDeletionRefused.name)
				expect(refused).toContain("Deploy refused")
				expect(refused).toContain("ApiWorker/Checkfu.DroppedAggregate")
				expect(refused).toContain("RETIRED_DURABLE_OBJECTS in apps/api/src/Protection.ts")
				expect(refused).not.toContain("Checkfu.SessionAggregate")

				const customHint = yield* planWithGuard(
					PRODUCTION_STAGE,
					hosted,
					{},
					{},
					[],
					false,
					"RETIRED_DURABLE_OBJECTS in custom.ts",
				)
				expect(customHint).toContain("RETIRED_DURABLE_OBJECTS in custom.ts")

				const retiredOk = yield* planWithGuard(PRODUCTION_STAGE, hosted, {
					"ApiWorker/Checkfu.DroppedAggregate": "migrated to SessionAggregate",
				})
				expect(retiredOk).not.toContain("Deploy refused")

				const stagingOk = yield* planWithGuard("staging", hosted)
				expect(stagingOk).not.toContain("Deploy refused")

				const devModeOk = yield* planWithGuard(PRODUCTION_STAGE, hosted, {}, {}, [], true)
				expect(devModeOk).not.toContain("Deploy refused")
			}),
	)

	it.live(
		"counts half-deployed updating classes and ignores cross-Worker Durable Object bindings",
		() =>
			Effect.gen(function* () {
				const halfDeployed = yield* planWithGuard(
					PRODUCTION_STAGE,
					{ ApiWorker: ["Checkfu.SessionAggregate"] },
					{},
					{
						ApiWorker: {
							status: "updating",
							bindings: [doBinding("Checkfu.HalfDeployedAggregate")],
							old: {
								bindings: [doBinding("Checkfu.SessionAggregate")],
								attr: { durableObjectNamespaces: { "Checkfu.SessionAggregate": "ns" } },
							},
						},
					},
				)
				expect(halfDeployed).toContain("ApiWorker/Checkfu.HalfDeployedAggregate")

				const legacy = yield* planWithGuard(
					PRODUCTION_STAGE,
					{ ApiWorker: ["Checkfu.DroppedAggregate"] },
					{},
					{ ApiWorker: { attr: {} } },
				)
				expect(legacy).toContain("ApiWorker/Checkfu.DroppedAggregate")

				const settled = yield* planWithGuard(
					PRODUCTION_STAGE,
					{ ApiWorker: ["Checkfu.SessionAggregate"] },
					{},
					{
						ApiWorker: {
							bindings: [
								doBinding("Checkfu.SessionAggregate"),
								doBinding("Checkfu.OmittedAggregate"),
							],
						},
					},
				)
				expect(settled).not.toContain("Deploy refused")

				const workerName = "checkfu-api-production"
				const crossWorkerAllowed = yield* planWithGuard(
					PRODUCTION_STAGE,
					{ ApiWorker: ["Checkfu.SessionAggregate", "SessionHost"] },
					{},
					{
						ApiWorker: {
							bindings: [
								doBinding("Checkfu.SessionAggregate"),
								doBinding("SessionHost", "checkfu-sessionhostworker-production"),
							],
							attr: {
								workerName,
								durableObjectNamespaces: {
									"Checkfu.SessionAggregate": "ns-sess",
									SessionHost: "ns-host",
								},
							},
						},
					},
				)
				expect(crossWorkerAllowed).not.toContain("Deploy refused")
			}),
	)

	it.effect("fails closed with MissingStackStateError when invoked without State", () =>
		Effect.gen(function* () {
			const fakeStack = {
				name: "Checkfu",
				stage: PRODUCTION_STAGE,
				resources: {},
				bindings: {},
				actions: {},
			} as unknown as Alchemy.StackSpec<never>
			const exit = yield* keepDurableObjects({}).pipe(
				Effect.provideService(Alchemy.Stack, fakeStack),
				Effect.exit,
			)
			expect(Exit.isFailure(exit)).toBe(true)
			if (Exit.isFailure(exit)) {
				expect(Cause.pretty(exit.cause)).toContain(MissingStackStateError.name)
			}
		}),
	)
})
