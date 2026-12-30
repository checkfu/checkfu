import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import { CreateSessionRunBody, CreateStatelessRunBody, MessageAgentBody } from "@checkfu/sdk/Api"
import { idempotencyHeaderError } from "@checkfu/sdk/IdempotencyKey"
import { MAX_ARTIFACT_BODY_BYTES } from "@checkfu/sdk/Schemas"
import * as McpProtocol from "effect/ai/McpProtocol"
import * as McpServer from "effect/ai/McpServer"
import * as Tool from "effect/ai/Tool"
import * as Toolkit from "effect/ai/Toolkit"
import * as ByteSize from "effect/ByteSize"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpMethod from "effect/http/HttpMethod"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpEffect from "effect/http/HttpEffect"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as HttpRouter from "effect/http/HttpRouter"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { legacyRequest } from "./LegacyTransport.ts"
import {
	CODE_MODE_TOOLS,
	inputs,
	findMatchingOperation,
	normalizeApiPath,
	outlineBody,
	pathFilter,
} from "./CodeMode.ts"
import type { CodeModeToolDefinition } from "./CodeMode.ts"
import { EXCLUDED_OPERATIONS } from "./generated/Excluded.ts"
import { GENERATED_API_VERSION, GENERATED_TOOLS } from "./generated/Tools.ts"
import {
	ApiBinding,
	CheckfuApiClient,
	MAX_TOOL_RESULT_CHARACTERS,
	TOOL_RESPONSE_TIMEOUT,
	callerCredentials,
	credentialHeaders,
	decodeJsonObject,
	hasCredential,
	isApiError,
	noUsableReply,
	oversizedToolResult,
	readToolBody,
	toolError,
	unreadableToolResult,
} from "./GeneratedRuntime.ts"
import type { ExcludedOperation, GeneratedToolDescriptor } from "./GeneratedRuntime.ts"

export const MCP_PATH = "/mcp"

const INSTRUCTIONS = [
	"Talk to an agent with message.",
	"Messages, runs, tests and evals can cost model usage, and a delete is final: ask the person before one they did not ask for.",
	"When scheduled work did not arrive, read GET /v1/automation_runs, then GET /v1/sessions/{session_id}/runs for the reason and the cost.",
	"Discover Checkfu API endpoints and what each accepts with search, execute strictly read-only GET calls with execute_read, and execute mutating calls with execute_write by declaring every { method, path } in the endpoints manifest.",
	"Create an agent (environment_id is optional on sessions), send user.message events or use POST /v1/sessions/{session_id}/runs, and use Automations for scheduled or event-driven workflows.",
	"Hand off a change in a public GitHub repository with delegate_task, then collect it with task_status.",
].join(" ")

const toCodeModeTool = (descriptor: CodeModeToolDefinition) =>
	Tool.dynamic(descriptor.name, {
		description: descriptor.description,
		parameters: descriptor.inputSchema,
		failure: Schema.Json,
	})
		.annotate(Tool.Title, descriptor.title)
		.annotate(Tool.Readonly, descriptor.readOnly)
		.annotate(Tool.Destructive, descriptor.destructive)
		.annotate(Tool.Idempotent, descriptor.idempotent)

const isJsonObject = Schema.is(Schema.JsonObject)
const bodyOf = Effect.map((result: Schema.JsonObject) => {
	const answer = result["body"]
	return isJsonObject(answer) ? answer : result
})
const invalidArguments = (error: Schema.SchemaError) =>
	toolError("invalid_request_error", requestSchemaMessage(error))
const decodeSearchInput = Schema.decodeUnknownEffect(inputs.search)
const decodeExecuteReadInput = Schema.decodeUnknownEffect(inputs.execute_read)
const decodeExecuteWriteInput = Schema.decodeUnknownEffect(inputs.execute_write)
const decodeMessageInput = Schema.decodeUnknownEffect(inputs.message)
const decodeDelegateTaskInput = Schema.decodeUnknownEffect(inputs.delegate_task)
const decodeTaskStatusInput = Schema.decodeUnknownEffect(inputs.task_status)
const isFileList = Schema.is(
	Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
)

const checkIdempotencyKey = (key: string | undefined) => {
	const invalid = key === undefined ? undefined : idempotencyHeaderError(key)
	return invalid === undefined
		? Effect.void
		: Effect.fail(toolError("invalid_request_error", `idempotency_key ${invalid}`))
}

const decodeMessageBody = Schema.decodeUnknownOption(MessageAgentBody)
const decodeSessionRunBody = Schema.decodeUnknownOption(CreateSessionRunBody)
const decodeStatelessRunBody = Schema.decodeUnknownOption(CreateStatelessRunBody)

/** How long the API holds a request while a run goes on: only three operations do, and only for a body they accept. */
const heldWait = (operation: GeneratedToolDescriptor, body: Schema.Json | undefined): number => {
	const strict = { onExcessProperty: "error" } as const
	switch (operation.name) {
		case "agents_message":
			return Option.match(decodeMessageBody(body, strict), {
				onNone: () => 0,
				onSome: (message) => (message.wait === false ? 0 : (message.timeout_ms ?? 60_000)),
			})
		case "sessions_createRun":
			return Option.match(decodeSessionRunBody(body, strict), {
				onNone: () => 0,
				onSome: (run) => (run.wait === true ? (run.timeout_ms ?? 30_000) : 0),
			})
		case "runs_create":
			return Option.match(decodeStatelessRunBody(body, strict), {
				onNone: () => 0,
				onSome: (run) => run.timeout_ms ?? 30_000,
			})
		default:
			return 0
	}
}

