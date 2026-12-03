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
	const content: Array<McpContent> = []
	const files: Array<ToolResultFile> = []
	let omitted = 0
	for (const [index, part] of outcome.content.entries()) {
		if (part.type === "text") {
			content.push(part)
			continue
		}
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
				content.push(part)
			}
		} else {
			omitted++
		}
	}
	const text = content.filter((part) => part.type === "text")
	const json =
		outcome.structuredContent === undefined ? undefined : JSON.stringify(outcome.structuredContent)
	const inline =
		json !== undefined && json.length <= inlineJsonChars && !text.some((part) => part.text === json)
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
	const preface = [
		...references,
		...(omitted === 0 ? [] : [`[${omitted} tool result images exceeded the supported limits.]`]),
		...(inline ? [text.length === 0 ? json : `Structured tool result: ${json}`] : []),
	]
	return {
		content: [
			...preface.map((text) => ({ type: "text" as const, text })),
			...(saved ? content : text),
		],
		isError: outcome.isError || !saved,
		...(omitted > 0 || !saved ? { truncated: true as const } : {}),
	}
}
