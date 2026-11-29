import Checkfu, { CheckfuClient, NotFoundError } from "@checkfu/sdk"
import type { BodyOf, JsonAgent, JsonSession, JsonSessionEvent, Op } from "@checkfu/sdk"
import { CheckfuApi } from "@checkfu/sdk/Api"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"

const body: BodyOf<Op<"agents.create">> = { name: "Published SDK", model: "gpt-4o-mini" }
const client = new Checkfu({ apiKey: "type-check", baseUrl: "https://example.com" })
const created = async (): Promise<JsonAgent> =>
	client.waitForPending(await client.agents.create(body))
const sessionHistory = async (
	sessionId: string,
): Promise<{ readonly session: JsonSession; readonly events: ReadonlyArray<JsonSessionEvent> }> => {
	const session = await client.sessions.retrieve(sessionId)
	const history = await client.sessions.events.list(session.id)
	return { session, events: history.data }
}
const error = new NotFoundError({ status: 404, message: "Missing" })
const yielded: Effect.Effect<never, NotFoundError> = error
type PromiseRedeliveryOptions = NonNullable<
	Parameters<typeof client.webhooks.deliveries.redeliver>[2]
>
type EffectClient = typeof CheckfuClient.Service
type EffectRedeliveryOptions = NonNullable<
	Parameters<EffectClient["webhooks"]["deliveries"]["redeliver"]>[2]
>
const redeliveryForbidsKey: [
	PromiseRedeliveryOptions["idempotencyKey"],
	EffectRedeliveryOptions["idempotencyKey"],
] extends [undefined, undefined]
	? true
	: false = true
type PromiseFileOptions = NonNullable<Parameters<typeof client.files.content>[1]>
type EffectFileOptions = NonNullable<Parameters<EffectClient["files"]["content"]>[1]>
const fileContentForbidsKey: [
	PromiseFileOptions["idempotencyKey"],
	EffectFileOptions["idempotencyKey"],
] extends [undefined, undefined]
	? true
	: false = true
const responseType = () =>
	client.webhooks.deliveries
		.redeliver("whe_test", "wdel_old", {
			headers: { "x-trace": "type-check" },
			signal: new AbortController().signal,
			idempotencyKey: undefined,
		})
		.withResponse()
const program = Effect.gen(function* () {
	const effectClient = yield* CheckfuClient
	const delivery = yield* effectClient.webhooks.deliveries.redeliver("whe_test", "wdel_old", {
		withResponse: true,
	})
	yield* effectClient.agents.create(body, { idempotencyKey: "type-check" })
	return { id: delivery.data.id, status: delivery.status }
})
const promiseWaits = async (sessionId: string) => {
	for await (const event of await client.sessions.events.stream(sessionId)) {
		if (event.type === "session.status_terminated") {
			break
		}
		if (event.type === "session.status_idle") {
			return event.stop_reason.type === "requires_action"
				? {
						waiting: event.stop_reason.event_ids,
						resume: () => client.sessions.events.stream(sessionId, { after: event.seq }),
					}
				: undefined
		}
	}
	return undefined
}
const effectWaits = (sessionId: string) =>
	Effect.gen(function* () {
		const effectClient = yield* CheckfuClient
		const event = yield* effectClient.sessions.events.stream(sessionId).pipe(
			Stream.filter(
				(event) =>
					event.type === "session.status_idle" || event.type === "session.status_terminated",
			),
			Stream.runHead,
		)
		if (
			event._tag === "Some" &&
			event.value.type === "session.status_idle" &&
			event.value.stop_reason.type === "requires_action"
		) {
			return {
				waiting: event.value.stop_reason.event_ids,
				resume: () => effectClient.sessions.events.stream(sessionId, { after: event.value.seq }),
			}
		}
	})
const transferFile = async (bytes: Uint8Array): Promise<Uint8Array> => {
	const uploaded = await client.files.upload({ body: bytes, filename: "bytes.bin" })
	return Effect.runPromise(
		Effect.gen(function* () {
			const sdk = yield* CheckfuClient
			return yield* sdk.files.content(uploaded.id)
		}).pipe(
			Effect.provide(
				CheckfuClient.layerFetch({ apiKey: "type-check", baseUrl: "https://example.com" }),
			),
		),
	)
}
const artifactBytes = (artifactId: string, version: number): Promise<Uint8Array> =>
	client.artifacts.versions.content(artifactId, version, { file: "assets/image.bin" })
const vaultErased = async (vaultId: string): Promise<boolean> => {
	const vault = await client.vaults.delete(vaultId)
	return vault.secrets === "erased"
}
const credentialErased = async (vaultId: string, credentialId: string): Promise<boolean> => {
	const credential = await client.vaults.credentials.delete(vaultId, credentialId)
	return credential.custody === "erased"
}
export {
	CheckfuApi,
	created,
	sessionHistory,
	yielded,
	program,
	promiseWaits,
	effectWaits,
	redeliveryForbidsKey,
	fileContentForbidsKey,
	responseType,
	transferFile,
	artifactBytes,
	vaultErased,
	credentialErased,
}
