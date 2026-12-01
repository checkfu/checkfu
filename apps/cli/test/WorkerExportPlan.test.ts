import { CloudflareEnvironment, LiveWorkerProvider, Worker } from "@alchemy.run/cloudflare"
import type { WorkerProps } from "@alchemy.run/cloudflare"
import { Credentials } from "@distilled.cloud/cloudflare/Credentials"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { expect, it } from "@effect/vitest"
import type { ResourceBinding } from "alchemy/Resource"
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
const desired = Effect.gen(function* () {
	const { diff: compare } = yield* Provider<Worker>(Worker.Type)
	if (compare === undefined) {
		return yield* Effect.die(new Error("Worker diff is unavailable"))
	}
	const output = {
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
			metadata: yield* sha256Object({
				metadata: {
					accountId,
					stack: stage,
					compatibility,
					bindings: [],
					workersDev: { enabled: false, previewsEnabled: false },
				},
			}),
		},
	}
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
}).pipe(
	Effect.provide(fixtureLayer),
	Effect.provideService(Stage, stage.stage),
	Effect.provideService(
		Credentials,
		Effect.die(new Error("Fixture has no Cloudflare credentials")),
	),
	Effect.provideService(
		HttpClient.HttpClient,
		HttpClient.make(() => Effect.die(new Error("Worker diff fixture attempted a network request"))),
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
		const plans = yield* desired
		expect(plans.baseline).toEqual({ provider: "noop", planned: "noop" })
		expect(plans.representation).toEqual({ provider: "noop", planned: "noop" })
		expect(plans.renamed.planned).toBe("update")
		expect(plans.storageChanged.planned).toBe("update")
		expect(plans.kindChanged.planned).toBe("update")
		expect(plans.bindingChanged.provider).toBe("update")
		expect(plans.codeChanged.provider).toBe("update")
	}),
)
