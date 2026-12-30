import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import { CheckfuApi } from "@checkfu/sdk/Api"
import type {
	AgentMessageResource,
	ApiError,
	RewrapCustodyBody,
	SessionRunResource,
} from "@checkfu/sdk/Api"
import { APIConnectionError } from "@checkfu/sdk/Errors"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import type { AgentId } from "@checkfu/sdk/Schemas"
import type { ApiSseError } from "@checkfu/sdk/Sse"
import { validatePathSegment as sdkValidatePathSegment } from "@checkfu/sdk/Transport"
import type * as Command from "effect/cli/Command"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import type * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientError from "effect/http/HttpClientError"
import type * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Option from "effect/Option"
import type * as Path from "effect/Path"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as SchemaAST from "effect/SchemaAST"
import type * as SchemaIssue from "effect/SchemaIssue"
import type * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import { endWithCheck } from "./AutomationChecks.ts"
import { followedBy } from "./Client.ts"
import type { CheckfuClient } from "./Client.ts"
import { COMMAND } from "./Invocation.ts"
import { sweepCustody } from "./Commands/Custody.ts"
import { endWithRun } from "./Commands/Run.ts"
import {
	apiErrorStatus,
	CliFailure,
	CONFLICT_EXIT_CODE,
	formatClientError,
	isApiErrorEnvelope,
	NOT_FOUND_EXIT_CODE,
	usageError,
} from "./Errors.ts"
import { ensureIdempotencyKeyHeader, validateIdempotencyKeyHeader } from "./Hooks.ts"
import {
	emitYamlWarnings,
	inputBudget,
	isPlainRecord,
	parseJsonOrYamlDocument,
	readPipedStdin,
	readPipedStdinRecord,
	resolveStructuredInput,
	resolveTextOrFile,
} from "./Input.ts"
import type { StdinNeed, InputLimit, StructuredRecord, StructuredValue } from "./Input.ts"
import { writeOutputNotes } from "./OutputNotes.ts"
import { getClient, renderOutput } from "./RootCommand.ts"
import { escapeTerminalControlCharacters, writeStderrLine } from "./TerminalOutput.ts"

interface GeneratedFlagDescriptor {
	readonly propName: string
	readonly flagName: string
	readonly wireName: string
	readonly location: "path" | "query" | "header" | "body"
	readonly kind:
		| "string"
		| "int"
		| "boolean"
		| "literals"
		| "file-text"
		| "text-or-object"
		| "structured"
		| "repeat-structured"
		| "repeat-query"
	readonly required: boolean
	readonly min?: number
	readonly max?: number
	/** One object of the list this flag takes, inside its list. */
	readonly listExample?: string
}

export interface GeneratedOperationDescriptor {
	readonly cliLabel: string
	readonly apiGroup: string
	readonly apiEndpoint: string
	readonly hasBody: boolean
	readonly maxInputBytes?: number
	readonly flags: ReadonlyArray<GeneratedFlagDescriptor>
}

type CheckfuApiGroup = (typeof CheckfuApi.groups)[keyof typeof CheckfuApi.groups]
type EndpointValues<G> = G extends { readonly endpoints: infer E } ? E[keyof E] : never
type CheckfuApiEndpoint = EndpointValues<CheckfuApiGroup>

const lookupEndpoint = (
	groupName: string,
	endpointName: string,
): Effect.Effect<CheckfuApiEndpoint, CliFailure> => {
	for (const [name, group] of Object.entries(CheckfuApi.groups)) {
		if (name !== groupName) {
			continue
		}
		const endpoints: Readonly<Record<string, CheckfuApiEndpoint>> = group.endpoints
		const endpoint = endpoints[endpointName]
		if (endpoint !== undefined) {
			return Effect.succeed(endpoint)
		}
	}
	return Effect.fail(usageError(`Unknown CheckfuApi endpoint ${groupName}.${endpointName}.`))
}

const validatePathSegment = (
	value: string,
	label: string,
	name: string,
): Effect.Effect<string, CliFailure> => {
	const err = sdkValidatePathSegment(value, label, name)
	return err === undefined ? Effect.succeed(value) : Effect.fail(usageError(err))
}

