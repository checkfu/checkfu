import * as Schema from "effect/Schema"
import { mcpSampleCaption, mcpSamplePng, mcpSampleStructure } from "./FakeMcpServer.ts"

export const richMcpPrompt =
	"Retrieve both versions of the report image and publish the first image."
export const richMcpReply = "Both reports were loaded and the first image was saved."
export const richMcpTool = "mcp__reports__image"
export const richMcpFile = "report.png"
export const richMcpCallIds = [
	"toolu_rich_image",
	"toolu_rich_mixed",
	"toolu_rich_publish",
] as const

const isJsonObject = Schema.is(Schema.JsonObject)
const isJsonArray = Schema.is(Schema.Array(Schema.Json))
const imageTypes = new Set(["image", "input_image", "image_url", "file"])
const isImageBlock = (part: unknown) =>
	isJsonObject(part) && typeof part["type"] === "string" && imageTypes.has(part["type"])

export const hasInlineImageCaption = (value: unknown): boolean => {
	if (isJsonArray(value)) {
		return (
			value.some((part, index) => {
				if (!isImageBlock(part) || !JSON.stringify(part).includes(mcpSamplePng)) {
					return false
				}
				// Claude adds a source label after an image. The caption must still follow
				// the fixture image within this result and precede the next image.
				const afterImage = value.slice(index + 1)
				const nextImage = afterImage.findIndex(isImageBlock)
				return (nextImage === -1 ? afterImage : afterImage.slice(0, nextImage)).some(
					(block) =>
						isJsonObject(block) &&
						(block["type"] === "text" || block["type"] === "input_text") &&
						typeof block["text"] === "string" &&
						block["text"].trim() === mcpSampleCaption,
				)
			}) || value.some(hasInlineImageCaption)
		)
	}
	return isJsonObject(value) && Object.values(value).some(hasInlineImageCaption)
}

export const richMcpStep = (
	result: (
		id: string,
		index: number,
	) => { readonly text: string; readonly isError?: boolean } | undefined,
):
	| { readonly text: string }
	| { readonly id: string; readonly tool: string; readonly input: Schema.JsonObject } => {
	const image = result(richMcpCallIds[0], 0)
	if (image === undefined) {
		return { id: richMcpCallIds[0], tool: richMcpTool, input: { caption: false } }
	}
	const firstPath =
		/Tool result image: (\/workspace\/\.checkfu\/tool-results\/[1-9][0-9]*\/[1-9][0-9]*\/[1-9][0-9]*\.png)/u.exec(
			image.text,
		)?.[1]
	if (image.isError || firstPath === undefined) {
		return { text: "The image result was missing." }
	}
	const mixed = result(richMcpCallIds[1], 1)
	if (mixed === undefined) {
		return { id: richMcpCallIds[1], tool: richMcpTool, input: { caption: true } }
	}
	if (
		mixed.isError ||
		!mixed.text.includes(JSON.stringify(mcpSampleStructure)) ||
		!mixed.text.includes(mcpSampleCaption)
	) {
		return { text: "The mixed result was incomplete." }
	}
	const copied = result(richMcpCallIds[2], 2)
	if (copied === undefined) {
		return {
			id: richMcpCallIds[2],
			tool: "bash",
			input: { command: `cp "${firstPath}" /mnt/session/outputs/${richMcpFile}` },
		}
	}
	return { text: copied.isError ? "The image copy failed." : richMcpReply }
}
