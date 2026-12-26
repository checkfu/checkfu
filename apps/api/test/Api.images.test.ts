import type {
	Api,
	AssistantMessage,
	ImageContent,
	Model,
	TranscriptContext,
} from "@earendil-works/pi-ai"
import { MAX_IMAGE_INPUT_BYTES as HARNESS_MAX_IMAGE_INPUT_BYTES } from "@checkfu/pi/session-protocol"
import {
	DEFAULT_WORKSPACE_ID,
	MAX_IMAGE_INPUT_BYTES,
	ProviderCredentialId,
} from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Schedule from "effect/Schedule"
import { BEARER_KEY_ROUTE } from "@checkfu/pi/catalog-providers"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { statusOf } from "../src/Http/Api.ts"
import { ObjectUpdating } from "../src/Placement.ts"
import type { SessionClientService } from "../src/Session/SessionClient.ts"
import { ResizeMessageImage, requireImageInput } from "../src/Http/MessageImages.ts"
import { checkImageInputSupport } from "../src/Session/ImageInputs.ts"
import { ModelImageSupport } from "../src/Session/ModelImageSupport.ts"
import { FileStoreError } from "../src/Files/FileStore.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { makeProviderCredentialTestStore } from "./helpers/ProviderCredentialTestStore.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	TEST_RUNTIME,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

const JPEG = btoa(
	String.fromCharCode(
		0xff,
		0xd8,
		0xff,
		0xe0,
		0x00,
		0x10,
		0x4a,
		0x46,
		0x49,
		0x46,
		0x00,
		0x01,
		0xff,
		0xd9,
	),
)

const LOOKUP = {
	type: "custom",
	name: "take_screenshot",
	description: "Takes a screenshot in the caller's app",
	input_schema: { type: "object", properties: {} },
}

interface Event {
	readonly id: string
	readonly type: string
	readonly content?: ReadonlyArray<{
		readonly type: string
		readonly text?: string
		readonly file_id?: string
		readonly media_type?: string
	}>
	readonly stop_reason?: { readonly type: string }
	readonly error?: { readonly type: string; readonly message: string }
}

type Call = (
	method: string,
	path: string,
	payload?: unknown,
) => Effect.Effect<{ readonly status: number; readonly retry: string | null; readonly body: any }>

const imagesOf = (context: TranscriptContext, role: "user" | "toolResult") =>
	context.messages
		.filter((message) => message.role === role)
		.flatMap((message) =>
			typeof message.content === "string"
				? []
				: message.content.filter((part): part is ImageContent => part.type === "image"),
		)

let release: () => void = () => undefined
let held: Promise<void> = Promise.resolve()