const decodeWithTop = (
	schema: Schema.Top,
	raw: unknown,
	label: string,
	options?: { readonly onExcessProperty?: "ignore" | "error" },
	hint: (issue: SchemaIssue.Issue) => string = () => "",
): Effect.Effect<unknown, CliFailure> =>
	Schema.decodeUnknownEffect(schema as Schema.Codec<unknown, unknown, never, unknown>)(
		raw,
		options,
	).pipe(
		Effect.mapError((err) =>
			usageError(`Invalid ${label}: ${requestSchemaMessage(err, raw)}${hint(err.issue)}`),
		),
	)

const parseTextOrObjectFlag = (
	raw: string,
	flagName: string,
	maxBytes?: InputLimit,
): Effect.Effect<StructuredValue, CliFailure, FileSystem.FileSystem | Stdio.Stdio> =>
	Effect.gen(function* () {
		const isFile = raw.startsWith("@") && !raw.startsWith("@@") && raw.length > 1
		const text = yield* resolveTextOrFile(raw, maxBytes)
		const trimmed = text.trim()
		const structuredSyntax =
			trimmed.startsWith("{") || trimmed.includes("\n") || /:(?:\s|$)/.test(trimmed)
		const parsedResult = yield* Effect.result(parseJsonOrYamlDocument(trimmed, `--${flagName}`))
		if (parsedResult._tag === "Success") {
			const parsed = parsedResult.success
			if (isPlainRecord(parsed.value)) {
				yield* emitYamlWarnings(`--${flagName}`, parsed.warnings)
				return parsed.value
			}
			if (trimmed.startsWith("{") || trimmed.includes("\n")) {
				yield* emitYamlWarnings(`--${flagName}`, parsed.warnings)
				return parsed.value
			}
			return isFile ? trimmed : text
		}
		if (structuredSyntax) {
			return yield* parsedResult.failure
		}
		return isFile ? trimmed : text
	})

type RawFlagValue =
	| string
	| number
	| boolean
	| ReadonlyArray<string>
	| Option.Option<string | number | boolean>
type RawFlagsRecord = Readonly<Record<string, RawFlagValue>>

interface RequestParts {
	readonly params: Record<string, string>
	readonly query: Record<string, string | ReadonlyArray<string>>
	readonly headers: Record<string, string>
	/** The body fields that flags set. They win over the same fields on stdin. */
	readonly body: StructuredRecord
	readonly maxBytes: InputLimit | undefined
}

const unwrapFlagValue = (
	raw: RawFlagValue | undefined,
): Option.Option<string | number | boolean | ReadonlyArray<string>> =>
	raw === undefined ? Option.none() : Option.isOption(raw) ? raw : Option.some(raw)

const payloadFieldNames = (ast: SchemaAST.AST): ReadonlyArray<PropertyKey> => {
	if (SchemaAST.isObjects(ast)) {
		return ast.propertySignatures.map(({ name }) => name)
	}
	return SchemaAST.isUnion(ast) ? ast.types.flatMap(payloadFieldNames) : []
}

/** The failure that lies inside a field a flag set, which no body on stdin can correct. */
const flagIssue = (
	issue: SchemaIssue.Issue,
	flags: StructuredRecord,
): SchemaIssue.Issue | undefined => {
	switch (issue._tag) {
		case "Encoding":
			return flagIssue(issue.issue, flags)
		case "Pointer": {
			const [field] = issue.path
			return typeof field === "string" && Object.hasOwn(flags, field) ? issue : undefined
		}
		case "Composite":
			return issue.issues
				.map((inner) => flagIssue(inner, flags))
				.find((inner) => inner !== undefined)
		case "AnyOf": {
			const [first, ...others] = issue.issues.map((inner) => flagIssue(inner, flags))
			return first !== undefined && others.every((inner) => inner !== undefined) ? first : undefined
		}
		default:
			return undefined
	}
}

