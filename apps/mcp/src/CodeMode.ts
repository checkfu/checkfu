import { CodingTaskInput, MessageAgentBody } from "@checkfu/sdk/Api"
import { MessageText, MicroUsd } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"
import type { GeneratedToolDescriptor } from "./GeneratedRuntime.ts"

const MCP_METHODS = ["GET", "POST", "PUT", "DELETE"] as const

const QueryPrimitiveSchema = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])
const QueryMapSchema = Schema.Record(
	Schema.String,
	Schema.Union([QueryPrimitiveSchema, Schema.Array(QueryPrimitiveSchema)]),
)

const method = Schema.Literals(MCP_METHODS)
const path = Schema.String.check(
	Schema.isPattern(/^\/v1\//u, {
		expected: "a path that starts with /v1/, such as /v1/agents",
	}),
)
const query = Schema.optionalKey(QueryMapSchema)
const endpoint = Schema.Struct({ method, path })
const batch = <S extends Schema.Top>(item: S) =>
	Schema.Array(item).check(Schema.isBetweenLength(1, 20))

const resourceId = (expected: string) =>
	Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u, { expected }))

export const inputs = {
	search: Schema.Struct({
		query: Schema.optionalKey(Schema.String),
		method: Schema.optionalKey(method),
		path_prefix: Schema.optionalKey(Schema.String),
		limit: Schema.optionalKey(
			Schema.Int.annotate({ default: 10, description: "Clamped to 1 through 25." }),
		),
		offset: Schema.optionalKey(
			Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
				description: "Pass next_offset from the previous search with the same filters.",
			}),
		),
	}),
	execute_read: Schema.Struct({
		calls: batch(
			Schema.Struct({
				method: Schema.optionalKey(
					Schema.Literal("GET").annotate({
						message:
							"execute_read refuses non-read methods. Use GET or declare a write with execute_write.",
					}),
				),
				path,
				query,
			}),
		),
	}),
	execute_write: Schema.Struct({
		endpoints: batch(endpoint),
		calls: batch(
			Schema.Struct({
				...endpoint.fields,
				query,
				body: Schema.optionalKey(Schema.Json),
				idempotency_key: Schema.optionalKey(Schema.String),
			}),
		),
	}),
	message: Schema.Struct({
		agent_id: resourceId("an agent ID (agent_...)"),
		input: MessageText.check(Schema.isPattern(/\S/u, { expected: "a message that is not blank" })),
		// Said shorter than in the API: every client reads the whole tool list into its model's context.
		key: Schema.optionalKey(
			MessageAgentBody.fields.key.schema.annotate({
				description: "Without one, each message starts a new session",
			}),
		),
		actor: Schema.optionalKey(
			MessageAgentBody.fields.actor.schema.annotate({
				description: "The person this is for: a user ID, an email or a name",
			}),
		),
		timeout_ms: Schema.optionalKey(
			MessageAgentBody.fields.timeout_ms.schema.annotate({
				description: "Longest wait, 60000 by default",
			}),
		),
		idempotency_key: Schema.optionalKey(
			Schema.String.annotate({
				description: "A new value per message; repeat it on a retry, so the message is sent once",
			}),
		),
	}),
	delegate_task: Schema.Struct({
		// Tool arguments are kept by clients and model providers, so no tool takes a repository token.
		...Struct.pick(CodingTaskInput.fields, ["agent", "task"]),
		// The API checks the address. Its own texts for these two fields are longer than the other arguments together.
		repository: Schema.String.annotate({
			description: "Repository URL, https://github.com/<owner>/<repository>",
		}),
		budget_micro_usd: MicroUsd.annotate({
			description: "The most to spend on models, in millionths of a US dollar",
		}).check(Schema.isGreaterThan(0)),
		idempotency_key: Schema.optionalKey(Schema.String),
	}),
	task_status: Schema.Struct({
		task_id: resourceId("the id delegate_task returned"),
		changes: Schema.optionalKey(
			Schema.Literals(["diff", "patch"]).annotate({
				description: "Include the change, for git apply (diff) or git am (patch)",
			}),
		),
	}),
}

export interface CodeModeToolDefinition {
	readonly name: keyof typeof inputs
	readonly title: string
	readonly description: string
	readonly readOnly: boolean
	readonly idempotent: boolean
	readonly destructive: boolean
	readonly inputSchema: Schema.JsonObject
}

