import { API_CALL_TIMEOUT_MS } from "@checkfu/pi/openapi"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { afterEach, expect, it, vi } from "vitest"
import { channelIn, inWorld, message, openWorkspace } from "./helpers/ChannelWorld.ts"
import type { World } from "./helpers/ChannelWorld.ts"

const Conversations = Schema.Struct({
	data: Schema.Array(Schema.Struct({ session_id: Schema.String })),
})
const Events = Schema.Struct({ data: Schema.Array(Schema.Unknown) })
const isUserMessage = Schema.is(
	Schema.Struct({
		type: Schema.Literal("user.message"),
		content: Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })),
	}),
)

const secret = "signing-secret-of-attachments"
const image = { id: "F1", name: "chart.png", mimetype: "image/png", filetype: "png", size: 100 }
const report = { ...image, name: "report.pdf", mimetype: "application/pdf", filetype: "pdf" }

const withFile = (
	ts: string,
	text: string,
	file: typeof image | null,
	more: { readonly subtype?: string; readonly thread_ts?: string } = {},
) => {
	const delivery = JSON.parse(message(ts, "UONE", text))
	delivery.event.files = (file === null ? [] : [file]).map((each) => ({
		...each,
		mode: "hosted",
		is_external: false,
		url_private_download: `https://files.slack.com/files-pri/${each.id}/${each.name}`,
	}))
	return JSON.stringify({ ...delivery, event: { ...delivery.event, ...more } })
}

const openChannel = (world: World) =>
	Effect.gen(function* () {
		const { workspace, make, target } = yield* openWorkspace(world, "Attachments")
		const channel = channelIn(
			yield* make("/v1/inbound_channels", { ...target, signing_secret: secret }),
		)
		const read = <A, I>(path: string, schema: Schema.Codec<A, I>) =>
			Effect.map(world.call("GET", path, undefined, workspace), ({ body }) =>
				Schema.decodeUnknownSync(schema)(body),
			)
		/** What the agent was sent, in every conversation of the channel. */
		const heard = Effect.gen(function* () {
			const { data } = yield* read(
				`/v1/inbound_channels/${channel.id}/conversations`,
				Conversations,
			)
			const sessions = yield* Effect.forEach(data, ({ session_id }) =>
				read(`/v1/sessions/${session_id}/events`, Events),
			)
			return sessions.flatMap((events) =>
				events.data
					.filter(isUserMessage)
					.map(({ content }) => content.map(({ text }) => text).join("")),
			)
		})
		const replied = (count: number) =>
			world.host.fire.pipe(
				Effect.repeat({
					times: 100,
					schedule: Schedule.spaced("100 millis"),
					until: () => world.replies.length >= count,
				}),
			)
		const deliver = (raw: string) =>
			Effect.map(world.deliver(channel.path, secret, raw), (status) => {
				expect(status).toBe(200)
			})
		return { heard, replied, deliver }
	})

afterEach(() => vi.restoreAllMocks())

const unread = "It could not be read from the channel.]"
const late = "It could not be prepared in time.]"
const forward = (ms: number) => {
	const now = Date.now
	vi.spyOn(Date, "now").mockImplementation(() => now() + ms)
}

it(
	"tells the agent of an image it cannot read, with or without a text beside it",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { heard, replied, deliver } = yield* openChannel(world)
				const line = `[Attachment not delivered: chart.png, image/png, 100 B. ${unread}`
				yield* deliver(withFile("1760000001.000001", "Look at this", image))
				yield* replied(1)
				expect(yield* heard).toEqual([`Look at this\n${line}`])
				yield* deliver(withFile("1760000001.000002", "", image))
				yield* replied(2)
				expect((yield* heard).toSorted()).toEqual([`Look at this\n${line}`, line])
			}),
		),
)