const namesEntry = (issue: SchemaIssue.Issue): boolean => {
	switch (issue._tag) {
		case "Pointer":
			return typeof issue.path[0] === "number" || namesEntry(issue.issue)
		case "Encoding":
			return namesEntry(issue.issue)
		case "Composite":
		case "AnyOf":
			return issue.issues.some(namesEntry)
		default:
			return false
	}
}

/** How to write a flag that takes a list and got one entry of it, or undefined when a list would not help. */
const listForm = (
	decode: (body: StructuredRecord) => Effect.Effect<unknown, Schema.SchemaError>,
	spec: GeneratedOperationDescriptor,
	flags: StructuredRecord,
	wrong: SchemaIssue.Issue,
): Effect.Effect<string | undefined> => {
	const field = wrong._tag === "Pointer" ? wrong.path[0] : undefined
	const flag = spec.flags.find((fl) => fl.location === "body" && fl.wireName === field)
	const value = flag === undefined ? undefined : flags[flag.wireName]
	if (flag === undefined || value === undefined || Array.isArray(value)) {
		return Effect.undefined
	}
	if (typeof value === "string" && flag.listExample !== undefined) {
		return Effect.succeed(
			`--${flag.flagName} takes a list of objects. Write it like --${flag.flagName} '${flag.listExample}'.`,
		)
	}
	const entries =
		typeof value === "string" ? value.split(",").map((entry) => entry.trim()) : [value]
	const list = { [flag.wireName]: entries }
	const message = `--${flag.flagName} takes a list. ${
		typeof value === "string"
			? `Write it as --${flag.flagName} '${JSON.stringify(entries)}'.`
			: "Put the value in square brackets: [ ... ]."
	}`
	return decode({ ...flags, ...list }).pipe(
		Effect.match({
			onSuccess: () => message,
			onFailure: ({ issue }) => {
				const inList = flagIssue(issue, list)
				if (inList === undefined) {
					return message
				}
				return namesEntry(inList)
					? `${message} An entry is wrong too. ${requestSchemaMessage(new Schema.SchemaError(inList), list)}`
					: undefined
			},
		}),
	)
}

/** Where to find the shape of a flag that takes an object and got plain text, or nothing for any other mistake. */
const shapeHint = (
	spec: GeneratedOperationDescriptor,
	flags: StructuredRecord,
	wrong: SchemaIssue.Issue,
): string => {
	const field = wrong._tag === "Pointer" ? wrong.path[0] : undefined
	const flag = spec.flags.find(
		(fl) =>
			fl.location === "body" &&
			(fl.kind === "structured" || fl.kind === "repeat-structured") &&
			fl.wireName === field,
	)
	const value = flag === undefined ? undefined : flags[flag.wireName]
	const plain =
		typeof value === "string" ||
		(Array.isArray(value) && value.some((entry) => typeof entry === "string"))
	return flag !== undefined && plain
		? `\n--${flag.flagName} takes JSON or YAML, inline or from @file, not plain text. ${COMMAND} ${spec.cliLabel} --help shows its shape.`
		: ""
}

const missingFields = (issue: SchemaIssue.Issue): ReadonlyArray<PropertyKey> => {
	switch (issue._tag) {
		case "Pointer":
			return issue.issue._tag === "MissingKey" ? issue.path.slice(0, 1) : []
		case "Encoding":
			return missingFields(issue.issue)
		case "Composite":
		case "AnyOf":
			return issue.issues.flatMap(missingFields)
		default:
			return []
	}
}

/** The flags of the missing fields that a reader could not guess from the field's name. */
const missingFlags = (spec: GeneratedOperationDescriptor, issue: SchemaIssue.Issue): string => {
	const missing = missingFields(issue)
	const names = spec.flags.flatMap(({ location, wireName, flagName }) =>
		location === "body" && missing.includes(wireName) && flagName !== wireName.replaceAll("_", "-")
			? [`${JSON.stringify(wireName)} is --${flagName}.`]
			: [],
	)
	return names.length === 0 ? "" : `\n${names.join(" ")}`
}

