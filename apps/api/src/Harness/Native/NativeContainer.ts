import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	MAX_NATIVE_REQUEST_BYTES,
	NATIVE_HARNESS_PORT,
	NATIVE_FAILURE_HEADER,
	NativeFailureReason,
	NativeStepRequest,
	NativeStepResult,
} from "@checkfu/native-harness/protocol"
import * as Config from "effect/Config"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import { fileURLToPath } from "node:url"

export const nativeImageProps = Effect.gen(function* () {
	const schedulingPolicy = "durable_object" as const
	const managed = yield* Config.Boolean("CHECKFU_MANAGED_DEPLOYMENT").pipe(
		Config.withDefault(false),
	)
	if (managed) {
		const image = yield* Config.NonEmptyString("CHECKFU_NATIVE_HARNESS_IMAGE")
		return { schedulingPolicy, image }
	}
	return {
		schedulingPolicy,
		context: fileURLToPath(new URL("../../../../../", import.meta.url)),
		dockerfile: "packages/native-harness/Dockerfile",
	}
})

export class NativeHarnessMachine extends Cloudflare.Container<NativeHarnessMachine>()(
	"NativeHarnessMachine",
	nativeImageProps,
) {}

class NativeContainerUnavailable extends Data.TaggedError("NativeContainerUnavailable")<{
	readonly reason: "relay_missing" | "request_too_large" | "step_refused" | "response_invalid"
}> {}

const machineTokenKey = "native-machine-token"
const machineIdleMs = 30_000
const activeIdleMs = 180_000
const limit = new TextEncoder()
const encodeStep = Schema.encodeSync(Schema.fromJsonString(NativeStepRequest))
const decodeStep = Schema.decodeUnknownEffect(Schema.fromJsonString(NativeStepResult))

export const makeNativeContainer = (
	state: Cloudflare.DurableObjectState["Service"],
	machine: Cloudflare.ContainerClient,
) =>
	Effect.gen(function* () {
		const port = yield* machine.getTcpPort(NATIVE_HARNESS_PORT)
		const startup = yield* Semaphore.make(1)
		const random = yield* SecureRandom.SecureRandom
		const session = state.raw.id.name
		const storage = state.raw.storage

		const controlToken = Effect.gen(function* () {
			const retained = storage.kv.get<string>(machineTokenKey)
			const running = yield* machine.running
			if (running && retained !== undefined) {
				return retained
			}
			if (running) {
				yield* machine.destroy()
			}
			storage.kv.delete(machineTokenKey)
			const owner = state.exports.default
			if (owner === undefined || session === undefined) {
				return yield* new NativeContainerUnavailable({ reason: "relay_missing" })
			}
			const token = yield* random.uuidV4()
			const egress = yield* owner({ props: { sandbox: session } })
			yield* machine.start({
				enableInternet: false,
				instance: "standard-1",
				env: { CHECKFU_NATIVE_CONTROL_TOKEN: token },
			})
			yield* Effect.onError(
				Effect.andThen(
					machine.interceptAllOutboundHttp(egress),
					machine.setInactivityTimeout(machineIdleMs),
				),
				() => Effect.ignore(machine.destroy()),
			)
			storage.kv.put(machineTokenKey, token)
			return token
		}).pipe(Semaphore.withPermits(startup, 1))
		const stop = Effect.sync(() => storage.kv.delete(machineTokenKey)).pipe(
			Effect.andThen(machine.destroy()),
			Semaphore.withPermits(startup, 1),
		)

		return {
			step: (request: NativeStepRequest) =>
				Effect.gen(function* () {
					const body = encodeStep(request)
					if (limit.encode(body).byteLength > MAX_NATIVE_REQUEST_BYTES) {
						return yield* new NativeContainerUnavailable({ reason: "request_too_large" })
					}
					const token = yield* controlToken
					yield* machine.setInactivityTimeout(activeIdleMs)
					const response = yield* port.fetch(
						HttpClientRequest.post("http://engine/step").pipe(
							HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
							HttpClientRequest.bodyText(body, "application/json"),
						),
					)
					if (response.status !== 200) {
						const reason = response.headers[NATIVE_FAILURE_HEADER]
						yield* Effect.logWarning("Native engine step refused", {
							harness: request.harness,
							step: request.results.length + 1,
							status: response.status,
							reason: Schema.is(NativeFailureReason)(reason) ? reason : "transport",
						})
						return yield* new NativeContainerUnavailable({ reason: "step_refused" })
					}
					return yield* decodeStep(yield* response.text).pipe(
						Effect.mapError(() => new NativeContainerUnavailable({ reason: "response_invalid" })),
					)
				}).pipe(
					Effect.ensuring(Effect.ignore(machine.setInactivityTimeout(machineIdleMs))),
					Effect.onInterrupt(() => Effect.ignore(stop)),
				),
		}
	}).pipe(Effect.provide(SecureRandom.layerWebCrypto))