it.each([
	{ kind: "image", fails: "is not ready", file: image, facts: "chart.png, image/png" },
	{ kind: "document", fails: "is not ready", file: report, facts: "report.pdf, application/pdf" },
	{ kind: "image", fails: "breaks", file: image, facts: "chart.png, image/png" },
	{ kind: "document", fails: "breaks", file: report, facts: "report.pdf, application/pdf" },
])(
	"delivers a message without its $kind once reading that $fails for two minutes",
	{ timeout: 90_000 },
	({ file, facts, fails }) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { heard, replied, deliver } = yield* openChannel(world)
				const log = vi.spyOn(console, "log")
				let reads = 0
				world.attachments.read = Effect.suspend(() => {
					reads += 1
					return fails === "breaks"
						? Effect.die(new Error("The object restarted."))
						: Effect.succeed({ status: "retry" as const })
				})
				yield* deliver(withFile("1760000001.000001", "Please read this", file))
				yield* world.host.fire.pipe(
					Effect.repeat({
						times: 100,
						schedule: Schedule.spaced("100 millis"),
						until: () => reads > 1,
					}),
				)
				expect(reads).toBeGreaterThan(1)
				expect(yield* heard).toEqual([])
				forward(2 * 60_000)
				yield* replied(1)
				expect(
					log.mock.calls.filter((line) =>
						line.join(" ").includes("An attachment could not be prepared"),
					),
				).toHaveLength(fails === "breaks" ? 1 : 0)
				expect(yield* heard).toEqual([
					`Please read this\n[Attachment not delivered: ${facts}, 100 B. ${late}`,
				])
			}),
		),
)

it.each([
	{ kind: "image", file: image, attached: "Second" },
	{
		kind: "document",
		file: report,
		attached: "Second\n[Attachment: /mnt/session/uploads/report.pdf, application/pdf, 100 B]",
	},
])(
	"reads the $kind of a message again after one failure, however long that message waited in line",
	{ timeout: 90_000 },
	({ file, attached }) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { heard, replied, deliver } = yield* openChannel(world)
				let reads = 0
				let failures = Infinity
				world.attachments.read = Effect.sync(() => {
					reads += 1
					failures -= 1
					return failures >= 0
						? { status: "retry" as const }
						: { status: "downloaded" as const, bytes: new Uint8Array(100) }
				})
				yield* deliver(withFile("1760000001.000001", "First", image))
				yield* deliver(
					withFile("1760000001.000002", "Second", file, { thread_ts: "1760000001.000001" }),
				)
				yield* world.host.fire.pipe(
					Effect.repeat({
						times: 100,
						schedule: Schedule.spaced("100 millis"),
						until: () => reads > 1,
					}),
				)
				// The last read of the first message, then the first of the second.
				failures = 2
				forward(3 * 60_000)
				yield* replied(2)
				expect(yield* heard).toEqual([
					`First\n[Attachment not delivered: chart.png, image/png, 100 B. ${late}`,
					attached,
				])
			}),
		),
)

it(
	"delivers a message without its image when the message itself is about to expire",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { heard, replied, deliver } = yield* openChannel(world)
				world.attachments.read = Effect.succeed({ status: "retry" })
				yield* deliver(withFile("1760000001.000001", "Waited", image))
				forward(9.5 * 60_000)
				yield* replied(1)
				expect(yield* heard).toEqual([
					`Waited\n[Attachment not delivered: chart.png, image/png, 100 B. ${late}`,
				])
			}),
		),
)

it(
	"delivers six messages whose image cannot be read, and the text after them, before any expires",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { heard, deliver } = yield* openChannel(world)
				const now = Date.now
				let passed = 0
				vi.spyOn(Date, "now").mockImplementation(() => now() + passed)
				// A file host that never answers takes each read to its time limit.
				world.attachments.read = Effect.sync(() => {
					passed += API_CALL_TIMEOUT_MS
					return { status: "retry" }
				})
				const thread = { thread_ts: "1760000001.000001" }
				const pictures = [1, 2, 3, 4, 5, 6]
				for (const index of pictures) {
					yield* deliver(
						withFile(
							`1760000001.00000${index}`,
							`Picture ${index}`,
							image,
							index === 1 ? {} : thread,
						),
					)
				}
				yield* deliver(withFile("1760000001.000007", "Only text", null, thread))
				yield* world.host.fire.pipe(
					Effect.tap(() =>
						Effect.sync(() => {
							passed += 2000
						}),
					),
					Effect.repeat({ times: 120, schedule: Schedule.spaced("50 millis") }),
				)
				expect(yield* heard).toEqual([
					...pictures.map(
						(index) =>
							`Picture ${index}\n[Attachment not delivered: chart.png, image/png, 100 B. ${late}`,
					),
					"Only text",
				])
			}),
		),
)