const responseBudget = (operation: GeneratedToolDescriptor, body: Schema.Json | undefined) =>
	TOOL_RESPONSE_TIMEOUT + heldWait(operation, body)

/** Refuses query parameters the endpoint does not declare, which the API would ignore. */
const checkQueryNames = (
	{ method, path, query: declared }: GeneratedToolDescriptor,
	sent: ReadonlyArray<string>,
) => {
	const fields = `, ${declared?.slice("{ ".length) ?? ""}`
	const unknown = sent.filter((key) => {
		// The API reads `name[]` as `name`.
		const name = key.endsWith("[]") ? key.slice(0, -2) : key
		return !fields.includes(`, ${name}: `) && !fields.includes(`, ${name}?: `)
	})
	return unknown.length === 0
		? Effect.void
		: Effect.fail(
				toolError(
					"invalid_request_error",
					`${method} ${path} takes no query parameter ${unknown.join(", ")}. It takes ${declared ?? "none"}. Nothing was sent.`,
				),
			)
}

const executeOneCall = (
	client: HttpClient.HttpClient,
	call: {
		readonly method: HttpMethod.HttpMethod
		readonly operation: GeneratedToolDescriptor
		readonly path: string
		readonly query?:
			| Readonly<
					Record<string, string | number | boolean | ReadonlyArray<string | number | boolean>>
			  >
			| undefined
		readonly body?: Schema.Json | undefined
		readonly idempotencyKey?: string | undefined
	},
	readOnly: boolean,
	index?: number,
): Effect.Effect<Schema.JsonObject, Readonly<Record<string, Schema.Json>>> =>
	Effect.gen(function* () {
		const scopedClient = HttpClient.withScope(client)
		const request = HttpClientRequest.make(call.method)(call.path).pipe(
			HttpClientRequest.setUrlParams(
				Object.entries(call.query ?? {}).flatMap(([name, value]) =>
					(Array.isArray(value) ? value : [value]).map((item) => [name, String(item)] as const),
				),
			),
			HttpClientRequest.setHeaders(yield* callerCredentials),
			call.idempotencyKey === undefined
				? (self) => self
				: HttpClientRequest.setHeader("idempotency-key", call.idempotencyKey),
			call.body === undefined ? (self) => self : HttpClientRequest.bodyJsonUnsafe(call.body),
		)
		let successful = false
		const unknownOutcome = () =>
			noUsableReply(
				call.operation.readOnly ||
					(call.operation.idempotent && call.operation.idempotencyKey === undefined),
				call.operation.idempotencyKey !== undefined && call.idempotencyKey !== undefined,
				successful,
				index,
			)
		return yield* Effect.gen(function* () {
			const response = yield* Effect.mapError(scopedClient.execute(request), unknownOutcome)
			successful = response.status >= 200 && response.status < 300
			const text = yield* readToolBody(response).pipe(
				Effect.catch((error) => Effect.succeed(error)),
			)
			if (text === unreadableToolResult) {
				return yield* Effect.fail(unknownOutcome())
			}
			if (text === oversizedToolResult) {
				const fileQuery = call.query?.["file"]
				const hint =
					call.path.startsWith("/v1/artifacts/") &&
					call.path.endsWith("/file") &&
					typeof fileQuery === "string"
						? `Download the original bytes from the Checkfu API with authenticated GET ${call.path.replace(/\/file$/u, "/content")}?file=${encodeURIComponent(fileQuery)}.`
						: readOnly
							? "Use a narrower request or smaller limit."
							: "The API accepted the request. Read the resource to confirm the result before retrying."
				return yield* Effect.fail(
					successful
						? toolError(
								readOnly ? "invalid_request_error" : "response_too_large",
								`The result exceeds the ${MAX_TOOL_RESULT_CHARACTERS}-character limit for tool results. ${hint}`,
							)
						: unknownOutcome(),
				)
			}
			const parsed =
				response.status === 204 || response.status === 205
					? {}
					: Option.getOrUndefined(decodeJsonObject(text))
			if (successful && parsed !== undefined) {
				return {
					method: call.method,
					path: call.path,
					status: response.status,
					body: parsed,
				}
			}
			return yield* Effect.fail(isApiError(parsed) ? parsed : unknownOutcome())
		}).pipe(
			Effect.scoped,
			Effect.timeoutOrElse({
				duration: responseBudget(call.operation, call.body),
				orElse: () => Effect.fail(unknownOutcome()),
			}),
			Effect.interruptible,
		)
	})

const readFileText = (
	client: HttpClient.HttpClient,
	fileId: string,
): Effect.Effect<string, Schema.Json> => {
	const path = `/v1/files/${encodeURIComponent(fileId)}/content`
	const unread = noUsableReply(true, false, false)
	return Effect.gen(function* () {
		const response = yield* HttpClient.withScope(client).execute(
			HttpClientRequest.get(path).pipe(HttpClientRequest.setHeaders(yield* callerCredentials)),
		)
		const text = yield* readToolBody(response)
		return response.status === 200 && text !== undefined ? text : yield* Effect.fail(unread)
	}).pipe(
		Effect.mapError((error) =>
			error === oversizedToolResult
				? toolError(
						"invalid_request_error",
						`The change exceeds the ${MAX_TOOL_RESULT_CHARACTERS}-character limit for tool results. Download it from the Checkfu API with authenticated GET ${path}.`,
					)
				: unread,
		),
		Effect.scoped,
		Effect.timeoutOrElse({
			duration: TOOL_RESPONSE_TIMEOUT,
			orElse: () => Effect.fail(unread),
		}),
		Effect.interruptible,
	)
}

