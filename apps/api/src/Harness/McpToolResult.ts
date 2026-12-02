import * as Base64 from "effect/encoding/Base64"
import * as Result from "effect/Result"
import type { McpCallOutcome, McpContent } from "../Pi/PiMcpTypes.ts"
import { toolResultFilePath } from "../Workspace/ToolResultFiles.ts"
import type { ToolResultFile } from "../Workspace/ToolResultFiles.ts"
import { MAX_INLINE_IMAGE_BYTES } from "../Workspace/WorkspaceTools.ts"

const imageNames = new Map([
	["image/png", "png"],
	["image/jpeg", "jpg"],
	["image/gif", "gif"],
	["image/webp", "webp"],
])
const maxImages = 16
const inlineJsonChars = 4096

export const prepareMcpToolResult = async (
	outcome: Extract<McpCallOutcome, { readonly ok: true }>,
	origin: { readonly turn: number; readonly taskId: number },
	save: (files: ReadonlyArray<ToolResultFile>) => Promise<boolean>,
	inlineImages: boolean,
) => {
	const content = outcome.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
	const files: Array<ToolResultFile> = []
	const images: Array<Extract<McpContent, { readonly type: "image" }>> = []
	let omitted = 0
	for (const [index, part] of outcome.content.entries()) {
		if (part.type === "image") {
			const extension = imageNames.get(part.mimeType)
			const decoded = Base64.decode(part.data)
			if (
				extension !== undefined &&
				Result.isSuccess(decoded) &&
				decoded.success.byteLength <= MAX_INLINE_IMAGE_BYTES &&
				files.length < maxImages
			) {
				files.push({ name: `${index + 1}.${extension}`, content: decoded.success })
				if (inlineImages) {
					images.push(part)
				}
			} else {
				omitted++
			}
		}
	}
	const json =
		outcome.structuredContent === undefined ? undefined : JSON.stringify(outcome.structuredContent)
	const inline = json !== undefined && json.length <= inlineJsonChars && !content.includes(json)
	if (json !== undefined && json.length > inlineJsonChars) {
		files.push({ name: "structured.json", content: json })
	}
	const saved = files.length === 0 || (await save(files))
	const references = saved
		? files.map(({ name }) => {
				const path = toolResultFilePath(origin.turn, origin.taskId, name)
				return name === "structured.json"
					? `Structured tool result: ${path}`
					: `Tool result image: ${path}`
			})
		: ["The tool result files could not be saved in the workspace."]
	const text = [
		...references,
		...(omitted === 0 ? [] : [`[${omitted} tool result images exceeded the supported limits.]`]),
		...(inline ? [content.length === 0 ? json : `Structured tool result: ${json}`] : []),
		...content,
	]
	return {
		content: [...text.map((text) => ({ type: "text" as const, text })), ...(saved ? images : [])],
		isError: outcome.isError || !saved,
		...(omitted > 0 || !saved ? { truncated: true as const } : {}),
	}
}