const world = async (
	body: (
		call: Call,
		contexts: ReadonlyArray<TranscriptContext>,
		upload: (content_type: string, bytes: Uint8Array<ArrayBuffer>) => Effect.Effect<{ id: string }>,
		files: ReturnType<typeof makePiDurableTestLayer>["fileStore"],
	) => Effect.Effect<void>,
	resize?: typeof ResizeMessageImage.Service,
	wrapSessionClient?: (client: SessionClientService) => SessionClientService,
) => {
	const contexts: Array<TranscriptContext> = []
	const script = async (
		model: Model<Api>,
		context: TranscriptContext,
	): Promise<AssistantMessage> => {
		contexts.push(context)
		const last = context.messages.at(-1)
		const text =
			last?.role !== "user"
				? ""
				: typeof last.content === "string"
					? last.content
					: last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
		if (text === "hold") {
			await held
		}
		if (text === "screenshot") {
			return {
				...makeAssistantReply(model, null, "", 1, 1),
				content: [{ type: "toolCall", id: "c1", name: "take_screenshot", arguments: {} }],
				stopReason: "toolUse",
			}
		}
		return makeAssistantReply(model, null, "seen", 1, 1)
	}
	const harness = makePiDurableTestLayer(script, {
		...(wrapSessionClient === undefined ? {} : { wrapSessionClient }),
		env: {
			CHECKFU_API_KEY: TEST_API_KEY,
			OPENAI_API_KEY: "sk-openai-test",
			OPENROUTER_API_KEY: "sk-openrouter-test",
		},
		mcpTools: [],
	})
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(ResizeMessageImage, resize),
				)
				const call: Call = (method, path, payload) =>
					Effect.gen(function* () {
						const res = yield* sendRequest(apiFetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(payload === undefined ? {} : { body: payload }),
						})
						const text = yield* Effect.promise(() => res.text())
						return {
							status: res.status,
							retry: res.headers.get("x-should-retry"),
							body: text.length === 0 ? null : JSON.parse(text),
						}
					})
				const upload = (content_type: string, bytes: Uint8Array<ArrayBuffer>) =>
					Effect.flatMap(
						Effect.map(
							apiFetch.pipe(
								Effect.provideService(
									HttpServerRequest.HttpServerRequest,
									HttpServerRequest.fromWeb(
										new Request(
											`http://localhost/v1/files?filename=upload&content_type=${encodeURIComponent(content_type)}`,
											{
												method: "POST",
												headers: {
													...AUTH_HEADERS,
													"content-type": content_type,
													"content-length": String(bytes.byteLength),
												},
												body: new Blob([bytes]),
											},
										),
									),
								),
								Effect.provideService(RuntimeContext, TEST_RUNTIME),
							),
							HttpServerResponse.toWeb,
						),
						(response) => Effect.promise(() => response.json() as Promise<{ id: string }>),
					)
				yield* body(call, contexts, upload, harness.fileStore)
			}).pipe(Effect.scoped, Effect.provide(harness.layer)),
		)
	} finally {
		await harness.closeAll()
	}
}

const session = (call: Call, model = "gpt-4o-mini") =>
	Effect.gen(function* () {
		const agent = yield* call("POST", "/v1/agents", { name: "Viewer", model, tools: [LOOKUP] })
		expect(agent.status, JSON.stringify(agent.body)).toBe(201)
		const env = yield* call("POST", "/v1/environments", { name: "Env" })
		const created = yield* call("POST", "/v1/sessions", {
			agent: agent.body.id,
			environment_id: env.body.id,
		})
		expect(created.status, JSON.stringify(created.body)).toBe(201)
		return created.body.id as string
	})

const until = (call: Call, id: string, done: (all: ReadonlyArray<Event>) => boolean) =>
	Effect.gen(function* () {
		const all = yield* call("GET", `/v1/sessions/${id}/events?limit=100`).pipe(
			Effect.map((res) => res.body.data as ReadonlyArray<Event>),
			Effect.repeat({ schedule: Schedule.spaced("10 millis"), times: 500, until: done }),
		)
		if (!done(all)) {
			return yield* Effect.die(new Error(JSON.stringify(all.map((e) => e.type))))
		}
		return all
	})

const stopped = (reason: string) => (all: ReadonlyArray<Event>) =>
	all.some((e) => e.type === "session.status_idle" && e.stop_reason?.type === reason)

const message = (content: ReadonlyArray<unknown>) => ({ type: "user.message", content })

const base64 = (data: string) => ({
	type: "image",
	source: { type: "base64", media_type: "image/png", data },
})

