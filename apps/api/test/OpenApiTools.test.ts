import { createHash } from "node:crypto"
import { actionDocument, actions } from "@checkfu/integrations/api"
import { catalog } from "@checkfu/integrations/catalog"
import { validateDefinition } from "@checkfu/integrations/validate"
import { MAX_OPENAPI_DOCUMENT_BYTES, MAX_SELECTED_OPENAPI_DOCUMENT_BYTES } from "@checkfu/sdk/Api"
import type { AgentToolInput } from "@checkfu/sdk/Api"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import type { OpenApiOperation } from "@checkfu/sdk/Schemas"
import type * as Schema from "effect/Schema"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import { vi } from "vitest"
import {
	OpenApiDocumentFetch,
	importedTools,
	previewOpenApiToolset,
} from "../src/Http/OpenApiTools.ts"
import { CustomToolFaults, OpenApiImporter } from "../src/Http/ToolSchemas.ts"
import { buildRequest, customToolFaults, publicDocumentHost, requestOf } from "@checkfu/pi/openapi"
import { importOpenApi } from "../src/OpenApi/OpenApiImport.ts"

const billing = (parameterSchema: Schema.JsonObject = { type: "string" }): Schema.JsonObject => ({
	openapi: "3.1.0",
	info: { title: "Billing", version: "1" },
	servers: [{ url: "https://billing.example.com/v1" }],
	paths: {
		"/invoices/{id}": {
			get: {
				operationId: "getInvoice",
				parameters: [{ name: "id", in: "path", required: true, schema: parameterSchema }],
				responses: { "200": { description: "ok" } },
			},
		},
	},
})

const run = (
	tools: ReadonlyArray<AgentToolInput>,
	send?: typeof fetch,
	fixtures: {
		readonly importer?: typeof importOpenApi
		readonly stored?: Parameters<typeof importedTools>[2]
	} = {},
) =>
	Effect.runPromiseExit(
		importedTools(tools, [], fixtures.stored).pipe(
			Effect.provideService(CustomToolFaults, (checked, taken) =>
				Effect.succeed(customToolFaults(checked, taken)),
			),
			Effect.provideService(OpenApiDocumentFetch, send ?? (async () => Response.json(billing()))),
			Effect.provideService(OpenApiImporter, fixtures.importer ?? importOpenApi),
			Effect.annotateLogs("request_id", "req_test"),
		),
	)

const refusal = async (tools: ReadonlyArray<AgentToolInput>, send?: typeof fetch) => {
	const exit = await run(tools, send)
	if (Exit.isSuccess(exit)) {
		throw new Error("expected a refusal")
	}
	return JSON.stringify(exit.cause)
}

it("imports catalog action projections without contacting their vendors", async () => {
	const send = vi.fn<typeof fetch>(async () => {
		throw new Error("Catalog actions must project inline.")
	})
	const project = (id: string, name: string, settings?: Readonly<Record<string, string>>) => {
		try {
			return actionDocument(id, settings, { action: name })
		} catch {
			return null
		}
	}
	let imported = 0
	for (const { id, apiTools, namedApiActions, configuredApiActions } of catalog) {
		if (apiTools !== true && namedApiActions !== true && configuredApiActions === undefined) {
			continue
		}
		const documents = new Map<string, Schema.JsonObject>()
		if (apiTools === true || namedApiActions === true) {
			for (const { name } of actions(id)) {
				const document = project(id, name)
				if (document !== null) {
					documents.set(name, document)
				}
			}
		}
		if (configuredApiActions !== undefined) {
			const module: unknown = await import(`@checkfu/integrations/services/${id}`)
			if (typeof module !== "object" || module === null || !("default" in module)) {
				throw new Error(`Missing catalog definition for ${id}.`)
			}
			const service = validateDefinition(module.default, { issues: true })
			if (!service.ok || !("surfaces" in service.definition.reference)) {
				throw new Error(`Invalid catalog definition for ${id}.`)
			}
			const api = service.definition.reference.surfaces.api
			for (const { name } of configuredApiActions) {
				const examples = [
					...(api?.actions?.find((action) => action.name === name)?.examples ?? []),
					...(api?.check?.examples?.filter((example) => example.action === name) ?? []),
				]
				let document = null
				for (const { settings } of examples) {
					if (settings !== undefined) {
						document = project(id, name, settings)
						if (document !== null) {
							break
						}
					}
				}
				if (document === null) {
					throw new Error(`${id}.${name} has no working catalog settings example.`)
				}
				documents.set(name, document)
			}
		}
		for (const [name, document] of documents) {
			const result = await run([{ type: "openapi_toolset", name: id, document }], send)
			const tool = Exit.isSuccess(result) ? result.value[0] : undefined
			expect(
				tool?.type === "openapi_toolset" ? tool.operations.map((item) => item.name) : undefined,
				`${id}.${name}`,
			).toEqual([name])
			imported += 1
		}
	}
	expect(imported).toBeGreaterThan(0)
	expect(send).not.toHaveBeenCalled()
})

