import * as Cloudflare from "@alchemy.run/cloudflare"
import type { HarnessSession } from "@checkfu/harnesses"
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import { NATIVE_RELAY_CONVERSATION_HEADER } from "../Workspace/MachineEgress.ts"
import type { ErasableHarnessSession } from "./ErasableSession.ts"

export type HarnessTurnWorker = {
	readonly [Method in Exclude<keyof ErasableHarnessSession, "alarm" | "watchPreviews">]: (
		session: string,
		...args: Parameters<ErasableHarnessSession[Method]>
	) => ReturnType<ErasableHarnessSession[Method]>
}

export class AlternateHarnessWorker extends Cloudflare.Worker<
	AlternateHarnessWorker,
	HarnessTurnWorker & Pick<HarnessSession, "watchPreviews">
>()("AlternateHarnessWorker") {}

export const WORKSPACE_RELAY_CALLER = "workspace-relay"

interface RelayFetcher {
	readonly fetch: (request: Request) => Promise<Response>
}

const isRelayFetcher = (value: unknown): value is RelayFetcher =>
	Predicate.isObject(value) &&
	Predicate.hasProperty(value, "fetch") &&
	typeof value.fetch === "function"

export const bindAlternateRelay = Effect.gen(function* () {
	const self = yield* Cloudflare.Worker
	const worker = yield* Cloudflare.Worker.ref(AlternateHarnessWorker)
	const binding = `${worker.LogicalId}Relay`
	yield* self.bind`${worker}Relay`({
		bindings: [
			{
				type: "service",
				name: binding,
				service: worker.workerName,
				props: { caller: WORKSPACE_RELAY_CALLER },
			},
		],
	})
	const env = yield* Cloudflare.Workers.WorkerEnvironment
	return (conversation: string, request: Request): Promise<Response> => {
		const target: unknown = env[binding]
		if (!isRelayFetcher(target)) {
			return Promise.resolve(
				new Response("The native harness relay binding is unavailable.", { status: 503 }),
			)
		}
		const headers = new Headers(request.headers)
		headers.set(NATIVE_RELAY_CONVERSATION_HEADER, conversation)
		return target.fetch(new Request(request, { headers }))
	}
})
