import type * as Schema from "effect/Schema"
import type { GeneratedToolDescriptor } from "./GeneratedRuntime.ts"

export interface CodeModeEndpointDeclaration {
	readonly method: string
	readonly path: string
}

export interface CodeModeApiCall {
	readonly method: string
	readonly path: string
	readonly query?: Readonly<Record<string, string | number | boolean>>
	readonly body?: unknown
	readonly idempotency_key?: string
}

export interface CodeModeToolDefinition {
	readonly name: "search" | "execute_read" | "execute_write" | "message"
	readonly title: string
	readonly description: string
	readonly readOnly: boolean
	readonly idempotent: boolean
	readonly destructive: boolean
	readonly inputSchema: Schema.JsonObject
}

const READ_ONLY_METHODS = new Set(["GET", "HEAD"])
const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"])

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
				method: { type: "string", enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] },
				path_prefix: { type: "string", description: "Optional path prefix such as /v1/sessions." },
				limit: { type: "integer", minimum: 1, maximum: 25, default: 10 },
			},
		},
	},
	{
		name: "execute_read",
		title: "Execute read-only Checkfu API calls",
		description:
			"Execute one or more strictly read-only (GET/HEAD) Checkfu API requests. Write methods are rejected at runtime so clients can auto-approve reads.",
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
							method: { type: "string", enum: ["GET", "HEAD"] },
							path: { type: "string", pattern: "^/v1/" },
							query: {
								type: "object",
								additionalProperties: { type: ["string", "number", "boolean"] },
							},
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
		destructive: false,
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
							method: { type: "string", enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] },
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
							method: { type: "string", enum: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] },
							path: { type: "string", pattern: "^/v1/" },
							query: {
								type: "object",
								additionalProperties: { type: ["string", "number", "boolean"] },
							},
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

const endpointManifestKey = (method: string, path: string): string =>
	`${method.toUpperCase()} ${normalizeApiPath(path)}`

export interface CodeModeCallResult {
	readonly method: string
	readonly path: string
	readonly status: number
	readonly body: unknown
}

export type CodeModeExecutor = (call: {
	readonly method: string
	readonly path: string
	readonly query?: Readonly<Record<string, string | number | boolean>>
	readonly body?: unknown
	readonly idempotencyKey?: string
}) => Promise<{ readonly status: number; readonly body: unknown }>

/**
 * Runtime handler factory for the 3-tool Code Mode MCP surface (`search`, `execute_read`,
 * `execute_write`) backed by the Forge-generated Checkfu endpoint catalog.
 */
export const makeCodeModeMcp = (
	catalog: ReadonlyArray<GeneratedToolDescriptor>,
	executeApi: CodeModeExecutor,
) => {
	const search = (input: {
		readonly query?: string
		readonly method?: string
		readonly path_prefix?: string
		readonly limit?: number
	}) => {
		const terms = (input.query ?? "")
			.toLowerCase()
			.split(/\s+/)
			.filter((t) => t.length > 0)
		const methodFilter = input.method?.toUpperCase()
		const prefix = input.path_prefix
		const limit = Math.max(1, Math.min(25, Math.floor(input.limit ?? 10)))

		const matched = catalog
			.filter((tool) => {
				if (methodFilter !== undefined && tool.method.toUpperCase() !== methodFilter) {
					return false
				}
				if (prefix !== undefined && !tool.path.startsWith(prefix)) {
					return false
				}
				if (terms.length === 0) {
					return true
				}
				const haystack =
					`${tool.name} ${tool.title} ${tool.method} ${tool.path} ${tool.description}`.toLowerCase()
				return terms.every((term) => haystack.includes(term))
			})
			.slice(0, limit)
			.map((tool) => ({
				name: tool.name,
				method: tool.method,
				path: tool.path,
				title: tool.title,
				description: tool.description,
				readOnly: tool.readOnly,
			}))

		return { total: matched.length, endpoints: matched }
	}

	const executeRead = async (input: {
		readonly calls: ReadonlyArray<CodeModeApiCall>
	}): Promise<ReadonlyArray<CodeModeCallResult>> => {
		if (input.calls.length === 0 || input.calls.length > 20) {
			throw new Error("execute_read requires between 1 and 20 calls.")
		}
		for (const call of input.calls) {
			const method = call.method.toUpperCase()
			if (!READ_ONLY_METHODS.has(method)) {
				throw new Error(
					`execute_read refuses non-read method "${method}" on ${call.path}. Use execute_write with an explicit endpoints manifest.`,
				)
			}
			normalizeApiPath(call.path)
		}
		const results: Array<CodeModeCallResult> = []
		for (const call of input.calls) {
			const method = call.method.toUpperCase()
			const path = normalizeApiPath(call.path)
			const res = await executeApi({
				method,
				path,
				...(call.query === undefined ? {} : { query: call.query }),
			})
			results.push({ method, path, status: res.status, body: res.body })
		}
		return results
	}

	const executeWrite = async (input: {
		readonly endpoints: ReadonlyArray<CodeModeEndpointDeclaration>
		readonly calls: ReadonlyArray<CodeModeApiCall>
	}): Promise<ReadonlyArray<CodeModeCallResult>> => {
		if (input.endpoints.length === 0 || input.calls.length === 0 || input.calls.length > 20) {
			throw new Error("execute_write requires a non-empty endpoints manifest and 1..20 calls.")
		}
		const declared = new Set<string>()
		for (const entry of input.endpoints) {
			const method = entry.method.toUpperCase()
			if (!ALLOWED_HTTP_METHODS.has(method)) {
				throw new Error(`Unsupported HTTP method in endpoints manifest: ${entry.method}`)
			}
			declared.add(endpointManifestKey(method, entry.path))
		}
		// Validate every call against the declared manifest BEFORE executing any call.
		for (const call of input.calls) {
			const method = call.method.toUpperCase()
			if (!ALLOWED_HTTP_METHODS.has(method)) {
				throw new Error(`Unsupported HTTP method: ${call.method}`)
			}
			const key = endpointManifestKey(method, call.path)
			if (!declared.has(key)) {
				throw new Error(
					`Undeclared write call blocked by runtime manifest: "${key}" was not declared in endpoints.`,
				)
			}
		}
		const results: Array<CodeModeCallResult> = []
		for (const call of input.calls) {
			const method = call.method.toUpperCase()
			const path = normalizeApiPath(call.path)
			const res = await executeApi({
				method,
				path,
				...(call.query === undefined ? {} : { query: call.query }),
				...(call.body === undefined ? {} : { body: call.body }),
				...(call.idempotency_key === undefined ? {} : { idempotencyKey: call.idempotency_key }),
			})
			results.push({ method, path, status: res.status, body: res.body })
		}
		return results
	}

	return {
		tools: CODE_MODE_TOOLS,
		search,
		executeRead,
		executeWrite,
	}
}