const fromUrl = (document_url = "https://billing.example.com/openapi.json", name = "billing") =>
	({ type: "openapi_toolset", name, document_url }) satisfies AgentToolInput

const remoteQuery = JSON.stringify({
	openapi: "3.1.0",
	info: { title: "Billing", version: "1" },
	servers: [{ url: "https://billing.example.com/v1" }],
	paths: {
		"/invoices": {
			get: {
				operationId: "list",
				parameters: [{ name: "caf_PARAMETER_", in: "query", schema: { type: "string" } }],
				responses: { "200": { description: "ok" } },
			},
		},
	},
})
const streamedDocument = (chunks: ReadonlyArray<Uint8Array>) =>
	new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const chunk of chunks) {
					controller.enqueue(chunk)
				}
				controller.close()
			},
		}),
	)

describe("importing an openapi_toolset at version create", () => {
	it("rejects approval rules that cannot win for any imported operation", async () => {
		const toolset = { type: "openapi_toolset", name: "billing", document: billing() } as const
		const prefix = {
			match: "prefix",
			name: "get",
			permission_policy: { type: "always_ask" },
		} as const
		expect(Exit.isSuccess(await run([{ ...toolset, configs: [prefix] }]))).toBe(true)
		expect(
			await refusal([
				{
					...toolset,
					configs: [prefix, { name: "getInvoice", permission_policy: { type: "always_allow" } }],
				},
			]),
		).toContain("matches no operation")
	})
	it("compiles a hosted YAML document with the existing credential-free request", async () => {
		const address = "https://billing.example.com/openapi.yaml"
		const send = vi.fn<typeof fetch>(
			async () =>
				new Response(
					`openapi: 3.1.0
info: { title: Billing, version: "1" }
servers: [{ url: https://billing.example.com/v1 }]
paths:
  /invoices:
    get:
      operationId: listInvoices
      responses:
        "200": { description: ok }
`,
					{ headers: { "content-type": "application/yaml" } },
				),
		)
		const exit = await run([fromUrl(address)], send)
		expect(Exit.isSuccess(exit) && exit.value).toEqual([
			expect.objectContaining({
				base_url: "https://billing.example.com/v1",
				source: { document_url: address },
				operations: [expect.objectContaining({ name: "listInvoices", method: "get" })],
			}),
		])
		expect(send).toHaveBeenCalledExactlyOnceWith(
			address,
			expect.objectContaining({ redirect: "manual" }),
		)
		const headers = new Headers(send.mock.calls[0]?.[1]?.headers)
		expect(headers.get("authorization")).toBeNull()
		expect(headers.get("accept")).toContain("application/yaml")
	})

	it("labels each operation's effect by method, and lets the document or caller only tighten it", async () => {
		const responses = { "200": { description: "ok" } }
		const document = {
			openapi: "3.1.0",
			info: { title: "Billing", version: "1" },
			servers: [{ url: "https://billing.example.com/v1" }],
			paths: {
				"/invoices": {
					get: { operationId: "listInvoices", responses },
					post: { operationId: "createInvoice", "x-openai-isConsequential": false, responses },
					delete: { operationId: "purgeInvoices", responses },
				},
				"/exports": {
					get: { operationId: "startExport", "x-openai-isConsequential": true, responses },
				},
			},
		}
		const exit = await run([{ type: "openapi_toolset", name: "billing", document }])
		if (!Exit.isSuccess(exit) || exit.value[0]?.type !== "openapi_toolset") {
			return expect.unreachable(JSON.stringify(exit))
		}
		const [imported] = exit.value
		expect(
			Object.fromEntries(imported.operations.map(({ name, effect }) => [name, effect])),
		).toEqual({
			listInvoices: "read",
			createInvoice: "write",
			purgeInvoices: "destructive",
			startExport: "write",
		})
		const relabelled = await run([
			{
				...imported,
				operations: imported.operations.map(({ effect: _, ...operation }) =>
					operation.name === "startExport" ? operation : { ...operation, effect: "read" as const },
				),
			},
		])
		const { source: _, ...resupplied } = imported
		expect(Exit.isSuccess(relabelled) && relabelled.value).toEqual([
			{
				...resupplied,
				operations: imported.operations.map((operation) =>
					operation.name === "startExport" ? { ...operation, effect: "read" } : operation,
				),
			},
		])
	})

	it("saves the reviewed operations even if the remote document changes before saving", async () => {
		const input = {
			type: "openapi_toolset",
			name: "billing",
			document_url: "https://billing.example.com/openapi.json",
			include: { operations: ["getInvoice"] },
		}
		const send = vi
			.fn<typeof fetch>()
			.mockImplementationOnce(async () => Response.json(billing()))
			.mockImplementationOnce(async () => Response.json(billing({ type: "integer" })))
		const preview = () =>
			Effect.runPromise(
				previewOpenApiToolset(input).pipe(
					Effect.provideService(OpenApiDocumentFetch, send),
					Effect.provideService(OpenApiImporter, importOpenApi),
					Effect.provideService(CustomToolFaults, (tools, taken) =>
						Effect.succeed(customToolFaults(tools, taken)),
					),
				),
			)
		const first = await preview()
		if (!first.ok) {
			throw new Error(first.message)
		}
		const { source: _source, ...reviewed } = first.toolset
		const saved = await run([reviewed], send)
		expect(saved).toEqual(Exit.succeed([reviewed]))
		expect(send).toHaveBeenCalledOnce()
		const latest = await preview()
		if (!latest.ok) {
			throw new Error(latest.message)
		}
		expect(send).toHaveBeenCalledTimes(2)
		expect(
			send.mock.calls.every(
				([, init]) =>
					init?.headers !== undefined &&
					new Headers(init.headers).get("authorization") === null &&
					init.redirect === "manual",
			),
		).toBe(true)
		expect(latest.toolset.operations[0]?.input_schema).not.toEqual(
			reviewed.operations[0]?.input_schema,
		)
	})

	it("records where the operations came from", async () => {
		const document = billing()
		const exit = await run([
			{ type: "openapi_toolset", name: "inline", document },
			fromUrl(undefined, "remote"),
		])
		expect(
			Exit.isSuccess(exit) && exit.value.map((tool) => "source" in tool && tool.source),
		).toEqual([
			{ document_sha256: createHash("sha256").update(canonicalJson(document)).digest("hex") },
			{ document_url: "https://billing.example.com/openapi.json" },
		])
	})

	it("keeps the preferred request media coupled to its schema through Agent compilation", async () => {
		const body = { title: "雪" }
		const document = {
			openapi: "3.1.0",
			info: { title: "Billing", version: "1" },
			servers: [{ url: "https://billing.example.com/v1" }],
			paths: {
				"/invoices": {
					post: {
						operationId: "createInvoice",
						requestBody: {
							required: true,
							content: {
								"application/vnd.catalog+json;version=2": { schema: { type: "number" } },
								'Application/JSON; profile="Release;Case"': {
									schema: {
										type: "object",
										properties: { title: { type: "string" } },
										required: ["title"],
									},
								},
							},
						},
						responses: { "200": { description: "ok" } },
					},
				},
			},
		}
		const input = [{ type: "openapi_toolset", name: "billing", document }] as const
		const result = await run(input)
		if (Exit.isFailure(result)) {
			throw new Error("The Agent toolset did not compile.", { cause: result.cause })
		}
		const [compiled] = result.value
		const operation = compiled?.type === "openapi_toolset" ? compiled.operations[0] : undefined
		if (operation === undefined) {
			throw new Error("The Agent toolset has no operation.")
		}
		expect(await run(input)).toEqual(result)
		expect(operation.body).toEqual({
			content_type: 'application/json;profile="Release;Case"',
			required: true,
		})
		expect(operation.input_schema).toMatchObject({
			properties: { body: { type: "object", required: ["title"] } },
		})
		const origin = "https://billing.example.com/v1"
		const imported = requestOf(
			await Effect.runPromise(buildRequest(operation, { body }, origin)),
			[],
		)
		const bare = requestOf(
			await Effect.runPromise(
				buildRequest(
					{
						...operation,
						body: { content_type: "application/json", required: true },
					},
					{ body },
					origin,
				),
			),
			[],
		)
		expect(imported.headers.get("content-type")).toBe('application/json;profile="Release;Case"')
		expect(bare.headers.get("content-type")).toBe("application/json")
		expect(new Uint8Array(await imported.arrayBuffer())).toEqual(
			new Uint8Array(await bare.arrayBuffer()),
		)
	})

	it("refuses an operation whose schema cannot be checked, and says how to leave it out", async () => {
		const message = await refusal([
			{
				type: "openapi_toolset",
				name: "billing",
				document: billing({ type: "string", pattern: "(?i)inv" }),
			},
		])
		expect(message).toContain(String.raw`Operation \"getInvoice\"`)
		expect(message).toContain("include")
	})

	it("rebuilds a supplied operation's input schema from its parameters and body", async () => {
		const exit = await run([
			{
				type: "openapi_toolset",
				name: "billing",
				base_url: "https://billing.example.com/v1",
				operations: [
					{
						name: "getInvoice",
						description: "",
						method: "get",
						path: "/invoices/{id}",
						parameters: [
							{ name: "id", in: "path", required: true, style: "simple", explode: false },
						],
						input_schema: {
							type: "object",
							properties: {
								path: { type: "object", properties: { id: { type: "string", minLength: 3 } } },
								smuggled: { type: "string" },
							},
						},
					},
				],
			},
		])
		expect(Exit.isSuccess(exit) && exit.value[0]).toMatchObject({
			operations: [
				{
					input_schema: {
						type: "object",
						properties: {
							path: {
								type: "object",
								properties: { id: { type: "string", minLength: 3 } },
								required: ["id"],
								additionalProperties: false,
							},
						},
						required: ["path"],
						additionalProperties: false,
					},
				},
			],
		})
		expect(JSON.stringify(Exit.isSuccess(exit) && exit.value)).not.toContain("smuggled")
	})

	it("refuses supplied operations that need a credential header or put a body on a GET", async () => {
		const operation: OpenApiOperation = {
			name: "getInvoice",
			description: "",
			method: "get",
			path: "/invoices",
			parameters: [],
			input_schema: { type: "object" },
		}
		const supplied = (overrides: Partial<OpenApiOperation>): AgentToolInput => ({
			type: "openapi_toolset",
			name: "billing",
			base_url: "https://billing.example.com/v1",
			operations: [{ ...operation, ...overrides }],
		})
		expect(
			await refusal([
				supplied({
					parameters: [
						{
							name: "Authorization",
							in: "header",
							required: true,
							style: "simple",
							explode: false,
						},
					],
				}),
			]),
		).toContain("set by the connection")
		expect(
			await refusal([supplied({ body: { content_type: "application/json", required: false } })]),
		).toContain("cannot carry a body")
		await expect(refusal([supplied({ path: "/invoices//latest" })])).resolves.toContain(
			"invalid segment",
		)
	})

	it("calls an API only on a public host, whether base_url is given or read from the document", async () => {
		expect(
			await refusal([
				{
					type: "openapi_toolset",
					name: "billing",
					base_url: "https://10.0.0.5/v1",
					document: billing(),
				},
			]),
		).toContain("public internet host")
		expect(
			await refusal([
				{
					type: "openapi_toolset",
					name: "billing",
					base_url: "https://metadata.google.internal/v1",
					operations: [
						{
							name: "getInvoice",
							description: "",
							method: "get",
							path: "/invoices",
							parameters: [],
						},
					],
				},
			]),
		).toContain("public internet host")
		const internal: Schema.JsonObject = {
			openapi: "3.1.0",
			info: { title: "Billing", version: "1" },
			servers: [{ url: "https://billing.internal/v1" }],
			paths: { "/invoices": { get: { responses: { "200": { description: "ok" } } } } },
		}
		expect(
			await refusal([{ type: "openapi_toolset", name: "billing", document: internal }]),
		).toContain("needs a base_url")
	})

	it("reads a document only from a public host", async () => {
		for (const url of [
			"https://127.0.0.1/openapi.json",
			"https://[::1]/openapi.json",
			"https://localhost/openapi.json",
			"https://api.localhost/openapi.json",
			"https://billing.internal/openapi.json",
			"https://printer.local/openapi.json",
			"https://metadata.google.internal/openapi.json",
			"https://intranet/openapi.json",
		]) {
			expect(publicDocumentHost(url), url).toBe(false)
		}
		expect(publicDocumentHost("https://billing.example.com/openapi.json")).toBe(true)
		let asked = false
		const message = await refusal(
			[fromUrl("https://169.254.169.254/latest/openapi.json")],
			async () => {
				asked = true
				return Response.json(billing())
			},
		)
		expect(asked).toBe(false)
		expect(message).toContain("public internet name")
	})

	it("answers a short reason without echoing what the host sent", async () => {
		const redirect = await refusal(
			[fromUrl()],
			async () =>
				new Response(null, {
					status: 302,
					headers: { location: "https://evil.example/secret-path" },
				}),
		)
		expect(redirect).not.toContain("secret-path")
		expect(redirect).toContain("redirects")
		const remoteRef = await refusal([fromUrl()], async () =>
			Response.json({
				openapi: "3.1.0",
				info: { title: "Billing", version: "1" },
				servers: [{ url: "https://billing.example.com/v1" }],
				paths: {
					"/a": { get: { responses: {}, parameters: [{ $ref: "https://evil.example/leak" }] } },
				},
			}),
		)
		expect(remoteRef).not.toContain("evil.example")
		expect(remoteRef).toContain("refers to other documents")
	})

	it("turns a connection lost mid-document into a refusal, not a defect", async () => {
		const exit = await run(
			[fromUrl()],
			async () =>
				new Response(
					new ReadableStream({
						start: (controller) => {
							controller.enqueue(new TextEncoder().encode('{"openapi":'))
							controller.error(new Error("reset"))
						},
					}),
				),
		)
		expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain(
			"stopped answering before the document ended",
		)
		expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("Fail")
	})

	it.each([
		{ parameter: "café", bytes: [0xc3, 0xa9] },
		{ parameter: "caf�", bytes: [0xef, 0xbf, 0xbd] },
	])("preserves the split UTF-8 query parameter $parameter", async ({ parameter, bytes }) => {
		const encoder = new TextEncoder()
		const [prefix = "", suffix = ""] = remoteQuery.split("_PARAMETER_")
		const response = streamedDocument([
			encoder.encode(prefix),
			...bytes.map((byte) => Uint8Array.of(byte)),
			encoder.encode(suffix),
		])
		const documentUrl = "https://billing.example.com/v2/openapi.json"
		const importer = vi.fn(importOpenApi)
		const send = vi.fn(async () => response)
		const imported = await run([fromUrl(documentUrl)], send, { importer })
		expect(importer).toHaveBeenCalledOnce()
		const [compiled] = Exit.isSuccess(imported) ? imported.value : []
		if (compiled?.type !== "openapi_toolset") {
			throw new Error("Expected a compiled OpenAPI toolset.")
		}
		expect(compiled).toMatchObject({
			source: { document_url: documentUrl },
			operations: [{ name: "list", parameters: [{ name: parameter, in: "query" }] }],
		})
		const stored = await run([compiled], send, { importer, stored: [compiled] })
		expect(stored).toEqual(imported)
		expect(send).toHaveBeenCalledOnce()
		expect(importer).toHaveBeenCalledOnce()
	})

	it("imports an explicitly selected operation from a larger remote document", async () => {
		const url = "https://billing.example.com/v2/openapi.json"
		const source = Object.assign({ "x-padding": "a".repeat(MAX_OPENAPI_DOCUMENT_BYTES) }, billing())
		const load = async () => Response.json(source)
		const tool = fromUrl(url)
		expect(await refusal([tool], load)).toContain(
			`it is more than ${MAX_OPENAPI_DOCUMENT_BYTES} bytes`,
		)
		const include = { operations: ["getInvoice"] }
		const selected = await run([{ ...tool, include }], load)
		expect(selected).toMatchObject({
			_tag: "Success",
			value: [
				{
					source: { document_url: url, include },
					operations: [{ name: "getInvoice" }],
				},
			],
		})
		expect(await refusal([{ ...tool, include: { operations: [], tags: [] } }], load)).toContain(
			`it is more than ${MAX_OPENAPI_DOCUMENT_BYTES} bytes`,
		)
		const oversized = streamedDocument([new Uint8Array(MAX_SELECTED_OPENAPI_DOCUMENT_BYTES + 1)])
		const importer = vi.fn(importOpenApi)
		expect(await run([{ ...tool, include }], async () => oversized, { importer })).toMatchObject({
			_tag: "Failure",
			cause: expect.objectContaining({
				reasons: [
					expect.objectContaining({
						error: expect.objectContaining({
							error: expect.objectContaining({
								message: expect.stringContaining(
									`it is more than ${MAX_SELECTED_OPENAPI_DOCUMENT_BYTES} bytes`,
								),
							}),
						}),
					}),
				],
			}),
		})
		expect(importer).not.toHaveBeenCalled()
		expect(oversized.body?.locked).toBe(false)
	})

	it.each(["illegal byte in a parameter", "incomplete final character", "oversized first chunk"])(
		"refuses a remote document with an %s before importing it",
		async (kind) => {
			const encoder = new TextEncoder()
			const [prefix = "", suffix = ""] = remoteQuery.split("_PARAMETER_")
			const bytes =
				kind === "illegal byte in a parameter"
					? [encoder.encode(prefix), Uint8Array.of(0xff), encoder.encode(suffix)]
					: kind === "incomplete final character"
						? [encoder.encode(remoteQuery.replace("_PARAMETER_", "é")), Uint8Array.of(0xc3)]
						: [new Uint8Array(MAX_OPENAPI_DOCUMENT_BYTES + 1).fill(0xff)]
			const response = streamedDocument(bytes)
			const importer = vi.fn(importOpenApi)
			const exit = await run(
				[fromUrl("https://billing.example.com/private/openapi.json")],
				async () => response,
				{ importer },
			)
			const reason =
				kind === "oversized first chunk"
					? `it is more than ${MAX_OPENAPI_DOCUMENT_BYTES} bytes. Select one or more operations or tags with include to import a larger document`
					: "it is not valid UTF-8"
			expect(Option.getOrUndefined(Exit.findErrorOption(exit))).toMatchObject({
				error: {
					type: "invalid_request_error",
					message: `The document of openapi_toolset "billing" could not be read from its document_url: ${reason}.`,
				},
			})
			expect(importer).not.toHaveBeenCalled()
			expect(response.body?.locked).toBe(false)
		},
	)
})