/** What stdin has to add to the flags, or the error of a flag that is wrong whatever stdin adds. */
const stdinNeed = (
	schema: Schema.Top | undefined,
	flags: StructuredRecord,
	spec: GeneratedOperationDescriptor,
): Effect.Effect<StdinNeed, CliFailure> => {
	const given: StdinNeed = { type: Object.keys(flags).length > 0 ? "optional" : "unused" }
	if (schema === undefined) {
		return Effect.succeed(given)
	}
	const decode = (body: StructuredRecord) =>
		Schema.decodeEffect(schema as Schema.Codec<unknown, unknown, never, unknown>)(body, {
			errors: "all",
		})
	return decode(flags).pipe(
		Effect.as(given),
		Effect.catch((error) => {
			const wrong = flagIssue(error.issue, flags)
			const reason = (cause: Schema.SchemaError) =>
				`Invalid ${spec.cliLabel} payload: ${requestSchemaMessage(cause, flags)}`
			return wrong === undefined
				? Effect.succeed<StdinNeed>({
						type: "required",
						reason: `${reason(error)}${missingFlags(spec, error.issue)}`,
					})
				: listForm(decode, spec, flags, wrong).pipe(
						Effect.flatMap((form) =>
							Effect.fail(
								usageError(
									form ??
										`${reason(new Schema.SchemaError(wrong))}${shapeHint(spec, flags, wrong)}`,
								),
							),
						),
					)
		}),
	)
}

const collectFlags = (
	spec: GeneratedOperationDescriptor,
	rawFlags: RawFlagsRecord,
): Effect.Effect<RequestParts, CliFailure, FileSystem.FileSystem | Stdio.Stdio> =>
	Effect.gen(function* () {
		const params: Record<string, string> = {}
		const query: RequestParts["query"] = {}
		const headers: Record<string, string> = {}
		const body: StructuredRecord = {}

		const idempotencyKey = spec.flags.find(
			(flag) => flag.location === "header" && flag.wireName === "idempotency-key",
		)
		if (idempotencyKey !== undefined) {
			const supplied = unwrapFlagValue(rawFlags[idempotencyKey.propName])
			if (Option.isSome(supplied)) {
				headers["idempotency-key"] = yield* validateIdempotencyKeyHeader(String(supplied.value))
			}
		}

		const maxBytes = spec.maxInputBytes === undefined ? undefined : inputBudget(spec.maxInputBytes)
		for (const fl of spec.flags) {
			if (fl.kind === "repeat-structured") {
				continue
			}
			const maybeVal = unwrapFlagValue(rawFlags[fl.propName])
			if (Option.isNone(maybeVal)) {
				continue
			}
			const value = maybeVal.value

			if (fl.kind === "int" && typeof value === "number") {
				if (fl.min !== undefined && value < fl.min) {
					return yield* usageError(`--${fl.flagName} must be an integer >= ${fl.min}.`)
				}
				if (fl.max !== undefined && value > fl.max) {
					return yield* usageError(
						`--${fl.flagName} must be an integer between ${fl.min ?? 0} and ${fl.max}.`,
					)
				}
			}

			if (fl.location === "path") {
				params[fl.wireName] = yield* validatePathSegment(
					String(value),
					`--${fl.flagName}`,
					fl.wireName,
				)
				continue
			}
			if (fl.location === "query") {
				if (fl.kind !== "repeat-query") {
					query[fl.wireName] = String(value)
				} else if (Array.isArray(value) && value.length > 0) {
					query[fl.wireName] = value
				}
				continue
			}
			if (fl.location === "header") {
				if (fl.wireName !== "idempotency-key") {
					headers[fl.wireName] = String(value)
				}
				continue
			}
			if (fl.kind === "file-text") {
				body[fl.wireName] = yield* resolveTextOrFile(
					String(value),
					maxBytes,
					fl.wireName === "content" ? "preserve" : "strip",
				)
			} else if (fl.kind === "text-or-object") {
				body[fl.wireName] = yield* parseTextOrObjectFlag(String(value), fl.flagName, maxBytes)
			} else if (fl.kind === "structured") {
				body[fl.wireName] = yield* resolveStructuredInput(
					String(value),
					`--${fl.flagName}`,
					maxBytes,
				)
			} else {
				body[fl.wireName] = value
			}
		}
		return { params, query, headers, body, maxBytes }
	})

