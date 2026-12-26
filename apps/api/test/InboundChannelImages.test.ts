import { FileId } from "@checkfu/domain/File"
import type { SessionViewSnapshot } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as TestClock from "effect/testing/TestClock"
import { describe, expect, it } from "vitest"
import type { ChannelFile } from "@checkfu/integrations/channel-messages"
import {
	MAX_CHANNEL_DOCUMENTS,
	channelDocuments,
	channelFileName,
	makeAttachments,
	mountedAttachment,
	undeliveredAttachments,
} from "../src/Incoming/InboundChannelImages.ts"
import type { ChannelAttachments } from "../src/Incoming/InboundChannelImages.ts"

const file = (
	id: string,
	name: string | null,
	mediaType: string | null,
	size: number | null,
	credential = "bot_token",
): ChannelFile => ({
	id,
	name,
	mediaType,
	size,
	credential,
	request: new Request(`https://files.slack.com/files-pri/${id}`, { redirect: "manual" }),
})

describe("chat attachments", () => {
	it("keeps every readable attachment but the delivered image as a File, and names the rest", () => {
		const image = file("F1", "chart.png", "image/png", 2048)
		const files = [
			image,
			file("F2", "report.pdf", "application/pdf", 1_572_864),
			file("F3", "rows.csv", "text/csv; charset=utf-8", 512),
			file("F4", "huge.png", "image/png", 4 * 1024 * 1024),
			file("F5", "movie.mp4", "video/mp4", 40 * 1024 * 1024),
			file("F6", null, null, null),
			file("F7", "other.txt", "text/plain", 10, "another_credential"),
		]
		const delivered = { url: image.request.url, mediaType: "image/png" as const, size: 2048 }
		const documents = channelDocuments("slack", files, delivered)
		expect(documents.map(({ name, mediaType, size }) => [name, mediaType, size])).toEqual([
			["report.pdf", "application/pdf", 1_572_864],
			["rows.csv", "text/csv", 512],
			["huge.png", "image/png", 4 * 1024 * 1024],
		])
		expect(undeliveredAttachments(files, delivered, documents)).toEqual([
			"[Attachment not delivered: movie.mp4, video/mp4, 40.0 MB. Files over 16.0 MB are not delivered.]",
			"[Attachment not delivered: an unnamed file. It could not be read from the channel.]",
			"[Attachment not delivered: other.txt, text/plain, 10 B. It could not be read from the channel.]",
		])
		const [report] = documents
		expect(report && mountedAttachment("/mnt/session/uploads/report.pdf", report)).toBe(
			"[Attachment: /mnt/session/uploads/report.pdf, application/pdf, 1.5 MB]",
		)
	})

	it(`mounts at most ${MAX_CHANNEL_DOCUMENTS} attachments of one message`, () => {
		const files = Array.from({ length: MAX_CHANNEL_DOCUMENTS + 1 }, (_, index) =>
			file(`F${index}`, `part-${index}.txt`, "text/plain", 3),
		)
		const documents = channelDocuments("slack", files, undefined)
		expect(documents).toHaveLength(MAX_CHANNEL_DOCUMENTS)
		expect(undeliveredAttachments(files, undefined, documents)).toEqual([
			`[Attachment not delivered: part-${MAX_CHANNEL_DOCUMENTS}.txt, text/plain, 3 B. At most ${MAX_CHANNEL_DOCUMENTS} files are delivered with each message.]`,
		])
	})

	it("says nothing when the only attachment is the delivered image", () => {
		const image = file("F1", "chart.png", "image/png", 2048)
		const delivered = { url: image.request.url, mediaType: "image/png" as const, size: 2048 }
		expect(channelDocuments("slack", [image], delivered)).toEqual([])
		expect(undeliveredAttachments([image], delivered, [])).toEqual([])
	})

	it("names a File after the attachment, made safe for a mount path", () => {
		expect(channelFileName("Q3 report.pdf")).toBe("Q3 report.pdf")
		expect(channelFileName("../../etc/passwd")).toBe("_.._etc_passwd")
		expect(channelFileName("..")).toBe("attachment")
		expect(channelFileName(null)).toBe("attachment")
	})

	it("shortens a name to what a machine can hold, and keeps its ending", () => {
		const bytes = (name: string) => new TextEncoder().encode(name).byteLength
		expect(channelFileName(`${"議".repeat(90)}.pdf`)).toBe(`${"議".repeat(83)}.pdf`)
		expect(channelFileName(`${"n".repeat(300)}.csv`)).toBe(`${"n".repeat(251)}.csv`)
		expect(channelFileName(`${"n".repeat(251)}.csv`)).toBe(`${"n".repeat(251)}.csv`)
		const pairs = channelFileName("🗂".repeat(80))
		expect(pairs).toBe("🗂".repeat(63))
		expect(bytes(pairs)).toBeLessThanOrEqual(255)
		expect(channelFileName(`a.${"議".repeat(90)}`)).toBe(`a.${"議".repeat(84)}`)
	})
})

