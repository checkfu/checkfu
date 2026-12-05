import { CloudflareEnvironment, LiveWorkerProvider, Worker } from "@alchemy.run/cloudflare"
import type { WorkerProps } from "@alchemy.run/cloudflare"
import { makeSourceContext, resolveSource } from "@alchemy.run/cloudflare/Workers"
import { Credentials } from "@distilled.cloud/cloudflare/Credentials"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import type { ResourceBinding } from "alchemy/Resource"
import { Artifacts, createArtifactStore, makeScopedArtifacts } from "alchemy/Artifacts"
import { havePropsChanged } from "alchemy/Diff"
import { Provider } from "alchemy/Provider"
import { Stack } from "alchemy/Stack"
import { Stage } from "alchemy/Stage"
import { sha256, sha256Object } from "alchemy/Util/sha256"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"

const stage = { name: "Checkfu", stage: "offline" }
const accountId = "synthetic-account"
const script = "export class Counter {}"
const compatibility = { date: "2026-11-17", flags: [] }
class CounterServices extends Context.Service<CounterServices, { readonly fixture: true }>()(
	"OfflineCounter",
) {}
const current = {
	kind: "durableObject" as const,
	storage: "sqlite",
	services: Context.make(CounterServices, { fixture: true }),
	constructor: Effect.succeed(Effect.succeed({})),
}
const props: WorkerProps = {
	script,
	compatibility,
	isExternal: true,
	bundle: false,
	workersDev: false,
	exports: { Counter: current },
}
const legacyState = JSON.stringify(props)
const persisted = JSON.parse(legacyState) as WorkerProps
const changedBindings: Array<ResourceBinding<Worker["Binding"]>> = [
	{
		sid: "policy",
		data: { bindings: [{ type: "plain_text", name: "ALCHEMY_CAPABILITIES", text: "changed" }] },
	},
]
const fixtureLayer = LiveWorkerProvider().pipe(Layer.provideMerge(NodeServices.layer))
const metadataHash = (
	bindings: Array<ResourceBinding<Worker["Binding"]>> = [],
	runtime: WorkerProps["compatibility"] = compatibility,
) =>
	sha256Object({
		metadata: {
			accountId,
			stack: stage,
			compatibility: runtime,
			bindings,
			workersDev: { enabled: false, previewsEnabled: false },
		},
	})
const makeOutput = Effect.gen(function* () {
	return {
		accountId,
		workerId: "already-deployed-id",
		workerName: "offline-counter",
		namespace: undefined,
		logpush: undefined,
		url: undefined,
		domain: undefined,
		tags: undefined,
		durableObjectNamespaces: { Counter: "retained-counter" },
		urls: [],
		routes: [],
		crons: [],
		hash: {
			assets: undefined,
			input: undefined,
			additionalWorkspaces: undefined,
			bundle: yield* sha256(script),
			metadata: yield* metadataHash(),
		},
	}
})
const workerDiff = Effect.gen(function* () {
	const { diff } = yield* Provider<Worker>(Worker.Type)
	if (diff === undefined) {
		return yield* Effect.die(new Error("Worker diff is unavailable"))
	}
	return diff
})
const desired = Effect.gen(function* () {
	const compare = yield* workerDiff
	const output = yield* makeOutput
	const diff = (
		news: WorkerProps,
		olds: WorkerProps = persisted,
		newBindings: Array<ResourceBinding<Worker["Binding"]>> = [],
	) =>
		Effect.gen(function* () {
			const selected = yield* compare({
				id: "Counter",
				fqn: "Worker.Counter",
				instanceId: "existing-instance",
				olds,
				news,
				output,
				oldBindings: [],
				newBindings,
			})
			return {
				provider: selected?.action ?? null,
				planned: selected?.action ?? (havePropsChanged(olds, news) ? "update" : "noop"),
			}
		})
	const changedStorage = { ...current, storage: "kv" }
	return {
		baseline: yield* diff(props, props),
		representation: yield* diff(props),
		renamed: yield* diff({ ...props, exports: { Renamed: current } }),
		storageChanged: yield* diff({ ...props, exports: { Counter: changedStorage } }),
		kindChanged: yield* diff({
			...props,
			exports: { Counter: { kind: "workflow", make: () => Effect.succeed(() => Effect.void) } },
		}),
		bindingChanged: yield* diff(props, persisted, changedBindings),
		codeChanged: yield* diff({ ...props, script: script + "\nexport const release = true" }),
	}
})
const withFixture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	effect.pipe(
		Effect.provide(fixtureLayer),
		Effect.provideService(Stage, stage.stage),
		Effect.provideService(
			Credentials,
			Effect.die(new Error("Fixture has no Cloudflare credentials")),
		),
		Effect.provideService(
			HttpClient.HttpClient,
			HttpClient.make(() =>
				Effect.die(new Error("Worker diff fixture attempted a network request")),
			),
		),
		Effect.provideService(Stack, { ...stage, resources: {}, bindings: {}, actions: {} }),
		Effect.provideService(
			CloudflareEnvironment,
			Effect.succeed({
				type: "apiToken",
				accountId,
				apiToken: Redacted.make("synthetic-only"),
				source: { type: "env" },
			}),
		),
	)