/** The whole body: what flags set, over the items of a repeated flag or what stdin adds. */
const readBody = (
	spec: GeneratedOperationDescriptor,
	rawFlags: RawFlagsRecord,
	{ body: flags, maxBytes }: RequestParts,
	payloadSchema: Schema.Top | undefined,
): Effect.Effect<StructuredRecord, CliFailure, FileSystem.FileSystem | Stdio.Stdio> =>
	Effect.gen(function* () {
		const repeatFlag = spec.flags.find((fl) => fl.kind === "repeat-structured")
		if (repeatFlag === undefined) {
			const need = yield* stdinNeed(payloadSchema, flags, spec)
			return { ...(yield* readPipedStdinRecord(need, spec.cliLabel, maxBytes)), ...flags }
		}
		const rawList = rawFlags[repeatFlag.propName]
		const items = Array.isArray(rawList) ? rawList : []
		if (items.length > 0) {
			const parsed: Array<StructuredValue> = []
			for (const [index, entry] of items.entries()) {
				parsed.push(
					yield* resolveStructuredInput(
						String(entry),
						`--${repeatFlag.flagName}[${index}]`,
						maxBytes,
					),
				)
			}
			const body = { [repeatFlag.wireName]: parsed, ...flags }
			yield* stdinNeed(payloadSchema, body, spec)
			if (Option.isSome(yield* readPipedStdin({ type: "optional" }, maxBytes))) {
				return yield* usageError(
					`Provide ${repeatFlag.wireName} via either --${repeatFlag.flagName} or stdin, not both.`,
				)
			}
			return body
		}
		const stdinVal = yield* readPipedStdin(yield* stdinNeed(payloadSchema, flags, spec), maxBytes)
		if (Option.isNone(stdinVal)) {
			return repeatFlag.required
				? yield* usageError(`Provide at least one item via --${repeatFlag.flagName} or stdin.`)
				: flags
		}
		const val = stdinVal.value
		if (Array.isArray(val)) {
			return { [repeatFlag.wireName]: val, ...flags }
		}
		if (!isPlainRecord(val)) {
			return yield* usageError(
				`Expected stdin to be { ${repeatFlag.wireName}: [...] }, an array, or a single item object.`,
			)
		}
		// The payload can declare fields that are accepted only through stdin.
		const fields =
			payloadSchema === undefined ? [] : payloadFieldNames(SchemaAST.toEncoded(payloadSchema.ast))
		const keys = Object.keys(val)
		return {
			...(keys.length === 0 || keys.some((key) => fields.includes(key))
				? Object.fromEntries(Object.entries(val))
				: { [repeatFlag.wireName]: [val] }),
			...flags,
		}
	})

interface RuntimeClientRequest {
	params?: unknown
	query?: unknown
	headers?: unknown
	payload?: unknown
}

type UntypedClientMethod = (
	req: RuntimeClientRequest,
) => Effect.Effect<unknown, ApiError | HttpClientError.HttpClientError | Schema.SchemaError>

/** The command that shows the IDs of a group without a `list` of its own; a history store has none. */
const LISTED_BY = new Map([
	["coding-tasks", "sessions list"],
	["history-stores", undefined],
])