it(
	"holds the channel for one slow file of a message, not for each, and delivers the file that can be read",
	{ timeout: 120_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { heard, replied, deliver } = yield* openChannel(world)
				const now = Date.now
				let passed = 0
				vi.spyOn(Date, "now").mockImplementation(() => now() + passed)
				// Three files whose host never answers, the first of them tried twice, then one that is read.
				let reads = 0
				world.attachments.read = Effect.gen(function* () {
					reads += 1
					if (reads === 2) {
						// Another conversation of the channel writes while the last try reads.
						yield* deliver(withFile("1760000001.000002", "Elsewhere", null))
					}
					if (reads > 4) {
						return { status: "downloaded", bytes: new Uint8Array(100) }
					}
					yield* Effect.sleep("6 seconds")
					passed += API_CALL_TIMEOUT_MS
					return { status: "retry" }
				})
				const delivery = JSON.parse(withFile("1760000001.000001", "Four files", null))
				delivery.event.files = [1, 2, 3, 4].map((index) => ({
					...report,
					id: `F${index}`,
					name: `report-${index}.pdf`,
					mode: "hosted",
					is_external: false,
					url_private_download: `https://files.slack.com/files-pri/F${index}/report-${index}.pdf`,
				}))
				yield* deliver(JSON.stringify(delivery))
				yield* replied(2)
				const lost = (index: number) =>
					`[Attachment not delivered: report-${index}.pdf, application/pdf, 100 B. ${late}`
				expect((yield* heard).toSorted()).toEqual([
					"Elsewhere",
					[
						"Four files",
						lost(1),
						lost(2),
						lost(3),
						"[Attachment: /mnt/session/uploads/report-4.pdf, application/pdf, 100 B]",
					].join("\n"),
				])
				expect(passed).toBe(2 * API_CALL_TIMEOUT_MS)
			}),
		),
)

it(
	"keeps 32 files in one conversation, and tells the agent why the next one is not delivered",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { heard, replied, deliver } = yield* openChannel(world)
				let reads = 0
				world.attachments.read = Effect.sync(() => {
					reads += 1
					return { status: "downloaded", bytes: new Uint8Array(100) }
				})
				const root = "1760000001.000001"
				const documents = (index: number, count: number) => {
					const delivery = JSON.parse(
						withFile(
							`1760000001.00000${index}`,
							`Message ${index}`,
							null,
							index === 1 ? {} : { thread_ts: root },
						),
					)
					delivery.event.files = Array.from({ length: count }, (_, place) => ({
						...report,
						id: `F${index}${place}`,
						name: `report-${index}-${place}.pdf`,
						mode: "hosted",
						is_external: false,
						url_private_download: `https://files.slack.com/files-pri/F${index}${place}/report.pdf`,
					}))
					return JSON.stringify(delivery)
				}
				for (const index of [1, 2, 3, 4]) {
					yield* deliver(documents(index, 8))
					yield* replied(index)
				}
				yield* deliver(documents(5, 1))
				yield* replied(5)
				const messages = yield* heard
				expect(messages.join("\n").match(/\[Attachment: /gu)).toHaveLength(32)
				expect(messages.at(-1)).toBe(
					"Message 5\n[Attachment not delivered: report-5-0.pdf, application/pdf, 100 B. This conversation already holds 32 files. Start a new thread to send more.]",
				)
				expect(reads).toBe(32)
			}),
		),
)

it("skips an upload that Slack marks file_share", { timeout: 90_000 }, () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { heard, replied, deliver } = yield* openChannel(world)
			yield* deliver(withFile("1760000001.000001", "Uploaded", image, { subtype: "file_share" }))
			yield* deliver(withFile("1760000001.000002", "Attached", image))
			yield* replied(1)
			expect(yield* heard).toEqual([expect.stringContaining("Attached")])
		}),
	),
)

it(
	"sends the same message again when the first send fails, though its image could be read by then",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { heard, replied, deliver } = yield* openChannel(world)
				world.attachments.read = Effect.succeed({ status: "retry" })
				const handed: Array<string> = []
				world.platform.handing = (text) =>
					Effect.suspend(() => {
						handed.push(text)
						world.attachments.read = Effect.succeed({ status: "refused" })
						return handed.length === 1
							? Effect.die(new Error("The session's object restarted."))
							: Effect.void
					})
				yield* deliver(withFile("1760000001.000001", "Look at this", image))
				yield* world.host.fire.pipe(
					Effect.repeat({ times: 15, schedule: Schedule.spaced("100 millis") }),
				)
				forward(2 * 60_000)
				yield* replied(1)
				const sent = `Look at this\n[Attachment not delivered: chart.png, image/png, 100 B. ${late}`
				expect(handed).toEqual([sent, sent])
				expect(yield* heard).toEqual([sent])
			}),
		),
)