/**
 * Runs calls in order and stops at the first that fails. The failure still carries the results of
 * the calls before it and names the calls that did not run, so a write the API accepted is seen.
 */
const executeInOrder = (
	client: HttpClient.HttpClient,
	calls: ReadonlyArray<Parameters<typeof executeOneCall>[1]>,
	readOnly: boolean,
): Effect.Effect<Schema.JsonObject, Schema.Json> =>
	Effect.gen(function* () {
		const results: Array<Schema.JsonObject> = []
		let characters = 0
		for (const [index, call] of calls.entries()) {
			const outcome = yield* Effect.result(
				executeOneCall(client, call, readOnly, calls.length > 1 ? index : undefined),
			)
			if (Result.isSuccess(outcome)) {
				characters += JSON.stringify(outcome.success).length
				if (results.length === 0 || characters <= MAX_TOOL_RESULT_CHARACTERS) {
					results.push(outcome.success)
					continue
				}
			}
			const failure = Result.isFailure(outcome)
				? outcome.failure
				: toolError(
						readOnly ? "invalid_request_error" : "response_too_large",
						`The results of calls[0] to calls[${index}] together exceed the ${MAX_TOOL_RESULT_CHARACTERS}-character limit for tool results. ${
							readOnly
								? `Run calls[${index}] and the calls after it in another batch.`
								: `The API accepted calls[${index}]: read the resource to see its result, and do not send that call again. Run the calls after it in another batch.`
						}`,
					)
			if (calls.length === 1) {
				return yield* Effect.fail(failure)
			}
			const answer: Schema.JsonObject = {
				...failure,
				results,
				failed_call: { index, method: call.method, path: call.path },
				not_run: calls.slice(index + 1).map(({ method, path }) => ({ method, path })),
			}
			return yield* Effect.fail(answer)
		}
		return { results }
	})

const HEALTH_PATH = "/health"

const HealthLive = HttpRouter.add(
	"GET",
	HEALTH_PATH,
	HttpServerResponse.json({ status: "ok", version: GENERATED_API_VERSION }),
)

const wordsOf = (text: string): ReadonlyArray<string> =>
	text
		.replaceAll(/([a-z0-9])([A-Z])/gu, "$1 $2")
		.toLowerCase()
		.split(/[^a-z0-9]+/u)
		.filter((word) => word.length > 0)

/** Whether a query term names a word, either one in the singular or the plural. */
const namesWord = (term: string, word: string) =>
	word === term || word === `${term}s` || term === `${word}s`

/** Words a plain request carries that name no endpoint. */
const QUERY_FILLER = new Set([
	"a",
	"an",
	"and",
	"at",
	"by",
	"can",
	"do",
	"for",
	"from",
	"how",
	"i",
	"in",
	"into",
	"is",
	"it",
	"me",
	"my",
	"not",
	"of",
	"on",
	"or",
	"the",
	"this",
	"to",
	"was",
	"what",
	"which",
	"why",
	"with",
])

/** Words people use, in the singular, and the catalog's words for the same thing. */
const QUERY_SYNONYMS: ReadonlyMap<string, ReadonlyArray<string>> = new Map([
	["activity", ["audit"]],
	["add", ["create"]],
	["change", ["update"]],
	["changed", ["audit"]],
	["cost", ["usage"]],
	["cron", ["automation"]],
	["delete", ["archive", "remove"]],
	["edit", ["update"]],
	["error", ["issue"]],
	["give", ["add"]],
	["limit", ["budget"]],
	["log", ["event", "audit"]],
	["make", ["create"]],
	["person", ["people", "member"]],
	["remove", ["delete", "archive"]],
	["reply", ["message"]],
	["revoke", ["archive", "delete"]],
	["retry", ["rerun"]],
	["schedule", ["automation", "create"]],
	["secret", ["credential", "vault"]],
	["see", ["list", "retrieve"]],
	["show", ["list", "retrieve"]],
	["spend", ["budget", "usage"]],
	["spending", ["budget", "usage"]],
	["split", ["experiment"]],
	["start", ["create"]],
	["transcript", ["event"]],
	["undo", ["rollback", "restore"]],
	["user", ["people", "member"]],
	["who", ["audit"]],
])

const synonymsOf = (term: string): ReadonlyArray<string> =>
	QUERY_SYNONYMS.get(term) ?? QUERY_SYNONYMS.get(term.replace(/s$/u, "")) ?? []

/** The words of a query that can match an endpoint, without the punctuation a sentence puts around them. */
const queryTerms = (query: string): ReadonlyArray<string> =>
	query
		.toLowerCase()
		.replaceAll(/\ba\/?b[ -]test(?:s|ing)?\b/gu, "experiment")
		.split(/\s+/u)
		.map((term) => term.replaceAll(/^[^\w/{]+|[^\w/}]+$/gu, ""))
		.filter((term) => term.length > 0 && !QUERY_FILLER.has(term))

/**
 * How many of the query's terms an endpoint matches, and how well: a term in its name counts most, then in its
 * title or path, then only in its description. A synonym counts one less than the word itself. A name whose
 * operation words the terms all name, along with its group, comes first.
 */
