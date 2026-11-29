import type { AgentTool, OpenApiToolset } from "@checkfu/domain/Mcp/McpServers"
import { MAX_OPENAPI_DOCUMENT_BYTES } from "@checkfu/sdk/Api"
import type { AgentToolInput } from "@checkfu/sdk/Api"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { OpenApiBaseUrl } from "@checkfu/sdk/Schemas"
import type { OpenApiOperation, OpenApiSource } from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { inputEnvelope, operationProblem } from "../OpenApi/OpenApiEnvelope.ts"
import { reject } from "./HttpHelpers.ts"
import { CustomToolFaults } from "./ToolSchemas.ts"

export const OpenApiDocumentFetch = Context.Reference<typeof fetch>(
	"@checkfu/api/OpenApiDocumentFetch",
	{ defaultValue: () => (input, init) => fetch(input, init) },
)

const DOCUMENT_TIMEOUT_MS = 10_000

const isBaseUrl = Schema.is(OpenApiBaseUrl)

type OpenApiInput = Extract<AgentToolInput, { readonly type: "openapi_toolset" }>
type ImportInput = Exclude<OpenApiInput, { readonly operations: ReadonlyArray<unknown> }>

const PRIVATE_HOSTS: ReadonlySet<string> = new Set([
	"localhost",
	"metadata",
	"instance-data",
	"metadata.google.internal",
	"metadata.azure.com",
])
const PRIVATE_SUFFIXES = [".localhost", ".internal", ".local", ".home.arpa"]
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/u

export const publicDocumentHost = (url: string): boolean => {
	const host = new URL(url).hostname.toLowerCase().replace(/\.$/u, "")
	return (
		host.includes(".") &&
		!host.startsWith("[") &&
		!IPV4.test(host) &&
		!PRIVATE_HOSTS.has(host) &&
		!PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))
	)
}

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
	not_json: "it is not JSON",
	too_large: "it is too large",
	too_deep: "it nests too deeply",
	unsupported_version: "it is not an OpenAPI 3.0 or 3.1 document",
	remote_reference: "it refers to other documents",
	invalid_document: "it is not an OpenAPI document",
	too_many_operations: "it has too many operations; choose some with include",
} as const

const documentText = (name: string, url: string) =>
	Effect.gen(function* () {
		if (!publicDocumentHost(url)) {
			return yield* unreadable(name, "its host is not a public internet name")
		}
		const send = yield* OpenApiDocumentFetch
		const response = yield* Effect.tryPromise({
			try: () =>
				send(url, {
					headers: { accept: "application/json" },
					redirect: "manual",
					signal: AbortSignal.timeout(DOCUMENT_TIMEOUT_MS),
				}),
			catch: () => "unreached" as const,
		}).pipe(Effect.orElseSucceed(() => null))
		if (response === null) {
			return yield* unreadable(name, "it could not be reached")
		}
		if (response.status >= 300 && response.status < 400) {
			return yield* unreadable(name, "it redirects; give the final address as document_url")
		}
		if (!response.ok) {
			return yield* unreadable(name, `it answered ${response.status}`)
		}
		const reader = response.body?.getReader()
		const decoder = new TextDecoder()
		let text = ""
		let size = 0
		for (;;) {
			const chunk =
				reader === undefined
					? null
					: yield* Effect.tryPromise({
							try: () => reader.read(),
							catch: () => "failed" as const,
						}).pipe(Effect.orElseSucceed(() => "failed" as const))
			if (chunk === "failed") {
				return yield* unreadable(name, "it stopped answering before the document ended")
			}
			if (chunk === null || chunk.done) {
				break
			}
			size += chunk.value.byteLength
			if (size > MAX_OPENAPI_DOCUMENT_BYTES) {
				yield* Effect.promise(() => reader?.cancel().catch(() => undefined) ?? Promise.resolve())
				return yield* unreadable(name, `it is more than ${MAX_OPENAPI_DOCUMENT_BYTES} bytes`)
			}
			text += decoder.decode(chunk.value, { stream: true })
		}
		return text + decoder.decode()
	})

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
		const document = remote ? yield* documentText(tool.name, tool.document_url) : tool.document
		const inline = typeof document === "string" ? undefined : canonicalJson(document)
		if (inline !== undefined && inline.length > MAX_OPENAPI_DOCUMENT_BYTES) {
			return yield* reject(
				400,
				`The document of openapi_toolset "${tool.name}" is more than ${MAX_OPENAPI_DOCUMENT_BYTES} characters of JSON.`,
			)
		}
		const { importOpenApi } = yield* Effect.promise(() => import("../OpenApi/OpenApiImport.ts"))
		const read = yield* importOpenApi(document, tool.include).pipe(
			Effect.catchTag("OpenApiImportError", (error) =>
				remote
					? unreadable(tool.name, IMPORT_REASONS[error.reason])
					: reject(
							400,
							`The document of openapi_toolset "${tool.name}" cannot be used: ${error.message}`,
						),
			),
		)
		if (tool.base_url !== undefined) {
			yield* publicBaseUrl(tool.name, tool.base_url)
		}
		const base_url =
			tool.base_url ??
			read.servers.find(
				(server) => isBaseUrl(server) && !server.includes("{") && publicDocumentHost(server),
			)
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
			...(tool.include === undefined ? {} : { include: tool.include }),
			...(tool.base_url === undefined ? {} : { base_url: tool.base_url }),
		}
		const source: OpenApiSource = remote
			? { document_url: tool.document_url, ...chosen }
			: { document_sha256: yield* sha256(inline ?? ""), ...chosen }
		return {
			type: "openapi_toolset",
			name: tool.name,
			base_url,
			source,
			operations: read.operations,
			...(tool.default_config === undefined ? {} : { default_config: tool.default_config }),
			...(tool.configs === undefined ? {} : { configs: tool.configs }),
		} satisfies OpenApiToolset
	})

const supplied = (tool: Extract<OpenApiInput, { readonly operations: ReadonlyArray<unknown> }>) =>
	Effect.gen(function* () {
		yield* publicBaseUrl(tool.name, tool.base_url)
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
			operations.push({ ...typed, input_schema: inputEnvelope(typed) })
		}
		return { ...tool, operations } satisfies OpenApiToolset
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

export const importedTools = (
	tools: ReadonlyArray<AgentToolInput>,
	servers: ReadonlyArray<string>,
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
			return yield* checkedSchemas(
				"operations" in tool ? yield* supplied(tool) : yield* imported(tool),
			)
		}),
	)
