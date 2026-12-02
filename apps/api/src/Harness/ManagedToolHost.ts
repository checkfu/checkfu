import { decodeAgentTools } from "@checkfu/domain/Mcp/McpServers"
import type { AgentTool } from "@checkfu/domain/Mcp/McpServers"
import { compile } from "@earendil-works/pi-schema"
import { formats } from "@earendil-works/pi-schema/formats"
import * as Base64 from "effect/encoding/Base64"
import * as Result from "effect/Result"
import type * as Schema from "effect/Schema"
import type { SessionMcp } from "../Pi/PiMcpSession.ts"
import type { McpCallOutcome } from "../Pi/PiMcpTypes.ts"
import type { HarnessTurnRequest } from "./TurnContract.ts"
import type { WorkspaceTool } from "../Workspace/WorkspaceTools.ts"
import { MAX_INLINE_IMAGE_BYTES } from "../Workspace/WorkspaceTools.ts"
import { toolResultFilePath } from "../Workspace/ToolResultFiles.ts"
import type { ToolResultFile } from "../Workspace/ToolResultFiles.ts"
import type {
	HarnessToolDeclaration,
	HarnessToolHost,
	HarnessToolImage,
	HarnessToolOutcome,
} from "./HarnessTools.ts"
import { toolError } from "./ToolActions.ts"
import type { ManagedTool, ManagedToolResult, makeHarnessToolActions } from "./ToolActions.ts"

const parametersOf = (schema: {
	readonly [key: string]: Schema.Json
}): WorkspaceTool["parameters"] => ({
	...schema,
	type: "object",
})

type SaveFiles = (
	request: HarnessTurnRequest,
	files: ReadonlyArray<ToolResultFile>,
	taskId: number,
	signal: AbortSignal,
) => Promise<boolean>

const imageNames = new Map([
	["image/png", "png"],
	["image/jpeg", "jpg"],
	["image/gif", "gif"],
	["image/webp", "webp"],
])
const maxImages = 16
const inlineJsonChars = 4096

const resultOf = async (
	outcome: McpCallOutcome,
	request: HarnessTurnRequest,
	taskId: number,
	signal: AbortSignal,
	save: SaveFiles,
	inlineImages: boolean,
	outputSchema: Schema.JsonObject | undefined,
): Promise<ManagedToolResult> => {
	if (!outcome.ok) {
		return toolError(outcome.message)
	}
	const content = outcome.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
	const files: Array<ToolResultFile> = []
	const images: Array<HarnessToolImage> = []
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
	const saved = files.length === 0 || (await save(request, files, taskId, signal))
	const references = saved
		? files.map(({ name }) => {
				const path = toolResultFilePath(request.turn, taskId, name)
				return name === "structured.json"
					? `Structured tool result: ${path}`
					: `Tool result image: ${path}`
			})
		: ["The tool result files could not be saved in the workspace."]
	const truncated = omitted > 0 || !saved
	const text = [
		...references,
		...(omitted === 0 ? [] : [`[${omitted} tool result images exceeded the supported limits.]`]),
		...(inline ? [content.length === 0 ? json : `Structured tool result: ${json}`] : []),
		...content,
	]
	return {
		content: [...text.map((text) => ({ type: "text" as const, text })), ...(saved ? images : [])],
		isError: outcome.isError || !saved,
		...(outputSchema === undefined || outcome.structuredContent === undefined
			? {}
			: { structuredOutput: outcome.structuredContent }),
		...(truncated ? { truncated: true } : {}),
	}
}

interface Registration {
	readonly declaration: HarnessToolDeclaration
	readonly policy: ManagedTool
}