/** What was wrong when a resource that goes by its ID was asked for by its name, and so was not found. */
const nameForIdHint = (
	spec: GeneratedOperationDescriptor,
	params: Readonly<Record<string, string>>,
): string | undefined => {
	const flag = spec.flags.find(({ location }) => location === "path")
	const value = flag === undefined ? undefined : params[flag.wireName]
	if (
		flag === undefined ||
		!flag.wireName.endsWith("_id") ||
		flag.wireName === "model_id" ||
		value === undefined ||
		/^[a-z]+_\S+$/u.test(value)
	) {
		return undefined
	}
	const group = spec.cliLabel.split(/[: ]/u)[0] ?? ""
	const list = LISTED_BY.has(group) ? LISTED_BY.get(group) : `${group} list`
	return `--${flag.flagName} takes an ID, not a name.${list === undefined ? "" : ` \`${COMMAND} ${list}\` shows the IDs.`}`
}

export const invokeGeneratedOperation = (
	spec: GeneratedOperationDescriptor,
	rawFlags: RawFlagsRecord,
): Effect.Effect<
	void,
	CliFailure,
	| Command.CommandContext<"checkfu">
	| FileSystem.FileSystem
	| Path.Path
	| HttpClient.HttpClient
	| SecureRandom.SecureRandom
	| Stdio.Stdio
> =>
	Effect.gen(function* () {
		const endpoint = yield* lookupEndpoint(spec.apiGroup, spec.apiEndpoint)
		const jsonEntry = endpoint.payload.get("application/json")
		const payloadSchema =
			jsonEntry === undefined
				? undefined
				: jsonEntry.schemas.length === 1
					? jsonEntry.schemas[0]
					: Schema.Union(jsonEntry.schemas)
		const parts = yield* collectFlags(spec, rawFlags)

		const request: RuntimeClientRequest = {}
		if (endpoint.params !== undefined) {
			request.params = yield* decodeWithTop(
				endpoint.params,
				parts.params,
				`${spec.cliLabel} params`,
			)
		}
		if (endpoint.query !== undefined) {
			request.query = yield* decodeWithTop(endpoint.query, parts.query, `${spec.cliLabel} query`)
		}
		if (spec.hasBody) {
			const body = yield* readBody(spec, rawFlags, parts, payloadSchema)
			if (payloadSchema !== undefined) {
				request.payload = yield* decodeWithTop(
					payloadSchema,
					body,
					`${spec.cliLabel} payload`,
					{ onExcessProperty: "error" },
					(issue) => missingFlags(spec, issue),
				)
			} else {
				request.payload = body
			}
		}

		const client = yield* getClient

		if (spec.apiGroup === "custody") {
			return yield* sweepCustody(client, request.payload as RewrapCustodyBody)
		}

		if (endpoint.headers !== undefined) {
			const effectiveHeaders =
				(spec.apiGroup === "sessions" && spec.apiEndpoint === "sendEvents") ||
				(spec.apiGroup === "automations" && spec.apiEndpoint === "create")
					? yield* ensureIdempotencyKeyHeader(client, parts.headers)
					: parts.headers
			request.headers = yield* decodeWithTop(
				endpoint.headers,
				effectiveHeaders,
				`${spec.cliLabel} headers`,
			)
		}

		const clientGroups = client.api as unknown as Record<
			string,
			Record<string, UntypedClientMethod> | undefined
		>
		const method = clientGroups[spec.apiGroup]?.[spec.apiEndpoint]
		if (method === undefined) {
			return yield* usageError(`Client method ${spec.apiGroup}.${spec.apiEndpoint} is unavailable.`)
		}

		const response = method(request)
		const result = yield* (
			spec.apiGroup === "automations" && spec.apiEndpoint === "getRun"
				? response.pipe(
						Effect.retry({
							while: (error) => isApiErrorEnvelope(error) && apiErrorStatus(error) === 503,
							schedule: Schedule.spaced("250 millis"),
							times: 2,
						}),
					)
				: response
		).pipe(
			Effect.mapError((error) => {
				const ownKey = parts.headers["idempotency-key"] !== undefined
				const refusal = formatClientError(error, client.baseUrl, ownKey)
				if (leftSessionBehind(spec.cliLabel, error, request.payload, ownKey)) {
					// Exit code 7 tells a script to run the command again, which would open another session.
					return new CliFailure({
						message: `${refusal.message} To send it from here, run \`${COMMAND} run --session ID\` with the message.`,
						exitCode: CONFLICT_EXIT_CODE,
					})
				}
				const hint =
					refusal.exitCode === NOT_FOUND_EXIT_CODE ? nameForIdHint(spec, parts.params) : undefined
				return hint === undefined
					? refusal
					: new CliFailure({
							message: `${refusal.message}\n${hint}`,
							exitCode: refusal.exitCode,
						})
			}),
		)
		if (result !== undefined) {
			yield* renderOutput(
				spec.apiGroup === "sessions" && spec.apiEndpoint === "listEvents" && isPage(result)
					? { ...result, data: result.data.map(eventAsSent) }
					: spec.apiGroup === "agents" && spec.apiEndpoint === "changeExperiment"
						? yield* withExperiment(
								client,
								(request.params as { readonly agent_id: AgentId }).agent_id,
								result as ExperimentChanged,
							)
						: result,
			)
			yield* writeOutputNotes(spec.cliLabel, parts.query, result)
			yield* endWithCheck(spec.cliLabel, request.payload, result)
			const run = waitedRun(spec.cliLabel, request.payload, result)
			if (run !== undefined) {
				// The compact message receipt omits holds. A missed read must not lose the accepted message.
				if (spec.cliLabel === "agents message" && run.status === "queued") {
					const held = yield* client.api.sessions
						.getRun({ params: { session_id: run.session_id, run_id: run.id } })
						.pipe(
							Effect.match({
								onFailure: () => null,
								onSuccess: (current) => current.held_by ?? null,
							}),
						)
					if (held) {
						return yield* endWithRun({ ...run, held_by: held }, { sessionKept: true })
					}
				}
				yield* endWithRun(run, { sessionKept: spec.cliLabel !== "runs create" })
			}
		}
	})

