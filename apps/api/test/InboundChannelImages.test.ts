import { describe, expect, it } from "vitest"
import type { ChannelFile } from "@checkfu/integrations/channel-messages"
import {
	MAX_CHANNEL_DOCUMENTS,
	channelDocuments,
	channelFileName,
	mountedAttachment,
	undeliveredAttachments,
} from "../src/Incoming/InboundChannelImages.ts"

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
})