export const makeManagedToolHost = (options: {
	readonly workspace: ReadonlyArray<WorkspaceTool>
	readonly executeWorkspace: HarnessToolHost["call"]
	readonly actions: ReturnType<typeof makeHarnessToolActions>
	readonly createMcp: (turn: () => number, tools: () => ReadonlyArray<AgentTool>) => SessionMcp
	readonly saveFiles: SaveFiles
	readonly inlineImages?: boolean
}) => {
	const names = new Set(options.workspace.map(({ name }) => name))
	let admitted:
		| { readonly request: HarnessTurnRequest; readonly declared: ReadonlyArray<AgentTool> }
		| undefined
	let mcp: SessionMcp | undefined
	let current:
		| { readonly operation: string; readonly catalog: Promise<ReadonlyMap<string, Registration>> }
		| undefined

	const build = async (request: HarnessTurnRequest, signal?: AbortSignal) => {
		const declared = request.tools === undefined ? [] : decodeAgentTools(request.tools)
		admitted = { request, declared }
		const tools = new Map<string, Registration>()
		for (const tool of declared) {
			if (tool.type === "custom" && !names.has(tool.name)) {
				tools.set(tool.name, {
					declaration: {
						name: tool.name,
						description: tool.description,
						parameters: parametersOf(tool.input_schema),
					},
					policy: { name: tool.name, server: "", awaits: "result" },
				})
			}
		}
		if (request.mcp === undefined) {
			return tools
		}
		const loaded = (mcp ??= options.createMcp(
			() => admitted?.request.turn ?? 0,
			() => admitted?.declared ?? [],
		))
		if (!loaded.publish(request.turn, request.mcp)) {
			throw new Error("This turn cannot publish its tool catalog.")
		}
		await loaded.discover(request.turn, signal)
		signal?.throwIfAborted()
		for (const tool of loaded.managedTools()) {
			if (names.has(tool.name) || tools.has(tool.name)) {
				continue
			}
			tools.set(tool.name, {
				declaration: {
					name: tool.name,
					description: tool.description,
					parameters: parametersOf(tool.parameters),
					...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
				},
				policy: {
					name: tool.publicName,
					server: tool.server,
					awaits: tool.permission === "ask" ? "confirmation" : null,
					execute: async (args, active, taskId) =>
						resultOf(
							await tool.execute(args, active),
							request,
							taskId,
							active,
							options.saveFiles,
							options.inlineImages === true,
							tool.outputSchema,
						),
				},
			})
		}
		return tools
	}

	const catalog = (request: HarnessTurnRequest, signal?: AbortSignal) => {
		if (current?.operation === request.operationId) {
			return current.catalog
		}
		const operation = request.operationId
		const loading = build(request, signal).catch((error: unknown) => {
			if (current?.operation === operation) {
				current = undefined
			}
			throw error
		})
		current = { operation, catalog: loading }
		return loading
	}

	const list: HarnessToolHost["list"] = async (request, signal) => [
		...options.workspace,
		...Array.from((await catalog(request, signal)).values(), ({ declaration }) => declaration),
	]
	const listAutomaticallyAllowed: HarnessToolHost["list"] = async (request, signal) => [
		...options.workspace,
		...Array.from((await catalog(request, signal)).values())
			.filter(({ policy }) => policy.awaits === null)
			.map(({ declaration }) => declaration),
	]
	const listConnectors: HarnessToolHost["list"] = async (request, signal) =>
		Array.from((await catalog(request, signal)).values())
			.filter(({ policy }) => policy.server !== "")
			.map(({ declaration }) => declaration)
	const call: HarnessToolHost["call"] = async (request, call, signal, visibility) => {
		signal.throwIfAborted()
		if (names.has(call.name)) {
			return options.executeWorkspace(request, call, signal, visibility)
		}
		const target = (await catalog(request, signal)).get(call.name)
		if (
			target === undefined ||
			!compile(target.declaration.parameters, { formats }).check(call.arguments)
		) {
			return {
				kind: "result",
				result: toolError("This tool and its arguments must match the offered catalog."),
			} satisfies HarnessToolOutcome
		}
		return options.actions.invoke(request, call, target.policy, signal, visibility)
	}
	return { call, list, listAutomaticallyAllowed, listConnectors }
}