describe("waiting for a message's attachments", () => {
	const MINUTE = 60_000
	type Readers = Parameters<typeof makeAttachments>[0]
	const chart = { url: "https://files.slack.com/1", mediaType: "image/png" as const, size: 9 }
	const notes = (name: string) => ({
		kind: "document" as const,
		url: `https://files.slack.com/${name}`,
		mediaType: "text/plain",
		size: 9,
		name: channelFileName(name),
	})
	const picture = { file_id: FileId.make("file_1"), media_type: "image/png" as const }
	const late = "It could not be prepared in time.]"
	const arrived = (more: Partial<ChannelAttachments>): ChannelAttachments => ({
		deliveryId: "delivery",
		receivedAt: 0,
		...more,
	})
	/** One message's tries: `image` and `document` say what reading gives each time. */
	const tries = (
		{ image, document }: { image?: Readers["prepare"]; document?: Readers["prepareDocument"] },
		body: (
			attempt: (
				job: ChannelAttachments,
			) => Effect.Effect<{ readonly status: string; readonly job: ChannelAttachments }>,
		) => Effect.Effect<void>,
	) => {
		const unexpected = () => Effect.die(new Error("Not read in this test."))
		const attachments = makeAttachments({
			prepare: image ?? unexpected,
			prepareDocument: document ?? unexpected,
		})
		const session: Pick<SessionViewSnapshot, "resources"> = { resources: [] }
		return Effect.runPromise(
			body((job) =>
				attachments(
					{
						workspaceId: DEFAULT_WORKSPACE_ID,
						credential: { vault_id: "vlt_1", credential_id: "vcrd_1" },
						authorization: "bound",
						channel: { id: "channel" },
					},
					"slack",
					job,
					Effect.succeed(session as SessionViewSnapshot),
					job.receivedAt + 10 * MINUTE,
				),
			).pipe(Effect.provide(TestClock.layer())),
		)
	}

	it("waits two minutes for an image, then names it, and changes the message only when it must", () =>
		tries({ image: () => Effect.succeed("retry") }, (attempt) =>
			Effect.gen(function* () {
				const first = yield* attempt(arrived({ file: chart }))
				expect(first).toEqual({
					status: "wait",
					job: arrived({ file: chart, unreadSince: 0 }),
				})
				yield* TestClock.adjust(2 * MINUTE - 1)
				const second = yield* attempt(first.job)
				expect(second.status).toBe("wait")
				expect(second.job).toBe(first.job)
				yield* TestClock.adjust(1)
				const third = yield* attempt(second.job)
				expect(third.status).toBe("ready")
				expect(third.job).toMatchObject({
					image: null,
					imageLine: `[Attachment not delivered: an unnamed file, image/png, 9 B. ${late}`,
				})
			}),
		))

	it("gives a message that waited in line a second try, unless its own time is nearly over", () =>
		tries({ image: () => Effect.succeed("retry") }, (attempt) =>
			Effect.gen(function* () {
				yield* TestClock.adjust(3 * MINUTE)
				const first = yield* attempt(arrived({ file: chart }))
				expect(first.status).toBe("wait")
				expect((yield* attempt(first.job)).status).toBe("ready")
				yield* TestClock.adjust(6 * MINUTE)
				expect((yield* attempt(arrived({ file: chart }))).status).toBe("ready")
			}),
		))

	it("gives the files behind a slow one five seconds each", () => {
		const limits: Array<number | undefined> = []
		return tries(
			{
				document: (_scope, _source, { name }, _session, _delivery, _index, readMs) => {
					limits.push(readMs)
					return name === "slow"
						? Effect.as(TestClock.adjust(MINUTE), "retry" as const)
						: Effect.succeed({ line: `[${name}]` })
				},
			},
			(attempt) =>
				Effect.gen(function* () {
					yield* TestClock.adjust(2 * MINUTE)
					const { status, job } = yield* attempt(
						arrived({ documents: [notes("one"), notes("slow"), notes("two")] }),
					)
					expect(status).toBe("ready")
					expect(limits).toEqual([undefined, undefined, 5000])
					expect(job.documentLines).toEqual([
						"[one]",
						`[Attachment not delivered: slow, text/plain, 9 B. ${late}`,
						"[two]",
					])
				}),
		)
	})

	it("keeps the image it read while a document still waits, and logs a defect once", () => {
		let images = 0
		return tries(
			{
				image: () =>
					Effect.sync(() => {
						images += 1
						return { image: picture }
					}),
				document: () => Effect.die(new Error("The object restarted.")),
			},
			(attempt) =>
				Effect.gen(function* () {
					const first = yield* attempt(arrived({ file: chart, documents: [notes("one")] }))
					expect(first.status).toBe("wait")
					expect(first.job).toMatchObject({ image: picture, unreadSince: 0, defectLogged: true })
					const second = yield* attempt(first.job)
					expect(second.job).toBe(first.job)
					expect(images).toBe(1)
				}),
		)
	})

	it("reads nothing again for a message that is prepared", () =>
		tries({}, (attempt) =>
			Effect.gen(function* () {
				const job = arrived({
					file: chart,
					image: null,
					imageLine: "[line]",
					documents: [notes("one")],
					documentLines: ["[one]"],
				})
				expect((yield* attempt(job)).job).toBe(job)
			}),
		))
})
