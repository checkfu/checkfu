import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Struct from "effect/Struct"
import type { ApiCalls, ArtifactVersionNotReady, CredentialAccess } from "./ApiCalls.ts"
import type { ArtifactObjects } from "./Artifacts/ArtifactObjects.do.ts"
import type { FileObjects } from "./Files/FileObjects.do.ts"
import type { SessionDO } from "./Session/SessionDoDef.ts"
import type { AutomationDO } from "./Workflow/Automation.do.ts"
import type { AutomationRunDO } from "./Workflow/AutomationRun.do.ts"
import type { WorkflowOutputObjects } from "./Workflow/WorkflowOutputObjects.do.ts"

export type { ArtifactVersionNotReady, CredentialAccess }

type Calls = typeof ApiCalls

type ErrorOf<Call> = Call extends { readonly error: { readonly Type: infer Failure } }
	? Failure
	: never

export type ApiShape = {
	readonly [Method in keyof Calls]: (
		...args: Calls[Method]["args"]["Type"]
	) => Effect.Effect<Calls[Method]["result"]["Type"], ErrorOf<Calls[Method]>>
}

/** The public API Worker; it also hosts each session's `SessionDO`, which harnesses call directly. */
export class ApiWorker extends Cloudflare.Worker<
	ApiWorker,
	ApiShape,
	SessionDO | ArtifactObjects | FileObjects | WorkflowOutputObjects | AutomationDO | AutomationRunDO
>()("ApiWorker") {}

export type ApiCaller = "harness" | "app"

export const bindApiAs = <R>(caller: ApiCaller, api: Effect.Effect<Cloudflare.Worker, never, R>) =>
	Effect.gen(function* () {
		const self = yield* Cloudflare.Worker
		const worker = yield* api
		yield* self.bind`${worker}`({
			bindings: [
				{ type: "service", name: worker.LogicalId, service: worker.workerName, props: { caller } },
			],
		})
		return Cloudflare.Workers.makeRpcStub<ApiShape>(
			Effect.map(Cloudflare.Workers.WorkerEnvironment, Struct.get(worker.LogicalId)),
		)
	})

export const calledBy =
	(allowed: ApiCaller) =>
	<A, E, R>(call: Effect.Effect<A, E, R>) =>
		Effect.flatMap(Cloudflare.WorkerExecutionContext, (ctx) =>
			Effect.flatMap(ctx.props, ({ caller }) =>
				caller === allowed
					? call
					: Effect.die(new Error(`Only the ${allowed} Worker may make this call.`)),
			),
		)
