import Checkfu, { CheckfuClient, NotFoundError, secret } from "@checkfu/sdk"
import type { BodyOf, JsonAgent, JsonSession, JsonSessionEvent, Op } from "@checkfu/sdk"
import { CheckfuApi } from "@checkfu/sdk/Api"
import { CustomHarnessRequest, CustomHarnessResponse } from "@checkfu/sdk/CustomHarness"
import { createFetchClient } from "@checkfu/sdk/fetch"
import { AgentId, ArtifactId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"

const body: BodyOf<Op<"agents.create">> = { name: "Published SDK", model: "gpt-4o-mini" }
const client = new Checkfu({ apiKey: "type-check", baseURL: "https://example.com" })
export const channelsAndSchedules = (
	channel_id: string,
	session_id: string,
	schedule_id: string,
) => {
	const request = createFetchClient()
	const removeChannel: Promise<{ readonly id: string; readonly type: "channel_deleted" }> = request(
		"channels.delete",
		{ path: { channel_id } },
	)
	const createChannel = client.channels.create({
		channel_type: "http",
		name: "Support",
		agent_id: AgentId.make("agent_fixture"),
		signing_secret: secret("channel-fixture-secret"),
	})
	const retrieveChannel = client.channels.retrieve(channel_id)
	const updateChannel = client.channels.update(channel_id, { status: "paused" })
	const createSchedule = client.sessions.schedules.create(session_id, {
		name: "Daily check",
		prompt: "Review open tasks.",
		schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
	})
	const triggerSchedule = client.sessions.schedules.trigger(session_id, schedule_id)
	return {
		removeChannel,
		createChannel,
		retrieveChannel,
		updateChannel,
		createSchedule,
		triggerSchedule,
	}
}
const created = (): Promise<JsonAgent> => client.agents.create(body)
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

type StartSession = BodyOf<Op<"sessions.create">>
type ArtifactMount = Extract<
	NonNullable<StartSession["resources"]>[number],
	{ readonly type: "artifact" }
>
const rejectsMissingId: Omit<ArtifactMount, "artifact_id"> extends ArtifactMount ? true : false =
	false
const keepsDiscriminator: ArtifactMount["type"] = "artifact"
const keepsResponseId: Record<never, never> extends Pick<JsonSession, "id"> ? true : false = false
type CredentialToken = NonNullable<BodyOf<Op<"vaults.credentials.update">>["token"]>
const acceptsPlainSecret: string extends CredentialToken ? true : false = true
const sessionDraft = (
	mountPath: string | undefined,
	version: number | undefined,
): StartSession => ({
	agent: { type: "agent", id: "agent_fixture", version },
	environment_id: "env_fixture",
	resources: [
		{ type: "artifact", artifact_id: ArtifactId.make("art_fixture"), mount_path: mountPath },
	] as const,
	initial_events: undefined,
	title: null,
})
const promiseNestedOptions = async (path: string | undefined): Promise<string> => {
	const session = await client.sessions.create(sessionDraft(path, undefined))
	await client.vaults.credentials.update("vcrd_fixture", {
		vault_id: "vlt_fixture",
		token: undefined,
	})
	return session.id
}
const effectNestedOptions = Effect.gen(function* () {
	const sdk = yield* CheckfuClient
	const result = yield* sdk.sessions.create(sessionDraft(undefined, undefined))
	yield* sdk.vaults.credentials.update("vcrd_fixture", {
		vault_id: "vlt_fixture",
		token: Redacted.make("secret-value"),
	})
	return result.id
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
				CheckfuClient.layerFetch({ apiKey: "type-check", baseURL: "https://example.com" }),
			),
		),
	)
}
const artifactBytes = (artifactId: string, version: number): Promise<Uint8Array> =>
	client.artifacts.versions.bytes(artifactId, version, { file: "assets/image.bin" })
const streamedFile = (fileId: string): Promise<ReadableStream<Uint8Array> | null> =>
	client.files.content(fileId).then((response) => response.body)
const vaultDeleted = async (vaultId: string): Promise<boolean> => {
	const vault = await client.vaults.delete(vaultId)
	return vault.type === "vault_deleted"
}
const credentialDeleted = async (vaultId: string, credentialId: string): Promise<boolean> => {
	const credential = await client.vaults.credentials.delete(credentialId, { vault_id: vaultId })
	return credential.type === "vault_credential_deleted"
}
const customHarnessStep = (body: unknown): CustomHarnessResponse => {
	const request: CustomHarnessRequest = Schema.decodeUnknownSync(CustomHarnessRequest)(body)
	return Schema.decodeSync(CustomHarnessResponse)({
		version: request.version,
		type: "reply",
		text: "Saved.",
	})
}
export {
	CheckfuApi,
	customHarnessStep,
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
	streamedFile,
	vaultDeleted,
	credentialDeleted,
	rejectsMissingId,
	keepsDiscriminator,
	keepsResponseId,
	acceptsPlainSecret,
	promiseNestedOptions,
	effectNestedOptions,
}