const searchScore = (tool: ExcludedOperation, terms: ReadonlyArray<string>) => {
	const [group = "", operation = ""] = tool.name.split("_", 2)
	const operationWords = wordsOf(operation)
	const groupWords = wordsOf(group)
	const nameWords = [...groupWords, ...operationWords]
	const titleWords = wordsOf(`${tool.title} ${tool.path}`)
	const descriptionWords = wordsOf(tool.description)
	const text = `${tool.name} ${tool.path} ${tool.description}`.toLowerCase()
	const isHalfOfName = (term: string) =>
		term === group.toLowerCase() || term === operation.toLowerCase()
	const weight = (term: string) =>
		isHalfOfName(term) || nameWords.some((word) => namesWord(term, word))
			? 3
			: titleWords.some((word) => namesWord(term, word))
				? 2
				: descriptionWords.some((word) => namesWord(term, word)) ||
					  // An endpoint's name or path is one term, which no single word matches.
					  (/[^a-z0-9]/u.test(term) && text.includes(term))
					? 1
					: 0
	const weights = terms.map((term) =>
		Math.max(weight(term), ...synonymsOf(term).map((synonym) => weight(synonym) - 1)),
	)
	const spoken = terms.flatMap((term) => [term, ...synonymsOf(term)])
	const isSpoken = (word: string) => spoken.some((term) => namesWord(term, word))
	const named = groupWords.some(isSpoken) && operationWords.every(isSpoken)
	return {
		matched: weights.filter((each) => each > 0).length + (named ? 1 : 0),
		weight: weights.reduce<number>((total, each) => total + each, 0),
	}
}

type SearchScore = ReturnType<typeof searchScore>

const byScore = (a: SearchScore, b: SearchScore) => b.matched - a.matched || b.weight - a.weight

/** The operations left out of MCP that fit the terms better than `best`, the best endpoint's score. */
const excludedFits = (
	operations: ReadonlyArray<ExcludedOperation>,
	terms: ReadonlyArray<string>,
	best: SearchScore | undefined,
): ReadonlyArray<ExcludedOperation> => {
	const scored = operations
		.map((operation) => ({ operation, score: searchScore(operation, terms) }))
		.toSorted((a, b) => byScore(a.score, b.score))
	const top = scored[0]?.score ?? { matched: 0, weight: 0 }
	return byScore(top, best ?? { matched: 0, weight: 0 }) < 0
		? scored.flatMap(({ operation, score }) => (byScore(score, top) === 0 ? [operation] : []))
		: []
}

const isRemoval = ({ method, name }: GeneratedToolDescriptor) => {
	const [verb] = wordsOf(name.slice(name.indexOf("_") + 1))
	return method === "DELETE" || verb === "archive" || verb === "revoke"
}

/** What a request takes away from something else, such as "member" in "remove a member from the workspace". */
const takenAway = (query: string) => /(\w+)\s+from\s/iu.exec(query)?.[1]?.toLowerCase()