describe("image input", () => {
	it("keeps the harness size limit in the SDK", () => {
		expect(MAX_IMAGE_INPUT_BYTES).toBe(HARNESS_MAX_IMAGE_INPUT_BYTES)
	})

	it("stores a base64 image as a File and shows it to the model", async () => {
		await world((call, contexts) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				const sent = yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [message([{ type: "text", text: "what is this" }, base64(PNG)])],
				})
				expect(sent.status, JSON.stringify(sent.body)).toBe(200)
				const block = sent.body.data[0].content[1]
				expect(block).toEqual({
					type: "image",
					file_id: expect.stringMatching(/^file_/u),
					media_type: "image/png",
				})
				const all = yield* until(call, id, stopped("end_turn"))
				expect(all.find((e) => e.type === "user.message")?.content).toEqual([
					{ type: "text", text: "what is this" },
					block,
				])
				const file = yield* call("GET", `/v1/files/${block.file_id}`)
				expect(file.status).toBe(200)
				expect(file.body).toMatchObject({ content_type: "image/png" })
				expect(imagesOf(contexts[0]!, "user")).toEqual([
					{ type: "image", data: PNG, mimeType: "image/png" },
				])
			}),
		)
	}, 30_000)

	it("refuses an image whose bytes are another type than its media_type, and takes a JPEG sent as one", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				const asJpeg = (data: string) => ({
					type: "image",
					source: { type: "base64", media_type: "image/jpeg", data },
				})
				const mislabeled = yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [message([{ type: "text", text: "look" }, base64(PNG), asJpeg(PNG)])],
				})
				expect(mislabeled.status).toBe(400)
				expect(mislabeled.body.error.message).toBe(
					"events[0] image 2 is PNG data sent as image/jpeg.",
				)
				const text = yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [message([asJpeg(btoa("not an image"))])],
				})
				expect(text.status).toBe(400)
				expect(text.body.error.message).toBe(
					"events[0] image 1 is not PNG, JPEG, GIF or WebP data sent as image/jpeg.",
				)
				const jpeg = yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [message([asJpeg(JPEG)])],
				})
				expect(jpeg.status, JSON.stringify(jpeg.body)).toBe(200)
				expect(jpeg.body.data[0].content[0]).toMatchObject({ media_type: "image/jpeg" })
			}),
		)
	}, 30_000)

	it("resizes the large image in a combined first turn in order, reducing dimensions before quality", async () => {
		const attempts: Array<[number, number]> = []
		await world(
			(call, contexts, upload) =>
				Effect.gen(function* () {
					const large = new Uint8Array(6_000_000)
					large.set([255, 216, 255])
					const original = yield* upload("image/jpeg", large)
					const agent = yield* call("POST", "/v1/agents", { name: "Viewer", model: "gpt-4o-mini" })
					const env = yield* call("POST", "/v1/environments", { name: "Env" })
					const created = yield* call("POST", "/v1/sessions", {
						agent: agent.body.id,
						environment_id: env.body.id,
						initial_events: [
							message([{ type: "image", source: { type: "file", file_id: original.id } }]),
							message([base64(PNG)]),
						],
					})
					expect(created.status, JSON.stringify(created.body)).toBe(201)
					yield* until(call, created.body.id, stopped("end_turn"))
					expect(imagesOf(contexts[0]!, "user")).toEqual([
						{ type: "image", data: JPEG, mimeType: "image/jpeg" },
						{ type: "image", data: PNG, mimeType: "image/png" },
					])
					expect((yield* call("GET", "/v1/files/" + original.id)).body.size).toBe(large.length)
					expect(attempts).toHaveLength(3)
					expect(attempts[0]![0]).toBeGreaterThan(attempts[1]![0])
					expect(attempts[1]![0]).toBe(attempts[2]![0])
					expect(attempts[0]![1]).toBe(attempts[1]![1])
					expect(attempts[1]![1]).toBeGreaterThan(attempts[2]![1])
				}),
			(_, side, quality) =>
				Effect.sync(() => {
					attempts.push([side, quality])
					if (attempts.length === 3) {
						return Uint8Array.from(atob(JPEG), (c) => c.charCodeAt(0))
					}
					const result = new Uint8Array(1_200_000)
					result.set([255, 216, 255])
					return result
				}),
		)
	}, 30_000)

	it("keeps fitting images byte-for-byte and refuses an oversized animation without flattening it", async () => {
		await world(
			(call, contexts, upload) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					const gif = new Uint8Array(2_000_000)
					gif.set([71, 73, 70, 56, 57, 97])
					const file = yield* upload("image/gif", gif)
					const path = `/v1/sessions/${id}/events`
					const refused = yield* call("POST", path, {
						events: [message([{ type: "image", source: { type: "file", file_id: file.id } }])],
					})
					expect(refused.status).toBe(400)
					expect(refused.body.error.message).toContain("Send fewer or smaller images.")
					expect((yield* call("POST", path, { events: [message([base64(PNG)])] })).status).toBe(200)
					yield* until(call, id, stopped("end_turn"))
					expect(imagesOf(contexts[0]!, "user")[0]?.data).toBe(PNG)
				}),
			() => Effect.die(new Error("Unexpected resize")),
		)
	}, 30_000)

	it("shows the images of initial events to the first turn", async () => {
		await world((call, contexts) =>
			Effect.gen(function* () {
				const agent = yield* call("POST", "/v1/agents", { name: "Viewer", model: "gpt-4o-mini" })
				const env = yield* call("POST", "/v1/environments", { name: "Env" })
				const created = yield* call("POST", "/v1/sessions", {
					agent: agent.body.id,
					environment_id: env.body.id,
					initial_events: [
						message([{ type: "text", text: "first" }, base64(PNG)]),
						message([{ type: "text", text: "second" }]),
					],
				})
				expect(created.status, JSON.stringify(created.body)).toBe(201)
				const all = yield* until(call, created.body.id, stopped("end_turn"))
				expect(all.find((e) => e.type === "user.message")?.content?.[1]).toMatchObject({
					type: "image",
					media_type: "image/png",
				})
				expect(imagesOf(contexts[0]!, "user")).toEqual([
					{ type: "image", data: PNG, mimeType: "image/png" },
				])
			}),
		)
	}, 30_000)

	it("passes an uploaded image File through, and refuses a File that is not an image", async () => {
		await world((call, contexts, upload) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				const png = yield* upload(
					"image/png",
					Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0)),
				)
				const text = yield* upload("text/plain", new TextEncoder().encode("notes"))
				const refused = yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [
						message([
							{ type: "text", text: "look" },
							{ type: "image", source: { type: "file", file_id: text.id } },
						]),
					],
				})
				expect(refused.status).toBe(400)
				expect(refused.body.error.message).toContain("not a PNG, JPEG, GIF or WebP image")
				const sent = yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [
						message([
							{ type: "text", text: "look" },
							{ type: "image", source: { type: "file", file_id: png.id } },
						]),
					],
				})
				expect(sent.status, JSON.stringify(sent.body)).toBe(200)
				expect(sent.body.data[0].content[1]).toEqual({
					type: "image",
					file_id: png.id,
					media_type: "image/png",
				})
				yield* until(call, id, stopped("end_turn"))
				expect(imagesOf(contexts[0]!, "user")).toEqual([
					{ type: "image", data: PNG, mimeType: "image/png" },
				])
			}),
		)
	}, 30_000)

	it.each([
		{ name: "reads an image again", failures: 1, reads: 2 },
		{
			name: "names an unread image",
			failures: Infinity,
			reads: 2,
			error:
				"could not be read. Send the message again. If it fails again, upload the image again.",
		},
		{
			name: "names a deleted image",
			deleted: true,
			failures: Infinity,
			reads: 0,
			error: "no longer available",
		},
	])(
		"$name",
		async ({ failures, reads, error, deleted }) => {
			held = new Promise((resolve) => {
				release = resolve
			})
			await world((call, contexts, upload, files) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					const png = yield* upload(
						"image/png",
						Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0)),
					)
					let asked = 0
					try {
						for (const content of [
							[{ type: "text", text: "hold" }],
							[
								{ type: "text", text: "look" },
								{ type: "image", source: { type: "file", file_id: png.id } },
							],
						]) {
							const sent = yield* call("POST", `/v1/sessions/${id}/events`, {
								events: [message(content)],
							})
							expect(sent.status, JSON.stringify(sent.body)).toBe(200)
						}
						if (deleted === true) {
							const gone = yield* call("DELETE", `/v1/files/${png.id}`)
							expect(gone.status, JSON.stringify(gone.body)).toBeLessThan(300)
						}
						files.setBeforeContent(
							Effect.suspend(() => {
								asked += 1
								return asked <= failures
									? Effect.fail(new FileStoreError({ cause: new Error("store offline") }))
									: Effect.void
							}),
						)
					} finally {
						release()
					}
					const all = yield* until(
						call,
						id,
						(events) => events.filter((e) => e.type === "session.status_idle").length === 2,
					)
					expect(asked).toBe(reads)
					const failure = all.find((e) => e.type === "session.error")?.error
					if (error === undefined) {
						expect(failure).toBeUndefined()
						expect(contexts).toHaveLength(2)
						expect(imagesOf(contexts[1]!, "user")).toHaveLength(1)
					} else {
						expect(failure?.type).toBe("image_unavailable")
						expect(failure?.message).toContain(error)
						expect(contexts).toHaveLength(1)
					}
				}),
			)
		},
		30_000,
	)

	it("ends as interrupted when an interrupt arrives while an image is read again", async () => {
		held = new Promise((resolve) => {
			release = resolve
		})
		await world((call, contexts, upload, files) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				const png = yield* upload(
					"image/png",
					Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0)),
				)
				let asked = 0
				try {
					for (const content of [
						[{ type: "text", text: "hold" }],
						[
							{ type: "text", text: "look" },
							{ type: "image", source: { type: "file", file_id: png.id } },
						],
					]) {
						const sent = yield* call("POST", `/v1/sessions/${id}/events`, {
							events: [message(content)],
						})
						expect(sent.status, JSON.stringify(sent.body)).toBe(200)
					}
					files.setBeforeContent(
						Effect.gen(function* () {
							asked += 1
							yield* Effect.forkDetach(
								call("POST", `/v1/sessions/${id}/events`, {
									events: [{ type: "user.interrupt" }],
								}),
							)
							yield* until(call, id, (events) => events.some((e) => e.type === "user.interrupt"))
							return yield* new FileStoreError({ cause: new Error("store offline") })
						}),
					)
				} finally {
					release()
				}
				const all = yield* until(
					call,
					id,
					(events) => events.filter((e) => e.type === "session.status_idle").length === 2,
				)
				expect(all.findLast((e) => e.type === "session.status_idle")).toMatchObject({
					stop_reason: { type: "end_turn" },
					interrupted: true,
				})
				expect(all.some((e) => e.type === "session.error")).toBe(false)
				expect(asked).toBe(1)
				expect(contexts).toHaveLength(1)
			}),
		)
	}, 30_000)

	it("refuses images the model cannot read, and images over the size limit", async () => {
		await world((call, _contexts, upload) =>
			Effect.gen(function* () {
				const textOnly = yield* session(call, "openrouter/amazon/nova-micro-v1")
				const refused = yield* call("POST", `/v1/sessions/${textOnly}/events`, {
					events: [message([{ type: "text", text: "look" }, base64(PNG)])],
				})
				expect(refused.status).toBe(400)
				expect(refused.body.error.message).toContain("does not accept images")
				const id = yield* session(call)
				const big = yield* upload("image/png", new Uint8Array(600_000))
				const tooLarge = yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [
						message([
							{ type: "text", text: "look" },
							...Array.from({ length: 2 }, () => ({
								type: "image",
								source: { type: "file", file_id: big.id },
							})),
						]),
					],
				})
				expect(tooLarge.status).toBe(400)
				expect(tooLarge.body.error.message).toContain(`at most ${MAX_IMAGE_INPUT_BYTES} fit`)
				const tooMany = yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [
						message([
							{ type: "text", text: "look" },
							...Array.from({ length: 9 }, () => base64(PNG)),
						]),
					],
				})
				expect(tooMany.status).toBe(400)
			}),
		)
	}, 30_000)

	it.each([
		{ label: "with text", text: [{ type: "text", text: "the screen" }] },
		{ label: "images only", text: [] },
	])(
		"returns a custom tool result's image to the model, $label",
		async ({ text }) => {
			await world((call, contexts) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					yield* call("POST", `/v1/sessions/${id}/events`, {
						events: [message([{ type: "text", text: "screenshot" }])],
					})
					const paused = yield* until(call, id, stopped("requires_action"))
					const use = paused.find((e) => e.type === "agent.custom_tool_use")!
					const answered = yield* call("POST", `/v1/sessions/${id}/events`, {
						events: [
							{
								type: "user.custom_tool_result",
								custom_tool_use_id: use.id,
								content: [...text, base64(PNG)],
							},
						],
					})
					expect(answered.status, JSON.stringify(answered.body)).toBe(200)
					expect(answered.body.data[0].content).toEqual([
						...text,
						{ type: "image", file_id: expect.stringMatching(/^file_/u), media_type: "image/png" },
					])
					yield* until(call, id, stopped("end_turn"))
					expect(imagesOf(contexts.at(-1)!, "toolResult")).toEqual([
						{ type: "image", data: PNG, mimeType: "image/png" },
					])
				}),
			)
		},
		30_000,
	)

	it("reads the image of a custom tool's result again, and asks the model once", async () => {
		await world((call, contexts, _, files) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [message([{ type: "text", text: "screenshot" }])],
				})
				const paused = yield* until(call, id, stopped("requires_action"))
				const use = paused.find((e) => e.type === "agent.custom_tool_use")!
				let asked = 0
				files.setBeforeContent(
					Effect.suspend(() => {
						asked += 1
						return asked === 1
							? Effect.fail(new FileStoreError({ cause: new Error("store offline") }))
							: Effect.void
					}),
				)
				const answered = yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [
						{
							type: "user.custom_tool_result",
							custom_tool_use_id: use.id,
							content: [base64(PNG)],
						},
					],
				})
				expect(answered.status, JSON.stringify(answered.body)).toBe(200)
				yield* until(call, id, stopped("end_turn"))
				expect(asked).toBe(2)
				expect(contexts).toHaveLength(2)
				expect(imagesOf(contexts[1]!, "toolResult")).toHaveLength(1)
			}),
		)
	}, 30_000)

	it("accepts a message that is only an image, and the model reads just the image", async () => {
		await world((call, contexts) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				const sent = yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [message([base64(PNG)])],
				})
				expect(sent.status, JSON.stringify(sent.body)).toBe(200)
				const image = {
					type: "image",
					file_id: expect.stringMatching(/^file_/u),
					media_type: "image/png",
				}
				expect(sent.body.data[0].content).toEqual([image])
				const all = yield* until(call, id, stopped("end_turn"))
				expect(all.find((e) => e.type === "user.message")?.content).toEqual([image])
				const user = contexts[0]!.messages.findLast((m) => m.role === "user")
				expect(user?.content).toEqual([{ type: "image", data: PNG, mimeType: "image/png" }])
				const empty = yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [message([{ type: "text", text: "" }])],
				})
				expect(empty.status).toBe(400)
			}),
		)
	}, 30_000)

	it("reports failed snapshot reads without hiding an existing Session", async () => {
		let fault: Error | undefined
		await world(
			(call) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					const path = "/v1/sessions/" + id
					for (const [error, status] of [
						[new ObjectUpdating({ method: "getSnapshot" }), 503],
						[new Error("private snapshot detail"), 500],
					] as const) {
						fault = error
						for (const route of [path, path + "/events/stream"]) {
							const failed = yield* call("GET", route)
							expect(failed.status).toBe(status)
							expect(failed.retry).toBe(status === 503 ? "true" : null)
							expect(JSON.stringify(failed.body)).not.toContain("private snapshot detail")
						}
					}
					fault = undefined
					expect((yield* call("GET", path)).status).toBe(200)
				}),
			undefined,
			(client) => ({
				forSession: (id) => {
					const stub = client.forSession(id)
					return {
						...stub,
						getSnapshot: () => (fault === undefined ? stub.getSnapshot() : Effect.die(fault)),
					}
				},
			}),
		)
	})

	it("refuses a queued message whose images would make the next turn too large", async () => {
		let fault: Error | undefined
		held = new Promise((resolve) => {
			release = resolve
		})
		await world(
			(call, contexts, upload) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					const big = yield* upload("image/png", new Uint8Array(600_000))
					const withBig = (text: string) =>
						message([
							{ type: "text", text },
							{ type: "image", source: { type: "file", file_id: big.id } },
						])
					expect(
						(yield* call("POST", `/v1/sessions/${id}/events`, {
							events: [message([{ type: "text", text: "hold" }])],
						})).status,
					).toBe(200)
					const queued = { ...withBig("one"), id: "queued-image-first" }
					const oversized = { ...withBig("two"), id: "queued-image-second" }
					const first = yield* call("POST", `/v1/sessions/${id}/events`, { events: [queued] })
					expect(first.status, JSON.stringify(first.body)).toBe(200)
					try {
						for (const [error, status] of [
							[new ObjectUpdating({ method: "listPendingInputs" }), 503],
							[new Error("private pending detail"), 500],
						] as const) {
							fault = error
							const failed = yield* call("POST", `/v1/sessions/${id}/events`, {
								events: [oversized],
							})
							expect(failed.status).toBe(status)
							expect(JSON.stringify(failed.body)).not.toContain("private pending detail")
						}
						fault = undefined
						const replay = yield* call("POST", `/v1/sessions/${id}/events`, { events: [queued] })
						expect(replay.status, JSON.stringify(replay.body)).toBe(200)
						expect(replay.body).toEqual(first.body)
						const conflicting = yield* call("POST", `/v1/sessions/${id}/events`, {
							events: [{ ...withBig("changed"), id: queued.id }],
						})
						expect(conflicting.status).toBe(409)
						const mixed = yield* call("POST", `/v1/sessions/${id}/events`, {
							events: [queued, { ...message([base64(PNG)]), id: "queued-image-small" }],
						})
						expect(mixed.status, JSON.stringify(mixed.body)).toBe(200)
						expect(mixed.body.data[0]).toEqual(first.body.data[0])
						expect(mixed.body.data).toHaveLength(2)
						const second = yield* call("POST", `/v1/sessions/${id}/events`, {
							events: [oversized],
						})
						expect(second.status).toBe(400)
						expect(second.body.error.message).toContain("queued messages")
					} finally {
						release()
					}
					const all = yield* until(
						call,
						id,
						(events) =>
							events.filter(
								(e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn",
							).length === 2,
					)
					expect(all.some((e) => e.type === "session.error")).toBe(false)
					expect(imagesOf(contexts.at(-1)!, "user")).toHaveLength(2)
					const afterDrain = yield* call("POST", `/v1/sessions/${id}/events`, {
						events: [oversized],
					})
					expect(afterDrain.status, JSON.stringify(afterDrain.body)).toBe(200)
				}),
			undefined,
			(client) => ({
				forSession: (id) => {
					const stub = client.forSession(id)
					return {
						...stub,
						listPendingInputs: () =>
							fault === undefined ? stub.listPendingInputs() : Effect.die(fault),
					}
				},
			}),
		)
	}, 30_000)

	it("checks Pi image input support and preserves exact rejection errors in the shared helper", async () => {
		const queried: Array<readonly [string, string]> = []
		const visionOnly = (provider: string, model: string) => {
			queried.push([provider, model])
			return Effect.succeed(model.includes("vision") || model === "gpt-4o-mini")
		}

		// Supported Pi model checks ModelImageSupport and succeeds.
		expect(
			await Effect.runPromise(
				checkImageInputSupport(
					"pi",
					"openai/gpt-4o-mini",
					"user_message",
					[],
					DEFAULT_WORKSPACE_ID,
					visionOnly,
				),
			),
		).toEqual({ supported: true })
		expect(
			await Effect.runPromise(
				checkImageInputSupport(
					"pi",
					"openai/gpt-4o-mini",
					"custom_tool_result",
					[],
					DEFAULT_WORKSPACE_ID,
					visionOnly,
				),
			),
		).toEqual({ supported: true })
		expect(queried).toEqual([
			["openai", "gpt-4o-mini"],
			["openai", "gpt-4o-mini"],
		])

		// Non-vision Pi model is rejected with the exact model error.
		expect(
			await Effect.runPromise(
				checkImageInputSupport(
					"pi",
					"openai/gpt-text-only",
					"user_message",
					[],
					DEFAULT_WORKSPACE_ID,
					visionOnly,
				),
			),
		).toEqual({ supported: false, reason: "model" })
		const runRejected = <A, E>(effect: Effect.Effect<A, E>) =>
			Effect.runPromise(Effect.flip(effect).pipe(Effect.annotateLogs({ request_id: "req_test" })))
		const nonVisionErr = await runRejected(
			requireImageInput(
				"pi",
				"openai/gpt-text-only",
				"user_message",
				[],
				DEFAULT_WORKSPACE_ID,
				visionOnly,
			),
		)
		expect(statusOf(nonVisionErr)).toBe(400)
		expect(nonVisionErr.error.message).toBe(
			'The model "openai/gpt-text-only" does not accept images. Choose a model with image input or send text only.',
		)

		// Unsupported harness produces the exact user_message and tool_result errors.
		const unsupportedUserErr = await runRejected(
			requireImageInput(
				"unsupported",
				"gpt-4o-mini",
				"user_message",
				[],
				DEFAULT_WORKSPACE_ID,
				visionOnly,
			),
		)
		expect(statusOf(unsupportedUserErr)).toBe(400)
		expect(unsupportedUserErr.error.message).toBe(
			"The unsupported harness does not accept images in user messages. Send text or choose a harness that supports image input there.",
		)
		const unsupportedToolErr = await runRejected(
			requireImageInput(
				"unsupported",
				"gpt-4o-mini",
				"custom_tool_result",
				[],
				DEFAULT_WORKSPACE_ID,
				visionOnly,
			),
		)
		expect(statusOf(unsupportedToolErr)).toBe(400)
		expect(unsupportedToolErr.error.message).toBe(
			"The unsupported harness does not accept images in custom tool results. Send text or choose a harness that supports image input there.",
		)

		// Unavailable ModelImageSupport returns null / 503.
		const unavailableErr = await runRejected(
			requireImageInput("pi", "openai/gpt-4o-mini", "user_message", [], DEFAULT_WORKSPACE_ID).pipe(
				Effect.provideService(ModelImageSupport, () => Effect.succeed(null)),
			),
		)
		expect(statusOf(unavailableErr)).toBe(503)
		expect(unavailableErr.error.message).toBe(
			"Image capability could not be checked. Retry the request.",
		)
	})

	it("checks a model of a provider the workspace saved at that provider's saved address", async () => {
		const credentials = makeProviderCredentialTestStore()
		const base_url = "https://llm.acme.example/v1"
		const asked: Array<unknown> = []
		const check = (model: string) =>
			checkImageInputSupport("pi", model, "user_message", [], DEFAULT_WORKSPACE_ID, (...args) => {
				asked.push(args)
				return Effect.succeed(true)
			}).pipe(Effect.provideService(ProviderCredentialRegistry, credentials.registry))
		try {
			expect(await Effect.runPromise(check("acme/vision-one"))).toEqual({
				supported: false,
				reason: "model",
			})
			await credentials.store.createChecked(
				ProviderCredentialId.make(`pcrd_${"1".repeat(32)}`),
				"acme",
				"Acme",
				{},
				"acme-fixture-key-0001",
				null,
				{ source: "custom", base_url, format: "openai-completions", ...BEARER_KEY_ROUTE },
			)
			expect(await Effect.runPromise(check("acme/vision-one"))).toEqual({ supported: true })
			expect(await Effect.runPromise(check("openai/gpt-4o-mini"))).toEqual({ supported: true })
			expect(asked).toEqual([
				["acme", "vision-one", { base_url, format: "openai-completions" }],
				["openai", "gpt-4o-mini", undefined],
			])
		} finally {
			credentials.close()
		}
	})
})
