import { inputEnvelope } from "@checkfu/authoring/openapi"
import type { AgentTool, OpenApiToolset } from "@checkfu/domain/Mcp"
import {
	AgentToolInput,
	MAX_OPENAPI_DOCUMENT_BYTES,
	MAX_SELECTED_OPENAPI_DOCUMENT_BYTES,
	statusOf,
} from "@checkfu/sdk/Api"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { OpenApiBaseUrl } from "@checkfu/sdk/Schemas"
import type { OpenApiOperation, OpenApiSource } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { operationProblem } from "../OpenApi/OpenApiEnvelope.ts"
import type { OpenApiPreview } from "../OpenApi/Preview.ts"
import { connectorRules } from "@checkfu/pi/session-protocol"
import { publicDocumentHost } from "@checkfu/pi/openapi"
import { reject } from "./HttpHelpers.ts"
import { CustomToolFaults, OpenApiImporter } from "./ToolSchemas.ts"

export const OpenApiDocumentFetch = Context.Reference<typeof fetch>(
	"@checkfu/api/OpenApiDocumentFetch",
	{ defaultValue: () => (input, init) => fetch(input, init) },
)

const DOCUMENT_TIMEOUT_MS = 10_000

const isBaseUrl = Schema.is(OpenApiBaseUrl)

type OpenApiInput = Extract<AgentToolInput, { readonly type: "openapi_toolset" }>
type ImportInput = Exclude<OpenApiInput, { readonly operations: ReadonlyArray<unknown> }>

const publicBaseUrl = (name: string, url: string) =>
	publicDocumentHost(url)
		? Effect.void
		: reject(
				400,
				`The base_url of openapi_toolset "${name}" must name a public internet host, not an IP address, localhost, or an internal or metadata name.`,
			)

const unreadable = (name: string, why: string) =>
	reject(
		400,
		`The document of openapi_toolset "${name}" could not be read from its document_url: ${why}.`,
	)

const IMPORT_REASONS = {
	not_json: "it is not valid JSON or YAML",
	too_large: "it is too large",
	too_deep: "it nests too deeply",
	unsupported_version: "it is not a Swagger 2.0 or OpenAPI 3.0 or 3.1 document",
	remote_reference: "it refers to other documents",
	invalid_document: "it is not an OpenAPI document",
	too_many_operations: "it has too many operations. Choose some with include",
	too_many_definitions:
		"an operation uses too many schemas. Simplify the operation or exclude it with include",
	compiled_too_large: "the compiled operations are too large. Choose fewer operations with include",
} as const

const documentText = (name: string, url: string, maxBytes: number) =>
	Effect.gen(function* () {
		if (!publicDocumentHost(url) || !isBaseUrl(url)) {
			return yield* unreadable(
				name,
				"its host needs a public internet name and a public HTTPS address",
			)
		}
		const send = yield* OpenApiDocumentFetch
		const response = yield* Effect.tryPromise({
			try: (signal) =>
				send(url, {
					headers: { accept: "application/json, application/yaml, application/x-yaml, text/yaml" },
					redirect: "manual",
					signal,
				}),
			catch: () => null,
		}).pipe(Effect.catch(() => unreadable(name, "it could not be reached")))
		if (!response.ok) {
			void response.body?.cancel().catch(() => undefined)
			if (response.status >= 300 && response.status < 400) {
				return yield* unreadable(name, "it redirects; give the final address as document_url")
			}
			return yield* unreadable(name, `it answered ${response.status}`)
		}
		if (response.body === null) {
			return ""
		}
		const stream = response.body
		const reader = yield* Effect.acquireRelease(
			Effect.sync(() => stream.getReader()),
			(reader) =>
				Effect.sync(() => {
					void reader.cancel().catch(() => undefined)
					reader.releaseLock()
				}),
		)
		const decoder = new TextDecoder("utf-8", { fatal: true })
		const decode = (bytes?: Uint8Array) =>
			Effect.try({
				try: () => decoder.decode(bytes, { stream: bytes !== undefined }),
				catch: () => null,
			}).pipe(Effect.catch(() => unreadable(name, "it is not valid UTF-8")))
		let text = ""
		let size = 0
		for (;;) {
			const chunk = yield* Effect.tryPromise({ try: () => reader.read(), catch: () => null }).pipe(
				Effect.catch(() => unreadable(name, "it stopped answering before the document ended")),
			)
			if (chunk.done) {
				break
			}
			size += chunk.value.byteLength
			if (size > maxBytes) {
				const hint =
					maxBytes === MAX_OPENAPI_DOCUMENT_BYTES
						? ". Select one or more operations or tags with include to import a larger document"
						: ""
				return yield* unreadable(name, `it is more than ${maxBytes} bytes${hint}`)
			}
			text += yield* decode(chunk.value)
		}
		return text + (yield* decode())
	}).pipe(
		Effect.scoped,
		Effect.timeoutOption(DOCUMENT_TIMEOUT_MS),
		Effect.flatMap((result) =>
			Option.isSome(result) ? Effect.succeed(result.value) : unreadable(name, "it timed out"),
		),
	)