const requireWrite = Effect.gen(function* () {
	const keys = Object.values(yield* callerCredentials)
	if (keys.some((key) => /^(?:Bearer\s+)?cfom_r_/iu.test(key))) {
		return yield* Effect.fail(
			toolError("permission_error", "This tool requires the mcp:write scope."),
		)
	}
})
const makeCodeMode = (
	catalog: ReadonlyArray<GeneratedToolDescriptor>,
	includesOperation?: (operation: Pick<GeneratedToolDescriptor, "method" | "path">) => boolean,
) => {
	const toolkit = Toolkit.make(...CODE_MODE_TOOLS.map(toCodeModeTool))
	const searchableCatalog =
		includesOperation === undefined ? catalog : catalog.filter(includesOperation)

	const offers = (operation: string) => searchableCatalog.some(({ name }) => name === operation)
	const modelHint = offers("models_listModels")
		? " For IDs containing a slash, use GET /v1/models with query.search set to the full provider/model ID. Set query.include_unusable to true to include unavailable models. Check the returned provider and ID because search matches substrings."
		: ""
	const modelPathHint = (path: string) => (path.startsWith("/v1/models/") ? modelHint : "")
	const parseCanonicalApiPath = (raw: string) =>
		Effect.try({
			try: () => normalizeApiPath(raw),
			catch: (error) =>
				toolError(
					"invalid_request_error",
					(error instanceof Error ? error.message : String(error)) + modelPathHint(raw),
				),
		})

	const resolveOperation = (method: HttpMethod.HttpMethod, path: string) => {
		const matched = findMatchingOperation(catalog, method, path)
		if (matched === undefined) {
			const excluded = findMatchingOperation(EXCLUDED_OPERATIONS, method, path)
			if (method === "GET" && excluded === undefined && modelPathHint(path) !== "") {
				return Effect.fail(
					toolError("not_found_error", `MCP has no endpoint GET ${path}.${modelHint}`),
				)
			}
			const offered = [...HttpMethod.all].flatMap((other) => {
				const operation = findMatchingOperation(searchableCatalog, other, path)
				return operation === undefined ? [] : [`${other} (${operation.title})`]
			})
			return Effect.fail(
				excluded === undefined
					? toolError(
							"not_found_error",
							method === "DELETE" &&
								findMatchingOperation(catalog, "POST", `${path}/archive`) !== undefined
								? `MCP has no endpoint DELETE ${path}. It can only be archived: POST ${path}/archive.`
								: offered.length > 0
									? `MCP has no endpoint ${method} ${path}. This path takes ${offered.join(", ")}.`
									: `MCP has no endpoint ${method} ${path}. Find the right path with search. Raw file uploads and downloads are only in the CLI and HTTP API.`,
						)
					: toolError(
							"permission_error",
							`${method} ${path} (${excluded.title}) is not available over MCP. Use the CLI or HTTP API for it.${path.endsWith("/events/stream") ? " Page GET /v1/sessions/{session_id}/events instead." : ""}`,
						),
			)
		}
		return includesOperation === undefined || includesOperation(matched)
			? Effect.succeed(matched)
			: Effect.fail(
					toolError(
						"permission_error",
						`Operation ${method} ${path} is not enabled on this MCP endpoint.`,
					),
				)
	}

	const handlers = (client: HttpClient.HttpClient) => {
		return {
			search: (input: unknown): Effect.Effect<Schema.JsonObject, Schema.Json> =>
				Effect.gen(function* () {
					const args = yield* decodeSearchInput(input, { onExcessProperty: "error" }).pipe(
						Effect.mapError(invalidArguments),
					)
					const query = args.query ?? ""
					const methodFilter = args.method?.toUpperCase()
					const inPrefix = pathFilter(searchableCatalog, args.path_prefix)
					const offset = args.offset ?? 0
					const limit = Math.max(1, Math.min(25, Math.floor(args.limit ?? 10)))
					// An endpoint that matches some of the words is kept, ranked by how many; one that deletes ranks after its equals.
					const matching = (terms: ReadonlyArray<string>) =>
						searchableCatalog
							.flatMap((tool, index) =>
								(methodFilter !== undefined && tool.method.toUpperCase() !== methodFilter) ||
								!inPrefix(tool)
									? []
									: [
											{
												tool,
												index,
												exact: terms.length === 1 && terms[0] === tool.name.toLowerCase(),
												score:
													terms.length === 0 ? { matched: 1, weight: 0 } : searchScore(tool, terms),
											},
										],
							)
							.filter(({ score }) => score.matched > 0)
					const found = matching(queryTerms(query))
					const unknownName = found.length === 0 && /^[a-z]\w*(?:_|[A-Z])\w+$/u.test(query.trim())
					const matches = unknownName ? matching(queryTerms(wordsOf(query).join(" "))) : found
					const terms = queryTerms(unknownName ? wordsOf(query).join(" ") : query)
					const excluded =
						terms.length === 0 || matches.some(({ exact }) => exact)
							? []
							: excludedFits(
									EXCLUDED_OPERATIONS.filter(
										pathFilter(EXCLUDED_OPERATIONS, args.path_prefix),
									).filter(({ method }) => methodFilter === undefined || method === methodFilter),
									terms,
									matches.map(({ score }) => score).toSorted(byScore)[0],
								)
					const taken = takenAway(query)
					// Deleting or archiving something other than what the request names is the worst answer to it.
					const removesOther = (tool: GeneratedToolDescriptor) =>
						taken !== undefined &&
						isRemoval(tool) &&
						!wordsOf(`${tool.name} ${tool.title}`).some((word) => namesWord(taken, word))
					const offered =
						excluded.length > 0 ? matches.filter(({ tool }) => !isRemoval(tool)) : matches
					const ranked = offered.toSorted(
						(a, b) =>
							Number(b.exact) - Number(a.exact) ||
							Number(removesOther(a.tool)) - Number(removesOther(b.tool)) ||
							byScore(a.score, b.score) ||
							Number(a.tool.method === "DELETE") - Number(b.tool.method === "DELETE") ||
							a.index - b.index,
					)
					const endpoints: Array<Schema.JsonObject> = ranked
						.slice(offset, offset + limit)
						.map(({ tool, exact }) => ({
							name: tool.name,
							method: tool.method,
							path: tool.path,
							title: tool.title,
							description:
								tool.name === "models_getModel" ? tool.description + modelHint : tool.description,
							readOnly: tool.readOnly,
							...(tool.query === undefined ? {} : { query: tool.query }),
							...(exact && tool.queryFields !== undefined ? { queryFields: tool.queryFields } : {}),
							...(tool.body === undefined
								? {}
								: { body: exact ? tool.body : outlineBody(tool.body) }),
							...(exact && tool.bodyFields !== undefined ? { bodyFields: tool.bodyFields } : {}),
							...(tool.idempotencyKey === undefined ? {} : { idempotencyKey: tool.idempotencyKey }),
						}))
					const next = offset + endpoints.length
					return {
						...(excluded.length > 0
							? {
									note: `Not available over MCP, though the closest to this search: ${excluded.map(({ method, path, title }) => `${title} (${method} ${path})`).join("; ")}. Use the CLI or HTTP API for it.${offered.length > 0 ? " Call an endpoint listed here only if it does what was asked." : ""}`,
								}
							: unknownName
								? {
										note: `This search has no endpoint named ${query.trim()}.${matches.length > 0 ? " The nearest are listed." : ""} Some endpoints exist only in the dashboard, CLI or HTTP API.`,
									}
								: {}),
						total: offered.length,
						endpoints,
						...(next < offered.length ? { next_offset: next } : {}),
					}
				}),

			execute_read: (input: unknown): Effect.Effect<Schema.JsonObject, Schema.Json> =>
				Effect.gen(function* () {
					const args = yield* decodeExecuteReadInput(input, {
						onExcessProperty: "error",
					}).pipe(Effect.mapError(invalidArguments))
					const validated: Array<{
						readonly method: HttpMethod.HttpMethod
						readonly operation: GeneratedToolDescriptor
						readonly path: string
						readonly query?: (typeof args.calls)[number]["query"]
					}> = []
					for (const call of args.calls) {
						const method = "GET"
						const normalizedPath = yield* parseCanonicalApiPath(call.path)
						const operation = yield* resolveOperation(method, normalizedPath)
						yield* checkQueryNames(operation, Object.keys(call.query ?? {}))
						validated.push({
							operation,
							method,
							path: normalizedPath,
							...(call.query === undefined ? {} : { query: call.query }),
						})
					}
					return yield* executeInOrder(client, validated, true)
				}),

			message: (input: unknown): Effect.Effect<Schema.JsonObject, Schema.Json> =>
				Effect.gen(function* () {
					yield* requireWrite
					const { agent_id, idempotency_key, ...body } = yield* decodeMessageInput(input, {
						onExcessProperty: "error",
					}).pipe(Effect.mapError(invalidArguments))
					yield* checkIdempotencyKey(idempotency_key)
					const path = `/v1/agents/${agent_id}/message`
					const operation = yield* resolveOperation("POST", path)
					const answer: Readonly<Record<string, Schema.Json>> = yield* bodyOf(
						executeOneCall(
							client,
							{ operation, method: "POST", path, body, idempotencyKey: idempotency_key },
							false,
						),
					)
					const session = `/v1/sessions/${String(answer["session_id"])}`
					const run = `${session}/runs/${String(answer["run_id"])}`
					const hold =
						"If a queued run has a non-null held_by, stop polling. After a spend stop, check the spend limit and raise it if needed. Another message in this Session releases the queue."
					if (answer["status"] === "queued" || answer["status"] === "running") {
						const read = offers("sessions_getRun")
							? `The agent has not finished. Read GET ${run} until it finishes, needs an answer or reports a hold. ${hold}`
							: "The agent has not finished. Check the run in a client with permission to read Session runs."
						return {
							...answer,
							next:
								idempotency_key === undefined
									? `${read} Sending the message again starts another paid run.`
									: `${read} If the run is still in progress without a hold, you can repeat this call with the same idempotency_key. Without that key, sending the message again starts another paid run.`,
						}
					}
					if (answer["status"] !== "requires_action") {
						return answer
					}
					const events = `${session}/events`
					return {
						...answer,
						next:
							offers("sessions_listEvents") &&
							offers("sessions_sendSessionEvents") &&
							offers("sessions_getRun")
								? `The agent waits for a tool response. Another message ends the wait without running the call. Find the calls in stop_reason.event_ids with GET ${events} using query { order: "desc" }. If needed, use the newest session.status_idle for the IDs and follow next_page as query.page with the same order until you find each call. POST ${events} with user.tool_confirmation for an approval, user.answer for ask_user (question_id is the call event ID, selection is the chosen values), or user.custom_tool_result for other custom tools. Then read what the agent says with GET ${run} until it finishes, needs an answer or reports a hold. ${hold}`
								: "The agent waits for a tool response. Continue in a client with permission to read and answer Session events. Another message ends the wait without running the call.",
					}
				}),

			delegate_task: (input: unknown): Effect.Effect<Schema.JsonObject, Schema.Json> =>
				Effect.gen(function* () {
					yield* requireWrite
					const { idempotency_key, ...task } = yield* decodeDelegateTaskInput(input, {
						onExcessProperty: "error",
					}).pipe(Effect.mapError(invalidArguments))
					yield* checkIdempotencyKey(idempotency_key)
					const path = "/v1/coding_tasks"
					const operation = yield* resolveOperation("POST", path)
					return yield* bodyOf(
						executeOneCall(
							client,
							{
								operation,
								method: "POST",
								path,
								body: { ...task, mode: "patch" },
								idempotencyKey: idempotency_key,
							},
							false,
						),
					)
				}),

			task_status: (input: unknown): Effect.Effect<Schema.JsonObject, Schema.Json> =>
				Effect.gen(function* () {
					const { task_id, changes } = yield* decodeTaskStatusInput(input, {
						onExcessProperty: "error",
					}).pipe(Effect.mapError(invalidArguments))
					const read = (path: string, query?: { readonly kind: string }) =>
						Effect.flatMap(resolveOperation("GET", path), (operation) =>
							bodyOf(executeOneCall(client, { operation, method: "GET", path, query }, true)),
						)
					const path = `/v1/coding_tasks/${task_id}`
					const task: Readonly<Record<string, Schema.Json>> = yield* read(path)
					if (changes === undefined || task["artifacts"] !== "available") {
						return task
					}
					const files = yield* read(`${path}/artifacts`, { kind: changes })
					const file = isFileList(files) ? files.data[0] : undefined
					if (file === undefined && changes === "patch") {
						return yield* Effect.fail(
							toolError(
								"invalid_request_error",
								'This task has no patch, as when its history has a merge. Ask for changes: "diff".',
							),
						)
					}
					return {
						...task,
						changes: file === undefined ? null : yield* readFileText(client, file.id),
					}
				}),

			execute_write: (input: unknown): Effect.Effect<Schema.JsonObject, Schema.Json> =>
				Effect.gen(function* () {
					yield* requireWrite
					const args = yield* decodeExecuteWriteInput(input, {
						onExcessProperty: "error",
					}).pipe(Effect.mapError(invalidArguments))
					const declared = new Set<string>()
					for (const entry of args.endpoints) {
						const method = entry.method
						const normalizedEntryPath = yield* parseCanonicalApiPath(entry.path)
						declared.add(`${method} ${normalizedEntryPath}`)
					}
					const validated: Array<{
						readonly method: HttpMethod.HttpMethod
						readonly operation: GeneratedToolDescriptor
						readonly path: string
						readonly query?: (typeof args.calls)[number]["query"]
						readonly body?: Schema.Json
						readonly idempotencyKey?: string
					}> = []
					for (const call of args.calls) {
						const method = call.method
						const normalizedPath = yield* parseCanonicalApiPath(call.path)
						const manifestKey = `${method} ${normalizedPath}`
						if (!declared.has(manifestKey)) {
							return yield* Effect.fail(
								toolError(
									"invalid_request_error",
									`Undeclared write call blocked by runtime manifest: "${manifestKey}" was not declared in endpoints.`,
								),
							)
						}
						const operation = yield* resolveOperation(method, normalizedPath)
						yield* checkQueryNames(operation, Object.keys(call.query ?? {}))
						const sent = isJsonObject(call.body) ? Object.keys(call.body) : undefined
						if (
							operation.body === undefined &&
							call.body !== undefined &&
							call.body !== null &&
							sent?.length !== 0
						) {
							return yield* Effect.fail(
								toolError(
									"invalid_request_error",
									`${method} ${operation.path} takes no body, so ${sent === undefined ? "the one given" : sent.join(", ")} would have no effect. Nothing was sent.`,
								),
							)
						}
						if (call.idempotency_key !== undefined) {
							if (operation.idempotencyKey === undefined) {
								return yield* Effect.fail(
									toolError(
										"invalid_request_error",
										`${manifestKey} does not accept idempotency_key.`,
									),
								)
							}
							yield* checkIdempotencyKey(call.idempotency_key)
						} else if (operation.idempotencyKey === "required") {
							return yield* Effect.fail(
								toolError("invalid_request_error", `${manifestKey} requires idempotency_key.`),
							)
						}
						validated.push({
							operation,
							method,
							path: normalizedPath,
							...(call.query === undefined ? {} : { query: call.query }),
							...(call.body === undefined || operation.body === undefined
								? {}
								: { body: call.body }),
							...(call.idempotency_key === undefined
								? {}
								: { idempotencyKey: call.idempotency_key }),
						})
					}
					return yield* executeInOrder(client, validated, false)
				}),
		}
	}
	return {
		handlers,
		layer: Layer.mergeAll(
			McpServer.layerHttpRequestScoped({
				name: "checkfu",
				version: GENERATED_API_VERSION,
				instructions: INSTRUCTIONS,
				path: MCP_PATH,
				protocols: [McpProtocol.v2026_07_28],
				registrations: McpServer.toolkit(toolkit).pipe(
					Layer.provide(toolkit.toLayer(Effect.map(CheckfuApiClient, handlers))),
				),
			}),
			HealthLive,
		),
	}
}

