import * as Tool from "effect/ai/Tool"
import * as Schema from "effect/Schema"
import type { GeneratedToolDescriptor } from "./GeneratedRuntime.ts"

export const MCP_METHODS = ["GET", "POST", "PUT", "DELETE"] as const
const QueryPrimitiveSchema = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])
export const QueryMapSchema = Schema.Record(
	Schema.String,
	Schema.Union([QueryPrimitiveSchema, Schema.Array(QueryPrimitiveSchema)]),
)

const querySchema = Schema.decodeUnknownSync(Schema.JsonObject)(
	Tool.getJsonSchemaFromSchema(QueryMapSchema),
)

export interface CodeModeToolDefinition {
	readonly name: "search" | "execute_read" | "execute_write" | "message"
	readonly title: string
	readonly description: string
	readonly readOnly: boolean
	readonly idempotent: boolean
	readonly destructive: boolean
	readonly inputSchema: Schema.JsonObject
}

export const CODE_MODE_TOOLS: ReadonlyArray<CodeModeToolDefinition> = [
	{
		name: "search",
		title: "Search Checkfu API endpoints",
		description:
			"Search the Checkfu OpenAPI surface by keyword, HTTP method, or path prefix to discover exact methods, paths, and descriptions before calling execute_read or execute_write.",
		readOnly: true,
		idempotent: true,
		destructive: false,
		inputSchema: {
			type: "object",
			additionalProperties: false,
			properties: {
				query: {
					type: "string",
					description: "Keyword(s) matching tool name, path, or description.",
				},
				method: { type: "string", enum: [...MCP_METHODS] },
				path_prefix: { type: "string", description: "Optional path prefix such as /v1/sessions." },
				limit: { type: "integer", minimum: 1, maximum: 25, default: 10 },
				offset: {
					type: "integer",
					minimum: 0,
					description: "Pass next_offset from the previous search with the same filters.",
				},
			},
		},
	},
	{
		name: "execute_read",
		title: "Execute read-only Checkfu API calls",
		description:
			"Execute one or more strictly read-only (GET) Checkfu API requests. Write methods are rejected at runtime so clients can auto-approve reads.",
		readOnly: true,
		idempotent: true,
		destructive: false,
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["calls"],
			properties: {
				calls: {
					type: "array",
					minItems: 1,
					maxItems: 20,
					items: {
						type: "object",
						additionalProperties: false,
						required: ["method", "path"],
						properties: {
							method: { type: "string", enum: ["GET"] },
							path: { type: "string", pattern: "^/v1/" },
							query: querySchema,
						},
					},
				},
			},
		},
	},
	{
		name: "execute_write",
		title: "Execute mutating Checkfu API calls with declared endpoint manifest",
		description:
			"Execute Checkfu API calls that may create, update, or delete resources. Every call MUST match an explicit { method, path } entry declared in `endpoints`, which is displayed for human approval and enforced at runtime.",
		readOnly: false,
		idempotent: false,
		destructive: true,
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["endpoints", "calls"],
			properties: {
				endpoints: {
					type: "array",
					minItems: 1,
					maxItems: 20,
					description:
						"Explicit manifest of every { method, path } this call is allowed to invoke.",
					items: {
						type: "object",
						additionalProperties: false,
						required: ["method", "path"],
						properties: {
							method: { type: "string", enum: [...MCP_METHODS] },
							path: { type: "string", pattern: "^/v1/" },
						},
					},
				},
				calls: {
					type: "array",
					minItems: 1,
					maxItems: 20,
					items: {
						type: "object",
						additionalProperties: false,
						required: ["method", "path"],
						properties: {
							method: { type: "string", enum: [...MCP_METHODS] },
							path: { type: "string", pattern: "^/v1/" },
							query: querySchema,
							body: {},
							idempotency_key: { type: "string" },
						},
					},
				},
			},
		},
	},
	{
		name: "message",
		title: "Message a Checkfu agent",
		description:
			"Send one message to an agent and get its answer in the same call. Pass the same key to continue the conversation. A status of requires_action means the agent waits for a confirmation or tool result instead of answering.",
		readOnly: false,
		idempotent: false,
		destructive: false,
		inputSchema: {
			type: "object",
			additionalProperties: false,
			required: ["agent_id", "input"],
			properties: {
				agent_id: { type: "string" },
				input: { type: "string", minLength: 1 },
				key: { type: "string", description: "Your name for the conversation, to continue it." },
				timeout_ms: { type: "integer", minimum: 100, maximum: 120_000 },
			},
		},
	},
]