const sha256 = (text: string) =>
	Effect.promise(async () =>
		Array.from(
			new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
			(byte) => byte.toString(16).padStart(2, "0"),
		).join(""),
	)

const imported = (tool: ImportInput) =>
	Effect.gen(function* () {
		const remote = "document_url" in tool
		const selected =
			(tool.include?.operations?.length ?? 0) > 0 || (tool.include?.tags?.length ?? 0) > 0
		const maxBytes = selected ? MAX_SELECTED_OPENAPI_DOCUMENT_BYTES : MAX_OPENAPI_DOCUMENT_BYTES
		const document = remote
			? yield* documentText(tool.name, tool.document_url, maxBytes)
			: tool.document
		const inline = typeof document === "string" ? undefined : canonicalJson(document)
		if (inline !== undefined && inline.length > MAX_OPENAPI_DOCUMENT_BYTES) {
			return yield* reject(
				400,
				`The document of openapi_toolset "${tool.name}" is more than ${MAX_OPENAPI_DOCUMENT_BYTES} characters of JSON.`,
			)
		}
		const options = tool.base_url === undefined ? {} : { base_url: tool.base_url }
		if (options.base_url !== undefined) {
			yield* publicBaseUrl(tool.name, options.base_url)
		}
		const read = yield* (yield* OpenApiImporter)(document, tool.include, options).pipe(
			Effect.catchTags({
				OpenApiImportUnavailable: () =>
					reject(
						503,
						`The document of openapi_toolset "${tool.name}" could not be read. Try again.`,
					),
				OpenApiImportError: (error) =>
					remote
						? unreadable(tool.name, IMPORT_REASONS[error.reason])
						: reject(
								400,
								`The document of openapi_toolset "${tool.name}" cannot be used: ${error.message}`,
							),
			}),
		)
		const base_url = read.base_url
		if (base_url === undefined) {
			return yield* reject(
				400,
				`openapi_toolset "${tool.name}" needs a base_url: its document names no https server on a public host without variables.`,
			)
		}
		if (read.operations.length === 0) {
			const why = remote
				? ""
				: read.skipped
						.slice(0, 3)
						.map((skip) => `${skip.method.toUpperCase()} ${skip.path}: ${skip.reason}`)
						.join("; ")
			return yield* reject(
				400,
				`The document of openapi_toolset "${tool.name}" offers no operation an agent can call${tool.include === undefined ? "" : " among those include chooses"}.${why === "" ? "" : ` ${why}`}`,
			)
		}
		const chosen = {
			...options,
			...(tool.include === undefined ? {} : { include: tool.include }),
		}
		const source: OpenApiSource = remote
			? { document_url: tool.document_url, ...chosen }
			: { document_sha256: yield* sha256(inline ?? ""), ...chosen }
		const sign_in =
			read.security === undefined
				? undefined
				: (yield* Effect.promise(() => import("../OpenApi/OpenApiSignIn.ts"))).signInOf(
						read.security,
						base_url,
					)
		const { effectOf } = yield* Effect.promise(() => import("../OpenApi/OpenApiEffect.ts"))
		return {
			type: "openapi_toolset",
			name: tool.name,
			base_url,
			source,
			...(sign_in === undefined ? {} : { sign_in }),
			operations: read.operations.map((operation) => {
				const flags = read.declared?.[operation.name]
				return {
					...operation,
					effect: effectOf(operation.method, flags === undefined ? {} : { declared: flags }),
				}
			}),
			...(tool.default_config === undefined ? {} : { default_config: tool.default_config }),
			...(tool.configs === undefined ? {} : { configs: tool.configs }),
		} satisfies OpenApiToolset
	})