const API_ORIGIN = "https://api.checkfu.internal"

export const CREDENTIAL_CHECK_PATH = "/v1/auth/verify"

const isVerified = Schema.is(Schema.Struct({ type: Schema.Literal("authentication_verified") }))

const errorResponse = (
	status: number,
	type: string,
	message: string,
	headers?: Record<string, string>,
) =>
	Effect.orDie(
		HttpServerResponse.json(
			{ type: "error", error: { type, message } },
			{ status, headers: { "cache-control": "no-store", ...headers } },
		),
	)

const unauthorizedResponse = (message: string) =>
	errorResponse(401, "authentication_error", message, { "www-authenticate": "Bearer" })

const MCP_ENVELOPE_BYTES = 64 * 1024

export const MAX_MCP_BODY_BYTES = Math.max(
	2 * 1024 * 1024,
	MAX_ARTIFACT_BODY_BYTES + MCP_ENVELOPE_BYTES,
)

const CREDENTIAL_CHECK_BYTES = 4096
const CREDENTIAL_CHECK_CHUNKS = CREDENTIAL_CHECK_BYTES
const CREDENTIAL_CHECK_TIMEOUT = "5 seconds"

const abandon = (reader: ReadableStream<Uint8Array> | ReadableStreamDefaultReader<Uint8Array>) => {
	void reader.cancel().catch(() => undefined)
}