const CANONICAL_API_ORIGIN = "https://api.checkfu.internal"
const UNSAFE_API_PATH = /[\\;]|%(?:2f|5c|2e|3b|[01][0-9a-f]|7f)/iu

const hasControlCharacter = (value: string): boolean => {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index)
		if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
			return true
		}
	}
	return false
}

export const normalizeApiPath = (raw: string): string => {
	const stripped = raw.split("?")[0]?.split("#")[0] ?? ""
	if (!stripped.startsWith("/v1/")) {
		throw new Error(`Path must start with /v1/: ${JSON.stringify(raw)}`)
	}
	if (!stripped.isWellFormed() || hasControlCharacter(stripped) || UNSAFE_API_PATH.test(stripped)) {
		throw new Error(`Invalid or non-canonical API path: ${JSON.stringify(raw)}`)
	}
	const segments = stripped.split("/").slice(1)
	if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
		throw new Error(`Invalid or non-canonical API path: ${JSON.stringify(raw)}`)
	}
	const normalized = `/${segments.join("/")}`
	const target = `${CANONICAL_API_ORIGIN}${normalized}`
	const parsed = URL.canParse(target) ? new URL(target) : undefined
	if (
		parsed === undefined ||
		parsed.origin !== CANONICAL_API_ORIGIN ||
		parsed.search !== "" ||
		parsed.hash !== "" ||
		parsed.pathname !== normalized ||
		!parsed.pathname.startsWith("/v1/")
	) {
		throw new Error(`Invalid or non-canonical API path: ${JSON.stringify(raw)}`)
	}
	return normalized
}

const isTemplateParameter = (segment: string): boolean =>
	segment.startsWith("{") && segment.endsWith("}") && segment.length > 2

const matchesPathTemplate = (template: string, concretePath: string): boolean => {
	const templateSegments = template.split("/").slice(1)
	const pathSegments = concretePath.split("/").slice(1)
	if (templateSegments.length !== pathSegments.length) {
		return false
	}
	return templateSegments.every((segment, index) => {
		if (isTemplateParameter(segment)) {
			return (pathSegments[index] ?? "").length > 0
		}
		return segment === pathSegments[index]
	})
}

const compareTemplateSpecificity = (a: string, b: string): number => {
	const aSegments = a.split("/").slice(1)
	const bSegments = b.split("/").slice(1)
	const aLiterals = aSegments.filter((segment) => !isTemplateParameter(segment)).length
	const bLiterals = bSegments.filter((segment) => !isTemplateParameter(segment)).length
	if (aLiterals !== bLiterals) {
		return aLiterals - bLiterals
	}
	const length = Math.min(aSegments.length, bSegments.length)
	for (let index = 0; index < length; index += 1) {
		const aLiteral = !isTemplateParameter(aSegments[index] ?? "")
		const bLiteral = !isTemplateParameter(bSegments[index] ?? "")
		if (aLiteral !== bLiteral) {
			return aLiteral ? 1 : -1
		}
	}
	return 0
}

/**
 * Find the most specific catalog operation matching `method` and canonical `concretePath`,
 * preferring templates with literal segments over `{param}` wildcards.
 */
export const findMatchingOperation = <T extends Pick<GeneratedToolDescriptor, "method" | "path">>(
	catalog: ReadonlyArray<T>,
	method: string,
	concretePath: string,
): T | undefined => {
	const normalizedMethod = method.toUpperCase()
	let best: T | undefined
	for (const descriptor of catalog) {
		if (
			descriptor.method.toUpperCase() !== normalizedMethod ||
			!matchesPathTemplate(descriptor.path, concretePath)
		) {
			continue
		}
		if (best === undefined || compareTemplateSpecificity(descriptor.path, best.path) > 0) {
			best = descriptor
		}
	}
	return best
}