const definitions: ReadonlyArray<Omit<CodeModeToolDefinition, "inputSchema">> = [
	{
		name: "search",
		title: "Search the API",
		description:
			"Before execute_read or execute_write, find API endpoints by keyword, HTTP method or path prefix, with their exact paths, query parameters and bodies. In a body, ? marks an optional field, and {...} an object cut short: search for the endpoint's name to see it whole. What is not listed, such as adding a provider key, needs the dashboard, CLI or HTTP API.",
		readOnly: true,
		idempotent: true,
		destructive: false,
	},
	{
		name: "execute_read",
		title: "Read from the API",
		description:
			"Make read-only (GET) Checkfu API calls. Writes are refused, so clients can approve reads automatically.",
		readOnly: true,
		idempotent: true,
		destructive: false,
	},
	{
		name: "execute_write",
		title: "Write to the API",
		description:
			"Make Checkfu API calls that may create, update or delete. Declare every { method, path } in `endpoints`, shown to a person for approval; a call it does not list is refused.",
		readOnly: false,
		idempotent: false,
		destructive: true,
	},
	{
		name: "message",
		title: "Message an agent",
		description:
			"Send an agent one message and get its answer in the same call. Pass the same key to continue the conversation. If next is set, the agent still works or waits for an approval or tool result: do what next says; send no new message.",
		readOnly: false,
		idempotent: false,
		destructive: false,
	},
	{
		name: "delegate_task",
		title: "Delegate a coding task",
		description:
			"Hand one change in a public GitHub repository to an agent. Returns at once; follow the id with task_status. Pull requests and private repositories need the API, CLI or SDK.",
		readOnly: false,
		idempotent: false,
		destructive: false,
	},
	{
		name: "task_status",
		title: "Read a coding task",
		description:
			"Read a delegated task's status and summary, and its change once artifacts is available.",
		readOnly: true,
		idempotent: true,
		destructive: false,
	},
]

export const CODE_MODE_TOOLS: ReadonlyArray<CodeModeToolDefinition> = definitions.map((tool) => {
	const { schema, definitions } = Schema.toJsonSchemaDocument(inputs[tool.name], {
		onExcessProperty: "error",
	})
	return {
		...tool,
		inputSchema: Schema.decodeUnknownSync(Schema.JsonObject)({
			...schema,
			...(Object.keys(definitions).length > 0 ? { $defs: definitions } : {}),
		}),
	}
})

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

const isTemplateParameter = (segment: string): boolean =>
	segment.startsWith("{") && segment.endsWith("}") && segment.length > 2

export const normalizeApiPath = (raw: string): string => {
	if (raw.includes("?") || raw.includes("#")) {
		throw new Error(
			"Invalid or non-canonical API path. Omit fragments and use the query field for parameters.",
		)
	}
	if (!raw.startsWith("/v1/")) {
		throw new Error(`Path must start with /v1/: ${JSON.stringify(raw)}`)
	}
	if (!raw.isWellFormed() || hasControlCharacter(raw) || UNSAFE_API_PATH.test(raw)) {
		throw new Error(`Invalid or non-canonical API path: ${JSON.stringify(raw)}`)
	}
	const segments = raw.split("/").slice(1)
	const parameter = segments.find(isTemplateParameter)
	if (parameter !== undefined) {
		throw new Error(`Replace ${parameter} in ${JSON.stringify(raw)} with its value.`)
	}
	if (raw.endsWith("/")) {
		throw new Error(`Remove the slash at the end of ${JSON.stringify(raw)}.`)
	}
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

const MAX_LISTED_BODY = 2000

/** A body type short enough to list: its most deeply nested objects are cut until it fits. */
export const outlineBody = (body: string): string => {
	const cut = (depth: number) => {
		let level = 0
		let text = ""
		for (const character of body) {
			level += character === "{" ? 1 : 0
			text += level <= depth ? character : level === depth + 1 && character === "{" ? "{...}" : ""
			level -= character === "}" ? 1 : 0
		}
		return text.replaceAll(/(?:\{\.{3}\} \| )+(?=\{\.{3}\})/gu, "")
	}
	const depths = [6, 5, 4, 3, 2]
	return body.length <= MAX_LISTED_BODY
		? body
		: (depths.map(cut).find((text) => text.length <= MAX_LISTED_BODY) ?? cut(1))
}

/**
 * Keeps the operations under a path prefix. A prefix that names a resource by ID, such as
 * /v1/sessions/sess_1, keeps those under its template.
 */
export const pathFilter = <T extends Pick<GeneratedToolDescriptor, "path">>(
	catalog: ReadonlyArray<T>,
	given: string | undefined,
): ((operation: T) => boolean) => {
	if (given === undefined) {
		return () => true
	}
	const prefix = `/v1/${given.replace(/^\/?(?:v1(?:\/|$))?/u, "")}`
	const under = ({ path }: T) => path.startsWith(prefix)
	if (catalog.some(under)) {
		return under
	}
	const concrete = prefix.replace(/\/$/u, "")
	const depth = concrete.split("/").length
	return ({ path }) => matchesPathTemplate(path.split("/").slice(0, depth).join("/"), concrete)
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