const CREDENTIAL_CLIENT_ERROR_STATUSES = new Set([400, 403, 404, 409, 429])

type CredentialVerdict =
	| { readonly kind: "accepted" }
	| { readonly kind: "rejected" }
	| {
			readonly kind: "client_error"
			readonly status: number
			readonly type: string
			readonly message: string
			readonly retryAfter: string | null
	  }
	| { readonly kind: "unverified" }

const readCredentialVerdict = async (
	response: Response,
	signal: AbortSignal,
): Promise<CredentialVerdict> => {
	const body = response.body
	if (body === null) {
		return { kind: "unverified" }
	}
	const announced = response.headers.get("content-length")
	if (
		announced !== null &&
		/^\d+$/u.test(announced) &&
		Number(announced) > CREDENTIAL_CHECK_BYTES
	) {
		abandon(body)
		return { kind: "unverified" }
	}
	const reader = body.getReader()
	const stop = () => abandon(reader)
	const bytes = new Uint8Array(CREDENTIAL_CHECK_BYTES)
	let size = 0
	let chunks = 0
	signal.addEventListener("abort", stop, { once: true })
	try {
		for (;;) {
			signal.throwIfAborted()
			const next = await reader.read()
			signal.throwIfAborted()
			if (next.done) {
				const parsed: unknown = JSON.parse(
					new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)),
				)
				if (response.status === 200) {
					return isVerified(parsed) ? { kind: "accepted" } : { kind: "unverified" }
				}
				if (isApiError(parsed)) {
					return {
						kind: "client_error",
						status: response.status,
						type: parsed.error.type,
						message: parsed.error.message,
						retryAfter: response.headers.get("retry-after"),
					}
				}
				return { kind: "unverified" }
			}
			chunks += 1
			if (chunks > CREDENTIAL_CHECK_CHUNKS || size + next.value.byteLength > bytes.length) {
				stop()
				return { kind: "unverified" }
			}
			bytes.set(next.value, size)
			size += next.value.byteLength
		}
	} finally {
		signal.removeEventListener("abort", stop)
		reader.releaseLock()
	}
}