/** The commands that open a session with its first message, and so open another when they run again without a key. */
const openingCommands: ReadonlySet<string> = new Set([
	"sessions create",
	"agents message",
	"inbound-channels test",
])

/** Whether the server refused the first message of a session that this command opened and cannot find again. */
const leftSessionBehind = (
	command: string,
	error: unknown,
	payload: unknown,
	ownKey: boolean,
): boolean =>
	openingCommands.has(command) &&
	!ownKey &&
	(payload as { readonly key?: string } | undefined)?.key === undefined &&
	isApiErrorEnvelope(error) &&
	error.error.type === "rate_limit_error" &&
	error.error.code === ERROR_CODES.workspaceConcurrencyLimited

/** The run a command waited for, which decides its exit code. */
const waitedRun = (
	command: string,
	payload: unknown,
	answer: unknown,
): Parameters<typeof endWithRun>[0] | undefined => {
	const wait = (payload as { readonly wait?: boolean } | undefined)?.wait
	switch (command) {
		case "sessions:runs create":
			return wait === true ? (answer as SessionRunResource) : undefined
		case "runs create":
		case "inbound-channels test":
			return answer as SessionRunResource
		case "agents message": {
			if (wait === false) {
				return undefined
			}
			const { run_id: id, error = null, ...rest } = answer as AgentMessageResource
			return { ...rest, id, error }
		}
		default:
			return undefined
	}
}

type ExperimentChanged = { readonly id: string; readonly experiment?: unknown }

/** The change is saved, so a failed read here is a note and not a failure of the command. */
const withExperiment = (client: CheckfuClient, agent_id: AgentId, changed: ExperimentChanged) =>
	changed.experiment === undefined
		? client.api.agents
				.experiment({ params: { agent_id }, query: { experiment_id: changed.id } })
				.pipe(
					Effect.matchEffect({
						onSuccess: (experiment) =>
							Effect.as(
								writeStderrLine(
									"The change is saved. Its answer had no experiment, so this one was read afterwards: check its state before you use its token.",
								),
								{ ...changed, experiment },
							),
						onFailure: (error) =>
							Effect.as(
								writeStderrLine(
									`The change is saved, but the experiment could not be read: ${escapeTerminalControlCharacters(formatClientError(error, client.baseUrl).message)}`,
								),
								changed,
							),
					}),
				)
		: Effect.succeed(changed)

const isPage = Schema.is(Schema.Struct({ data: Schema.Array(Schema.Unknown) }))
const isUnknownEvent = Schema.is(
	Schema.Struct({ type: Schema.Literal("unknown_event"), raw: Schema.JsonObject }),
)

