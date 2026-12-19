import { describe, expect, it } from "vitest"
import type { ChannelFile } from "@checkfu/integrations/channel-messages"
import { undeliveredAttachments } from "../src/Incoming/InboundChannelImages.ts"

const file = (
	id: string,
	name: string | null,
	mediaType: string | null,
	size: number | null,
): ChannelFile => ({
	id,
	name,
	mediaType,
	size,
	credential: "slack_bot",
	request: new Request(`https://files.example/${id}`, { redirect: "manual" }),
})

describe("undeliveredAttachments", () => {
	it("names each attachment the agent will not see, and why, but not the delivered image", () => {
		const image = file("F1", "chart.png", "image/png", 2048)
		const lines = undeliveredAttachments(
			[
				image,
				file("F2", "report.pdf", "application/pdf", 1_572_864),
				file("F3", "rows.csv", "text/csv", 512),
				file("F4", "huge.png", "image/png", 4 * 1024 * 1024),
				file("F5", "second.jpg", "image/jpeg", 1000),
				file("F6", null, null, null),
			],
			{ url: image.request.url, mediaType: "image/png", size: 2048 },
		)
		expect(lines).toEqual([
			"[Attachment not delivered: report.pdf, application/pdf, 1.5 MB. Only images reach the agent for now.]",
			"[Attachment not delivered: rows.csv, text/csv, 512 B. Only images reach the agent for now.]",
			"[Attachment not delivered: huge.png, image/png, 4.0 MB. Images over 256 KB are not delivered.]",
			"[Attachment not delivered: second.jpg, image/jpeg, 1000 B. One image is delivered with each message.]",
			"[Attachment not delivered: an unnamed file. Only images reach the agent for now.]",
		])
	})

	it("says nothing when the only attachment is the delivered image", () => {
		const image = file("F1", "chart.png", "image/png", 2048)
		expect(
			undeliveredAttachments([image], {
				url: image.request.url,
				mediaType: "image/png",
				size: 2048,
			}),
		).toEqual([])
	})
})