describe("diagnosing omitted OpenAPI operations", () => {
	const getInvoice = {
		operationId: "getInvoice",
		tags: ["billing"],
		responses: { "200": { description: "ok" } },
	}
	const csv = (name: string) => ({
		post: {
			operationId: name,
			requestBody: { required: true, content: { "text/csv": { schema: { type: "string" } } } },
			responses: { "204": { description: "ok" } },
		},
	})
	const document = (paths: Schema.JsonObject) => ({
		openapi: "3.1.0",
		info: { title: "Billing", version: "1" },
		servers: [{ url: "https://billing.example.com/v1" }],
		paths,
	})
	const mixed = document({ "/invoices": { get: getInvoice }, "/uploadCsv": csv("upload-csv") })
	const inline = (source: Schema.JsonObject, include?: ReadonlyArray<string>): AgentToolInput => ({
		type: "openapi_toolset",
		name: "billing",
		document: source,
		...(include === undefined ? {} : { include: { operations: include } }),
	})

	it.each(["3.0.3", "3.1.0"])(
		"only pins implicit operations that serve the chosen base in OpenAPI %s",
		async (openapi) => {
			const base = "https://billing.example.com/v1"
			const v2 = "https://billing.example.com/reports/v2"
			const v3 = "https://billing.example.com/reports/v3"
			const get = (operationId: string) => ({ ...getInvoice, operationId })
			const source = {
				...document({
					"/root": { get: get("root") },
					"/monthly": { servers: [{ url: v2 }], get: get("monthly") },
					"/annual": {
						servers: [{ url: base }],
						get: { ...get("annual"), servers: [{ url: v3 }] },
					},
					"/override": {
						servers: [{ url: v2 }],
						get: { ...get("override"), servers: [{ url: `${base}/` }] },
					},
					"/alternative": {
						get: {
							...get("alternative"),
							servers: [{ url: v2 }, { url: "https://BILLING.example.com:443/v1/" }],
						},
					},
					"/variable": {
						get: { ...get("variable"), servers: [{ url: `${base}/{region}` }] },
					},
					"/empty-path": { servers: [], get: get("emptyPath") },
					"/empty-operation": {
						servers: [{ url: base }],
						get: { ...get("emptyOperation"), servers: [] },
					},
					"/prefix": {
						get: { ...get("prefix"), servers: [{ url: "https://billing.example.com/v10" }] },
					},
				}),
				openapi,
				servers: [{ url: base }, { url: v2 }],
			}
			const urls = async (tool: AgentToolInput) => {
				const exit = await run([tool])
				const compiled = Exit.isSuccess(exit) ? exit.value[0] : undefined
				if (compiled?.type !== "openapi_toolset") {
					throw new Error("Expected a compiled OpenAPI toolset.")
				}
				return Promise.all(
					compiled.operations.map(async (operation) => ({
						name: operation.name,
						url: (await Effect.runPromise(buildRequest(operation, {}, compiled.base_url))).url,
					})),
				)
			}
			expect(await urls(inline(source))).toEqual([
				{ name: "root", url: `${base}/root` },
				{ name: "override", url: `${base}/override` },
				{ name: "alternative", url: `${base}/alternative` },
			])
			expect(await urls(inline(source, ["monthly", "override"]))).toEqual([
				{ name: "override", url: `${base}/override` },
			])
			const staging = "https://staging.example.com/api"
			expect(
				await urls({
					type: "openapi_toolset",
					name: "billing",
					document: source,
					base_url: staging,
					include: { operations: ["root", "monthly", "annual"] },
				}),
			).toEqual([
				{ name: "root", url: `${staging}/root` },
				{ name: "monthly", url: `${staging}/monthly` },
				{ name: "annual", url: `${staging}/annual` },
			])
			const detail = await refusal([inline(source, ["monthly"])])
			expect(detail).toContain("GET /monthly")
			expect(detail).toContain("Supply an explicit base_url")
			expect(detail).not.toContain(v2)
			const redacted = await refusal(
				[
					{
						type: "openapi_toolset",
						name: "billing",
						document_url: "https://billing.example.com/api.json",
						include: { operations: ["monthly"] },
					},
				],
				async () => Response.json(source),
			)
			expect(redacted).toContain("offers no operation an agent can call")
			expect(redacted).not.toContain("/monthly")
			expect(redacted).not.toContain(v2)
		},
	)

	it("checks server declarations on local Path Item references", async () => {
		const base = "https://billing.example.com/v1"
		const reports = [{ url: "https://billing.example.com/reports" }]
		const ref = (name: string) => ({ $ref: `#/components/pathItems/${name}` })
		const result = await run([
			inline({
				...document({
					"/outer": { ...ref("plain"), servers: reports },
					"/middle": ref("forwarded"),
					"/conflict": { ...ref("different"), servers: [{ url: base }] },
					"/same": { ...ref("same"), servers: [{ url: `${base}/` }] },
					"/override": { ...ref("overridden"), servers: reports },
				}),
				components: {
					pathItems: {
						plain: { get: { ...getInvoice, operationId: "outer" } },
						forwarded: { ...ref("terminal"), servers: reports },
						terminal: { get: { ...getInvoice, operationId: "middle" } },
						different: { servers: reports, get: { ...getInvoice, operationId: "conflict" } },
						same: { servers: [{ url: base }], get: { ...getInvoice, operationId: "same" } },
						overridden: {
							servers: [{ url: "https://billing.example.com/elsewhere" }],
							get: { ...getInvoice, operationId: "override", servers: [{ url: base }] },
						},
					},
				},
			}),
		])
		expect(Exit.isSuccess(result) && result.value[0]).toMatchObject({
			base_url: base,
			operations: [
				{ name: "same", path: "/same" },
				{ name: "override", path: "/override" },
			],
		})
	})

	it("distinguishes a deliberate selection from a skipped operation in an inline document", async () => {
		const callable = await run([inline(mixed)])
		const selected = await run([inline(mixed, ["getInvoice"])])
		expect(Exit.isSuccess(callable) && callable.value[0]).toMatchObject({
			operations: [{ name: "getInvoice" }],
		})
		expect(Exit.isSuccess(selected) && selected.value[0]).toMatchObject({
			source: { include: { operations: ["getInvoice"] } },
			operations: [{ name: "getInvoice" }],
		})
		const withTag = await run([
			{
				type: "openapi_toolset",
				name: "billing",
				document: mixed,
				include: { operations: ["upload_csv"], tags: ["billing"] },
			},
		])
		expect(Exit.isSuccess(withTag) && withTag.value[0]).toMatchObject({
			operations: [{ name: "getInvoice" }],
		})

		await expect(refusal([inline(mixed, ["upload_csv"])])).resolves.toContain(
			"POST /uploadCsv: The request body is not JSON.",
		)
		await expect(refusal([inline(mixed, ["unknown"])])).resolves.not.toContain("POST /uploadCsv")
	})

	it("limits inline refusal details and omits the remote document details", async () => {
		const bulk = document(
			Object.fromEntries(
				Array.from({ length: 101 }, (_, index) => [`/upload-${index}`, csv(`upload${index}`)]),
			),
		)
		const detailed = await refusal([inline(bulk)])
		expect(detailed.match(/POST \/upload-/gu)).toHaveLength(3)
		expect(detailed).not.toContain("POST /upload-100")
		let fetches = 0
		const body = await refusal(
			[
				{
					type: "openapi_toolset",
					name: "billing",
					document_url: "https://billing.example.com/api.json",
					include: { operations: ["upload_csv"] },
				},
			],
			async () => {
				fetches += 1
				return Response.json(mixed)
			},
		)
		expect(fetches).toBe(1)
		expect(body).toContain("among those include chooses")
		expect(body).not.toContain("/uploadCsv")
		expect(body).not.toContain("The request body is not JSON.")
	})
})