/** An event of a type this CLI does not know prints as the server sent it. */
const eventAsSent = (event: unknown) => (isUnknownEvent(event) ? event.raw : event)

type UntypedStreamMethod = (request: {
	readonly params?: unknown
	readonly query?: unknown
	readonly headers?: unknown
	readonly responseMode: "response-only"
}) => Effect.Effect<HttpClientResponse.HttpClientResponse, ApiSseError>

const decodeGenericStreamJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))

export const invokeGeneratedStream = (
	spec: GeneratedOperationDescriptor,
	rawFlags: RawFlagsRecord,
): Effect.Effect<
	void,
	CliFailure,
	| Command.CommandContext<"checkfu">
	| FileSystem.FileSystem
	| Path.Path
	| HttpClient.HttpClient
	| SecureRandom.SecureRandom
	| Stdio.Stdio
> =>
	Effect.gen(function* () {
		const endpoint = yield* lookupEndpoint(spec.apiGroup, spec.apiEndpoint)
		const parts = yield* collectFlags(spec, rawFlags)

		const decodedParams =
			endpoint.params !== undefined
				? yield* decodeWithTop(endpoint.params, parts.params, `${spec.cliLabel} params`)
				: undefined
		const rawDeltas = parts.query["event_deltas[]"]
		const deltaTypes = typeof rawDeltas === "string" ? rawDeltas.split(",") : rawDeltas
		const decodedQuery =
			endpoint.query !== undefined
				? yield* decodeWithTop(
						endpoint.query,
						deltaTypes === undefined
							? parts.query
							: { ...parts.query, ["event_deltas[]"]: deltaTypes },
						`${spec.cliLabel} query`,
					)
				: undefined
		const decodedHeaders =
			endpoint.headers !== undefined
				? yield* decodeWithTop(endpoint.headers, parts.headers, `${spec.cliLabel} headers`)
				: undefined

		const client = yield* getClient
		if (spec.apiGroup === "sessions" && spec.apiEndpoint === "streamEvents") {
			const sessionId = parts.params["session_id"] ?? ""
			const afterRaw = parts.query["after"]
			const after = afterRaw === undefined ? undefined : Number(afterRaw)
			yield* client
				.streamSessionEvents(
					sessionId,
					{
						...(after === undefined ? {} : { after }),
						...(deltaTypes === undefined
							? {}
							: { event_deltas: deltaTypes as ReadonlyArray<"agent.message" | "agent.thinking"> }),
						...(parts.query["include"] === "thinking" ? { include: "thinking" } : {}),
					},
					Object.keys(parts.headers).length > 0 ? { headers: parts.headers } : undefined,
				)
				.pipe(
					followedBy("sessions:events stream"),
					Stream.runForEach((event) => renderOutput(eventAsSent(event), { streaming: true })),
				)
			return
		}

		const clientGroups = client.api as unknown as Record<
			string,
			Record<string, UntypedStreamMethod> | undefined
		>
		const method = clientGroups[spec.apiGroup]?.[spec.apiEndpoint]
		if (method === undefined) {
			return yield* usageError(`Client method ${spec.apiGroup}.${spec.apiEndpoint} is unavailable.`)
		}
		yield* client
			.streamApiSse({
				open: () =>
					method({
						...(decodedParams === undefined ? {} : { params: decodedParams }),
						...(decodedQuery === undefined ? {} : { query: decodedQuery }),
						...(decodedHeaders === undefined ? {} : { headers: decodedHeaders }),
						responseMode: "response-only",
					}),
				decodeEvent: (rawData) =>
					decodeGenericStreamJson(rawData).pipe(
						Effect.mapError(
							(err) =>
								new APIConnectionError({
									message: `Invalid SSE event payload: ${err.message}`,
									cause: err,
									transient: false,
								}),
						),
					),
				...(Object.keys(parts.headers).length > 0 ? { options: { headers: parts.headers } } : {}),
			})
			.pipe(Stream.runForEach((event) => renderOutput(event, { streaming: true })))
	})