const supplied = (
	tool: Extract<OpenApiInput, { readonly operations: ReadonlyArray<unknown> }>,
	stored: OpenApiToolset | undefined,
) =>
	Effect.gen(function* () {
		yield* publicBaseUrl(tool.name, tool.base_url)
		const { effectOf } = yield* Effect.promise(() => import("../OpenApi/OpenApiEffect.ts"))
		const operations: Array<OpenApiOperation> = []
		for (const operation of tool.operations) {
			const typed: OpenApiOperation = { ...operation, input_schema: operation.input_schema ?? {} }
			const problem = operationProblem(typed)
			if (problem !== undefined) {
				return yield* reject(
					400,
					`Operation "${operation.name}" of openapi_toolset "${tool.name}" cannot be called: ${problem}`,
				)
			}
			operations.push({
				...typed,
				input_schema: inputEnvelope(typed),
				effect: effectOf(typed.method, typed),
			})
		}
		const source =
			stored?.base_url === tool.base_url &&
			canonicalJson(stored.operations) === canonicalJson(operations)
				? stored.source
				: undefined
		return {
			type: tool.type,
			name: tool.name,
			base_url: tool.base_url,
			operations,
			...(source === undefined ? {} : { source }),
			...(tool.sign_in?.base_url === tool.base_url ? { sign_in: tool.sign_in } : {}),
			...(tool.default_config === undefined ? {} : { default_config: tool.default_config }),
			...(tool.configs === undefined ? {} : { configs: tool.configs }),
		} satisfies OpenApiToolset
	})

const PREFIX = "its input_schema is not usable: "

const checkedSchemas = (toolset: OpenApiToolset) =>
	Effect.gen(function* () {
		const schemas = toolset.operations.flatMap((operation) => [
			{ operation: operation.name, which: "input_schema", schema: operation.input_schema },
			...(operation.output_schema === undefined
				? []
				: [{ operation: operation.name, which: "output_schema", schema: operation.output_schema }]),
		])
		const faults = yield* (yield* CustomToolFaults)(
			schemas.map(({ schema }, index) => ({ name: `schema_${index}`, input_schema: schema })),
			[],
		).pipe(
			Effect.catchTag("CustomToolsUncheckable", () =>
				reject(
					503,
					`The operations of openapi_toolset "${toolset.name}" could not be checked. Try again.`,
				),
			),
		)
		for (const [index, { operation, which }] of schemas.entries()) {
			const fault = faults[index]
			if (fault !== null && fault !== undefined) {
				const detail = fault.startsWith(PREFIX) ? fault.slice(PREFIX.length) : fault
				return yield* reject(
					400,
					`Operation "${operation}" of openapi_toolset "${toolset.name}" has a ${which} that cannot be checked: ${detail}. Leave the operation out with include, or correct its schema.`,
				)
			}
		}
		return toolset
	})

const decodeToolInput = Schema.decodeUnknownOption(AgentToolInput)

export const previewOpenApiToolset = (
	input: Schema.JsonObject,
): Effect.Effect<typeof OpenApiPreview.Type> => {
	const decoded = decodeToolInput(input)
	if (
		decoded._tag === "None" ||
		decoded.value.type !== "openapi_toolset" ||
		"operations" in decoded.value
	) {
		return Effect.succeed({
			ok: false,
			status: 400,
			message:
				"Enter a valid toolset name and an OpenAPI JSON document or public HTTPS document URL.",
		})
	}
	return imported(decoded.value).pipe(
		Effect.flatMap(checkedSchemas),
		Effect.match({
			onSuccess: (toolset) => ({ ok: true, toolset }) as const,
			onFailure: (failure) =>
				({
					ok: false,
					status: statusOf(failure) === 503 ? 503 : 400,
					message: failure.error.message,
				}) as const,
		}),
	)
}

export const importedTools = (
	tools: ReadonlyArray<AgentToolInput>,
	servers: ReadonlyArray<string>,
	stored: ReadonlyArray<AgentTool> = [],
) =>
	Effect.forEach(tools, (tool) =>
		Effect.gen(function* (): Effect.fn.Return<AgentTool, Effect.Error<ReturnType<typeof reject>>> {
			if (tool.type !== "openapi_toolset") {
				return tool
			}
			if (servers.includes(tool.name)) {
				return yield* reject(
					400,
					`openapi_toolset "${tool.name}" has the name of one of the agent's MCP servers; their tools would share mcp__${tool.name}__.`,
				)
			}
			const checked = yield* checkedSchemas(
				"operations" in tool
					? yield* supplied(
							tool,
							stored.find(
								(entry): entry is OpenApiToolset =>
									entry.type === "openapi_toolset" && entry.name === tool.name,
							),
						)
					: yield* imported(tool),
			)
			const selected = new Set(
				checked.operations.map((operation) => connectorRules(checked.configs, operation.name).rule),
			)
			for (const config of checked.configs ?? []) {
				if (config.match !== undefined && !selected.has(config)) {
					return yield* reject(
						400,
						`The ${config.match} rule "${config.name}" matches no operation of openapi_toolset "${tool.name}".`,
					)
				}
			}
			return checked
		}),
	)