it.live("compares persisted Worker export descriptors without their runtime wiring", () =>
	Effect.gen(function* () {
		const plans = yield* withFixture(desired)
		expect(plans.baseline).toEqual({ provider: "noop", planned: "noop" })
		expect(plans.representation).toEqual({ provider: "noop", planned: "noop" })
		expect(plans.renamed.planned).toBe("update")
		expect(plans.storageChanged.planned).toBe("update")
		expect(plans.kindChanged.planned).toBe("update")
		expect(plans.bindingChanged.provider).toBe("update")
		expect(plans.codeChanged.provider).toBe("update")
	}),
)

const bundledCompatibility = { ...compatibility, flags: ["new_module_registry"] }
const activeProps = {
	main: new URL("./helpers/worker-export-plan-entry.ts", import.meta.url).href,
	compatibility: bundledCompatibility,
	workersDev: false,
	exports: { Counter: current },
} satisfies WorkerProps
const rawProps = { ...activeProps, exports: { ...activeProps.exports, Retiring: current } }
const retiringBindings: Array<ResourceBinding<Worker["Binding"]>> = [
	{
		sid: "retirement",
		data: {
			bindings: [{ type: "durable_object_namespace", name: "Retiring", className: "Retiring" }],
			retiringClasses: [{ group: "legacy", className: "Retiring", binding: "Retiring" }],
		},
	},
]
const sourceContext = (props: WorkerProps) =>
	makeSourceContext({
		id: "Counter",
		fqn: "Worker.Counter",
		workerName: "offline-counter",
		props,
		compatibility: bundledCompatibility,
		stack: stage,
	})

it.live("uses the requested effect entry after a raw Worker build or hash", () =>
	withFixture(
		Effect.gen(function* () {
			const source = yield* resolveSource(rawProps)
			const raw = yield* source.build(sourceContext(rawProps))
			const afterBuild = yield* source.build(sourceContext(activeProps))
			expect(afterBuild.hash.bundle).not.toEqual(raw.hash.bundle)
			expect(afterBuild.bundle?.files[0].content).toContain("Counter")
			expect(afterBuild.bundle?.files[0].content).not.toContain("Retiring")

			yield* Effect.gen(function* () {
				const hash = yield* source.hash(sourceContext(rawProps), undefined)
				const afterHash = yield* source.build(sourceContext(activeProps))
				expect(hash.bundle).toEqual(raw.hash.bundle)
				expect(afterHash).toEqual(afterBuild)
			}).pipe(
				Effect.provideService(
					Artifacts,
					makeScopedArtifacts(createArtifactStore(), "Worker.Counter"),
				),
			)
		}).pipe(
			Effect.provideService(
				Artifacts,
				makeScopedArtifacts(createArtifactStore(), "Worker.Counter"),
			),
		),
	),
)

it.live(
	"compares a retired Worker against its effective bundle and keeps updating while a retiring class is hosted",
	() =>
		withFixture(
			Effect.gen(function* () {
				const compare = yield* workerDiff
				const source = yield* resolveSource(activeProps)
				const active = yield* source.hash(sourceContext(activeProps), undefined)
				const raw = yield* source.hash(sourceContext(rawProps), undefined)
				const output = yield* makeOutput
				const filtered = yield* metadataHash(
					[{ sid: "retirement", data: { bindings: [], retiringClasses: [] } }],
					bundledCompatibility,
				)
				const unfiltered = yield* metadataHash(retiringBindings, bundledCompatibility)
				const compareBundle = (
					durableObjectNamespaces: Record<string, string>,
					bundle: string | undefined,
					metadata: string,
				) =>
					compare({
						id: "Counter",
						fqn: "Worker.Counter",
						instanceId: "retained-instance",
						olds: rawProps,
						news: rawProps,
						output: {
							...output,
							durableObjectNamespaces,
							hash: { ...output.hash, bundle, metadata },
						},
						oldBindings: retiringBindings,
						newBindings: retiringBindings,
					})
				const absent = { Counter: "retained-counter" }
				const hosted = { ...absent, Retiring: "live-retiring" }
				expect((yield* compareBundle(absent, active.bundle, filtered))?.action).toBe("noop")
				expect((yield* compareBundle(absent, raw.bundle, filtered))?.action).toBe("update")
				expect((yield* compareBundle(hosted, raw.bundle, unfiltered))?.action).toBe("update")
				expect((yield* compareBundle(hosted, active.bundle, unfiltered))?.action).toBe("update")
			}).pipe(
				Effect.provideService(
					Artifacts,
					makeScopedArtifacts(createArtifactStore(), "Worker.Counter"),
				),
			),
		),
)