const admission = <E, R>(
	handlers: ReturnType<typeof makeCodeMode>["handlers"],
	app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<
	HttpServerResponse.HttpServerResponse,
	E,
	R | HttpServerRequest.HttpServerRequest | ApiBinding
> =>
	Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest
		if (
			request.method === "GET" &&
			(request.url === HEALTH_PATH || request.url.startsWith(`${HEALTH_PATH}?`))
		) {
			return yield* app
		}
		const api = yield* ApiBinding
		if (!hasCredential(request.headers)) {
			return yield* unauthorizedResponse(
				"No API key was sent. Send it as Authorization: Bearer <key> or in the x-api-key header.",
			)
		}
		if (
			Object.values(credentialHeaders(request.headers)).some((value) =>
				/^(?:Bearer\s+)?cfoa_[rw]_/iu.test(value),
			)
		) {
			return yield* unauthorizedResponse("Invalid or missing API key.")
		}
		const verdict = yield* Effect.tryPromise({
			try: async (signal): Promise<CredentialVerdict> => {
				const response = await api.fetch(`${API_ORIGIN}${CREDENTIAL_CHECK_PATH}`, {
					headers: credentialHeaders(request.headers),
					signal,
				})
				if (signal.aborted) {
					if (response.body !== null) {
						abandon(response.body)
					}
					signal.throwIfAborted()
				}
				if (response.status === 401) {
					const verdict = await readCredentialVerdict(response, signal).catch(() => undefined)
					return verdict?.kind === "client_error" ? verdict : { kind: "rejected" }
				}
				if (response.status === 200 || CREDENTIAL_CLIENT_ERROR_STATUSES.has(response.status)) {
					return await readCredentialVerdict(response, signal)
				}
				if (response.body !== null) {
					abandon(response.body)
				}
				return { kind: "unverified" }
			},
			catch: (): CredentialVerdict => ({ kind: "unverified" }),
		}).pipe(
			Effect.timeoutOrElse({
				duration: CREDENTIAL_CHECK_TIMEOUT,
				orElse: () => Effect.succeed<CredentialVerdict>({ kind: "unverified" }),
			}),
			Effect.orElseSucceed((): CredentialVerdict => ({ kind: "unverified" })),
			Effect.interruptible,
		)
		if (verdict.kind === "rejected") {
			return yield* unauthorizedResponse("Invalid or missing API key.")
		}
		if (verdict.kind === "client_error" && verdict.status === 401) {
			return yield* unauthorizedResponse(verdict.message)
		}
		if (verdict.kind === "client_error") {
			return yield* errorResponse(
				verdict.status,
				verdict.type,
				verdict.message,
				verdict.retryAfter === null ? undefined : { "retry-after": verdict.retryAfter },
			)
		}
		if (verdict.kind === "unverified") {
			return yield* errorResponse(
				503,
				"service_unavailable",
				"The Checkfu API could not verify this credential.",
			)
		}
		const bodyLimit = Effect.provideService(
			HttpIncomingMessage.MaxBodySize,
			ByteSize.bytes(MAX_MCP_BODY_BYTES),
		)
		const oversized = yield* request.text.pipe(
			Effect.as(false),
			Effect.catch((error) =>
				Effect.succeed(
					error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge",
				),
			),
			bodyLimit,
		)
		if (oversized) {
			return yield* errorResponse(
				413,
				"payload_too_large",
				`Request body exceeds ${MAX_MCP_BODY_BYTES} bytes.`,
			)
		}
		const version = request.headers["mcp-protocol-version"]
		const legacy =
			request.method === "POST" &&
			request.url.split("?")[0] === MCP_PATH &&
			(version?.startsWith("2025-") === true ||
				(version === undefined && request.headers["mcp-method"] === undefined))
		const transport = legacy
			? legacyRequest(
					request,
					Effect.map(HttpClient.HttpClient, (client) =>
						handlers(HttpClient.mapRequest(client, HttpClientRequest.prependUrl(API_ORIGIN))),
					),
					INSTRUCTIONS,
				).pipe(Effect.provide(FetchHttpClient.layer))
			: app
		return yield* transport.pipe(
			Effect.provideService(FetchHttpClient.Fetch, (input, init) => api.fetch(input, init)),
			bodyLimit,
			HttpEffect.withPreResponseHandler((_, response) =>
				Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
			),
		)
	})

export const makeMcpWebHandler = (options?: {
	readonly includesOperation?: (
		operation: Pick<GeneratedToolDescriptor, "method" | "path">,
	) => boolean
}) => {
	const { layer, handlers } = makeCodeMode(GENERATED_TOOLS, options?.includesOperation)
	return HttpRouter.toWebHandler(
		layer.pipe(
			Layer.provide(
				Layer.effect(
					CheckfuApiClient,
					Effect.map(
						HttpClient.HttpClient,
						HttpClient.mapRequest(HttpClientRequest.prependUrl(API_ORIGIN)),
					),
				),
			),
			Layer.provide(FetchHttpClient.layer),
			Layer.provide(
				Layer.succeed(FetchHttpClient.Fetch, () =>
					Promise.reject(new Error("No API binding was supplied for this request.")),
				),
			),
		),
		{ middleware: (app) => admission(handlers, app), disableLogger: true },
	)
}
