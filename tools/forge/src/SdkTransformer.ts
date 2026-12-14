import type { Forge } from "@cloudflare/forge"
import { file, module } from "@cloudflare/forge/ts"
import { generatePromiseTypes } from "./PromiseTypes.ts"
import { generateResponseDefaultsFile } from "./ResponseDefaults.ts"
import { buildSurfaceCatalog, cleanGeneratedHeader } from "./SurfaceCatalog.ts"
import type {
	GeneratedFile,
	SurfaceGroupNode,
	SurfaceOperation,
	SurfaceParam,
} from "./SurfaceCatalog.ts"

const RESERVED_ARG_NAMES = new Set(["params", "body", "query", "options", "pathParams", "key"])

const safeParamArgName = (param: SurfaceParam): string =>
	RESERVED_ARG_NAMES.has(param.camelName) ? `${param.camelName}Param` : param.camelName

const nestedOwner = (op: SurfaceOperation) => {
	const [owner, child] = op.pathParams
	if (
		op.pathParams.length !== 2 ||
		owner === undefined ||
		child === undefined ||
		op.queryParams.length !== 0 ||
		op.requiresIdempotencyKey ||
		!(
			op.operationId.startsWith("sessions.resources.") ||
			op.operationId.startsWith("vaults.credentials.") ||
			op.operationId.startsWith("memoryStores.memories.")
		)
	) {
		return undefined
	}
	return { owner, child }
}

const formatJsDocComment = (text: string): string =>
	text
		.replaceAll("*/", String.raw`*\/`)
		.replaceAll(/\s+/g, " ")
		.trim()

const collectGroupsBottomUp = (node: SurfaceGroupNode, out: Array<SurfaceGroupNode>): void => {
	for (const child of node.children) {
		collectGroupsBottomUp(child, out)
	}
	if (node.path.length > 0) {
		out.push(node)
	}
}

const effectClassName = (node: SurfaceGroupNode): string => `Effect${node.pascalPath}Resource`
const promiseClassName = (node: SurfaceGroupNode): string => `${node.pascalPath}Resource`

const fetchFlags = {
	stream: 1,
	supportsIdempotencyKey: 2,
	requiresIdempotencyKey: 4,
	hasBody: 8,
	bodyRequired: 16,
	noContent: 32,
} as const

const routeExportName = (operationId: string): string =>
	operationId
		.split(".")
		.map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
		.join("")

// One string per operation, and no table of them: a bundle holds only the routes its code names.
const generateFetchRoutesFile = (operations: ReadonlyArray<SurfaceOperation>): GeneratedFile => {
	const out = file("FetchRoutes.ts")
	const SdkFetchRoute = module("FetchBindings.ts").ident("SdkFetchRoute").ty()
	const names = operations.map((op) => routeExportName(op.operationId))
	const repeated = names.find((name, index) => names.indexOf(name) !== index)
	if (repeated !== undefined) {
		throw new Error(`Two operations share the route export ${repeated}.`)
	}
	for (const op of operations) {
		const flags =
			(op.kind === "sse" ? fetchFlags.stream : 0) |
			(op.supportsIdempotencyKey ? fetchFlags.supportsIdempotencyKey : 0) |
			(op.requiresIdempotencyKey ? fetchFlags.requiresIdempotencyKey : 0) |
			(op.hasBody ? fetchFlags.hasBody : 0) |
			(op.bodyRequired ? fetchFlags.bodyRequired : 0) |
			(op.noContent ? fetchFlags.noContent : 0)
		const fields = [
			op.operationId,
			op.httpMethod,
			op.path,
			String(flags),
			...op.queryParams.map(({ wireName, required }) => (required ? `${wireName}!` : wireName)),
		]
		if (fields.some((field) => field.includes(" ") || field.slice(0, -1).includes("!"))) {
			throw new Error(`${op.operationId} has a route field the compact form cannot hold.`)
		}
		out(
			"export const ",
			routeExportName(op.operationId),
			" = ",
			JSON.stringify(fields.join(" ")),
			" as ",
			SdkFetchRoute,
			"<",
			JSON.stringify(op.operationId),
			">",
		)
	}
	return { path: "FetchRoutes.ts", content: cleanGeneratedHeader(out.content) }
}

const emitFetchRouteTypes = (out: ReturnType<typeof file>): void => {
	out("export const SdkFetchFlags = ", JSON.stringify(fetchFlags), " as const")
	out("declare const routeOperation: unique symbol")
	out(
		"/** `<operation id> <method> <path> <flags> <query names>`, a required query name ending in `!`. */",
	)
	out("export type SdkFetchRoute<Id extends string = string> = string & {")
	out.indent(() => {
		out("readonly [routeOperation]?: Id")
	})
	out("}")
	out()
}

const generateOperationBindingsFile = (
	operations: ReadonlyArray<SurfaceOperation>,
): GeneratedFile => {
	const out = file("OperationBindings.ts")

	out('export type SdkOperationKind = "unary" | "paginated" | "sse"')
	out('export type SdkRetrySafety = "idempotent" | "pre-commit-only" | "idempotency-key-gated"')
	out()
	out("export interface SdkOperationBinding {")
	out.indent(() => {
		out("readonly operationId: string")
		out("readonly apiGroup: string")
		out("readonly apiEndpoint: string")
		out("readonly member: string")
		out("readonly cliCommand: string")
		out("readonly httpMethod: string")
		out("readonly path: string")
		out("readonly pathParams: ReadonlyArray<string>")
		out("readonly queryParams: ReadonlyArray<string>")
		out("readonly requiredQueryParams: ReadonlyArray<string>")
		out("readonly kind: SdkOperationKind")
		out("readonly retrySafety: SdkRetrySafety")
		out("readonly supportsIdempotencyKey: boolean")
		out("readonly requiresIdempotencyKey: boolean")
		out("readonly hasBody: boolean")
		out("readonly bodyRequired: boolean")
		out("readonly noContent?: true")
	})
	out("}")
	out()
	out(
		'type FetchOperationBinding = Omit<SdkOperationBinding, "apiGroup" | "apiEndpoint" | "member" | "cliCommand" | "retrySafety">',
	)
	out()
	// Keep request metadata shared so the browser can omit CLI and retry metadata.
	out("export const SDK_FETCH_BINDINGS = [")
	out.indent(() => {
		for (const op of operations) {
			out("{")
			out.indent(() => {
				out("operationId: ", JSON.stringify(op.operationId), ",")
				out("httpMethod: ", JSON.stringify(op.httpMethod), ",")
				out("path: ", JSON.stringify(op.path), ",")
				out("pathParams: ", JSON.stringify(op.pathParams.map((param) => param.wireName)), ",")
				out("queryParams: ", JSON.stringify(op.queryParams.map((param) => param.wireName)), ",")
				out(
					"requiredQueryParams: ",
					JSON.stringify(
						op.queryParams.filter((param) => param.required).map((param) => param.wireName),
					),
					",",
				)
				out("kind: ", JSON.stringify(op.kind), ",")
				out("supportsIdempotencyKey: ", op.supportsIdempotencyKey, ",")
				out("requiresIdempotencyKey: ", op.requiresIdempotencyKey, ",")
				out("hasBody: ", op.hasBody, ",")
				out("bodyRequired: ", op.bodyRequired, ",")
				if (op.noContent) {
					out("noContent: true,")
				}
			})
			out("},")
		}
	})
	out("] as const satisfies ReadonlyArray<FetchOperationBinding>")

	out()
	out("export const SDK_OPERATION_BINDINGS = [")
	out.indent(() => {
		for (const [index, op] of operations.entries()) {
			out("{")
			out.indent(() => {
				out(`...SDK_FETCH_BINDINGS[${index}],`)
				out("apiGroup: ", JSON.stringify(op.apiGroup), ",")
				out("apiEndpoint: ", JSON.stringify(op.apiEndpoint), ",")
				out(`member: SDK_FETCH_BINDINGS[${index}].operationId,`)
				out("cliCommand: ", JSON.stringify(op.cliCommand), ",")
				out("retrySafety: ", JSON.stringify(op.retrySafety), ",")
			})
			out("},")
		}
	})
	out("] as const satisfies ReadonlyArray<SdkOperationBinding>")

	return {
		path: "OperationBindings.ts",
		content: cleanGeneratedHeader(out.content),
	}
}

const generateResourcesFile = (
	root: SurfaceGroupNode,
	operations: ReadonlyArray<SurfaceOperation>,
): GeneratedFile => {
	const effectMod = module("effect/Effect")
	const streamMod = module("effect/Stream")
	const errorsMod = module("../Errors.ts")
	const runtimeMod = module("../Runtime.ts")
	const SessionEvent = module("../Api.ts").ident("SessionEvent").ty()
	const SessionStreamEvent = module("../Api.ts").ident("SessionStreamEvent").ty()

	const EffectType = effectMod.ident("Effect").ty()
	const EffectFlatMap = effectMod.ident("flatMap").as("EffectFlatMap")
	const StreamType = streamMod.ident("Stream").ty()
	const StreamSuspend = streamMod.ident("suspend").as("StreamSuspend")

	const CheckfuSdkError = errorsMod.ident("CheckfuSdkError").ty()

	const AnyRequestOptions = runtimeMod.ident("AnyRequestOptions").ty()
	const AnySessionEventsStreamOptions = runtimeMod.ident("AnySessionEventsStreamOptions").ty()
	const EffectSdkRuntime = runtimeMod.ident("EffectSdkRuntime").ty()
	const EndpointJsonSuccess = runtimeMod.ident("EndpointJsonSuccess").ty()
	const EndpointJsonBody = runtimeMod.ident("EndpointJsonBody").ty()
	const EndpointParams = runtimeMod.ident("EndpointParams").ty()
	const PathParam = runtimeMod.ident("PathParam").ty()
	const EndpointQuery = runtimeMod.ident("EndpointQuery").ty()
	const EndpointSseEvent = runtimeMod.ident("EndpointSseEvent").ty()
	const EndpointSuccess = runtimeMod.ident("EndpointSuccess").ty()
	const ItemOf = runtimeMod.ident("ItemOf").ty()
	const OperationShape = runtimeMod.ident("OperationShape").ty()
	const RelaxOptionalProps = runtimeMod.ident("RelaxOptionalProps").ty()
	const RequestOptions = runtimeMod.ident("RequestOptions").ty()
	const SessionEventsStreamOptions = runtimeMod.ident("SessionEventsStreamOptions").ty()
	const SessionEventsStreamParams = runtimeMod.ident("StreamSessionEventsParams").ty()
	const WithResponse = runtimeMod.ident("WithResponse").ty()
	const WithResponseRequestOptions = runtimeMod.ident("WithResponseRequestOptions").ty()

	const decodeEndpointParams = runtimeMod.ident("decodeEndpointParams")
	const requestPayload = runtimeMod.ident("requestPayload")
	const RequestBody = runtimeMod.ident("RequestBody").ty()
	const executeEndpointSseEffect = runtimeMod.ident("executeEndpointSseEffect")
	const executePaginatedPagesEffect = runtimeMod.ident("executePaginatedPagesEffect")
	const executePaginatedStreamEffect = runtimeMod.ident("executePaginatedStreamEffect")
	const executeWithRetries = runtimeMod.ident("executeWithRetries")
	const decodeResponse = module("effect/http-api/HttpApiClient").ident("decodeResponse")
	const CheckfuApi = module("../Api.ts").ident("CheckfuApi")
	const forbidIdempotencyKey = runtimeMod.ident("forbidIdempotencyKey")
	const snapshotRequestOptions = runtimeMod.ident("snapshotRequestOptions")
	const resolveCallIdempotencyKey = runtimeMod.ident("resolveCallIdempotencyKey")
	const resolveRequiredIdempotencyKey = runtimeMod.ident("resolveRequiredIdempotencyKey")
	const unwrapResponse = runtimeMod.ident("unwrapResponse")
	const withResolvedIdempotencyKey = runtimeMod.ident("withResolvedIdempotencyKey")

	const out = file("Resources.ts")

	out(
		"const snapshotPaginationQuery = <Query extends object>(query: Query | undefined): Query | undefined => {",
	)
	out.indent(() => {
		out("if (query === undefined) {")
		out.indent(() => out("return undefined"))
		out("}")
		out("const snapshot = { ...query }")
		out("for (const [key, value] of Object.entries(snapshot)) {")
		out.indent(() => {
			out("if (Array.isArray(value)) {")
			out.indent(() => {
				out("const array: ReadonlyArray<unknown> = value")
				out("Object.assign(snapshot, { [key]: array.slice() })")
			})
			out("}")
		})
		out("}")
		out("return snapshot")
	})
	out("}")
	out()

	out("export interface CheckfuOperations {")
	out.indent(() => {
		for (const op of operations) {
			const g = JSON.stringify(op.apiGroup)
			const e = JSON.stringify(op.apiEndpoint)
			out("readonly ", JSON.stringify(op.operationId), ": ", OperationShape, "<")
			out.indent(() => {
				out(EndpointParams, "<", g, ", ", e, ">,")
				if (op.kind === "sse") {
					if (op.operationId === "sessions.events.stream") {
						out(SessionEventsStreamParams, ",")
					} else if (op.sse?.cursorParam !== undefined) {
						out(
							"Omit<",
							EndpointQuery,
							"<",
							g,
							", ",
							e,
							">, ",
							JSON.stringify(op.sse.cursorParam),
							"> & { readonly ",
							JSON.stringify(op.sse.cursorParam),
							"?: ",
							op.sse.cursorType,
							" | undefined },",
						)
					} else if (op.queryParams.length > 0) {
						out(RelaxOptionalProps, "<", EndpointQuery, "<", g, ", ", e, ">>,")
					} else {
						out("never,")
					}
					out("never,")
					out(EndpointSseEvent, "<", g, ", ", e, ">")
				} else {
					if (op.queryParams.length > 0) {
						out(RelaxOptionalProps, "<", EndpointQuery, "<", g, ", ", e, ">>,")
					} else {
						out(EndpointQuery, "<", g, ", ", e, ">,")
					}
					out(RequestBody, "<", g, ", ", e, ">,")
					out(EndpointSuccess, "<", g, ", ", e, ">,")
					out(EndpointJsonSuccess, "<", g, ", ", e, ">,")
					out(EndpointJsonBody, "<", g, ", ", e, ">")
				}
			})
			out(">")
		}
	})
	out("}")
	out()
	out("export type CheckfuOperationId = keyof CheckfuOperations")
	out("export type Op<K extends CheckfuOperationId> = CheckfuOperations[K]")
	out()

	const nestedArguments = (
		op: SurfaceOperation,
		nested: NonNullable<ReturnType<typeof nestedOwner>>,
		implementation: boolean,
	) => {
		const g = JSON.stringify(op.apiGroup)
		const e = JSON.stringify(op.apiEndpoint)
		const pathParam = (param: SurfaceParam) =>
			[PathParam, "<", g, ", ", e, ", ", JSON.stringify(param.wireName), ">"] as const
		const body = op.hasBody ? ([" & ", RequestBody, "<", g, ", ", e, ">"] as const) : []
		out(safeParamArgName(nested.child), ": ", ...pathParam(nested.child), ",")
		out(
			implementation ? "scoped" : "params",
			": { readonly ",
			nested.owner.wireName,
			": ",
			...pathParam(nested.owner),
			" }",
			...body,
			",",
		)
	}

	const normalizeNested = (
		op: SurfaceOperation,
		nested: NonNullable<ReturnType<typeof nestedOwner>>,
	) => {
		out("const ", safeParamArgName(nested.owner), " = scoped.", nested.owner.wireName)
		if (op.hasBody) {
			out(
				"const params = ",
				module("effect/Struct").ident("omit"),
				"(scoped, [",
				JSON.stringify(nested.owner.wireName),
				"])",
			)
		}
	}

	const emitEffectOperation = (op: SurfaceOperation): void => {
		const g = JSON.stringify(op.apiGroup)
		const e = JSON.stringify(op.apiEndpoint)
		const keyType = op.supportsIdempotencyKey ? "" : "<never>"
		const docText = formatJsDocComment(op.description || op.summary || op.operationId)
		const pathArgs = op.pathParams.map((p) => ({
			argName: safeParamArgName(p),
			wireName: p.wireName,
		}))

		if (op.kind === "sse") {
			if (op.operationId === "sessions.events.stream") {
				for (const kind of ["events", "previews", "unknown"] as const) {
					out(op.methodName, "(")
					out.indent(() => {
						out("sessionId: ", PathParam, "<", g, ", ", e, ', "session_id">,')
						out(
							"params?: ",
							SessionEventsStreamParams,
							kind === "events" ? " & { readonly event_deltas?: undefined }," : ",",
						)
						out(
							"options?: ",
							kind === "unknown" ? AnySessionEventsStreamOptions : SessionEventsStreamOptions,
							",",
						)
					})
					out(
						"): ",
						StreamType,
						"<",
						kind === "unknown"
							? EndpointSseEvent
							: kind === "previews"
								? SessionStreamEvent
								: SessionEvent,
						...(kind === "unknown" ? ["<", g, ", ", e, ">"] : []),
						", ",
						CheckfuSdkError,
						">",
					)
				}
			}
			out("/** ", docText, " */")
			out(op.methodName, "(")
			out.indent(() => {
				for (const pa of pathArgs) {
					out(pa.argName, ": ", PathParam, "<", g, ", ", e, ", ", JSON.stringify(pa.wireName), ">,")
				}
				if (op.queryParams.length > 0 || op.sse?.cursorParam !== undefined) {
					if (op.operationId === "sessions.events.stream") {
						out("params?: ", SessionEventsStreamParams, ",")
					} else if (op.sse?.cursorParam !== undefined) {
						out(
							"params?: { readonly ",
							JSON.stringify(op.sse.cursorParam),
							"?: ",
							op.sse.cursorType,
							" | undefined },",
						)
					} else {
						out("params?: ", RelaxOptionalProps, "<", EndpointQuery, "<", g, ", ", e, ">>,")
					}
				}
				out("options?: ", AnySessionEventsStreamOptions, ",")
			})
			out("): ", StreamType, "<", EndpointSseEvent, "<", g, ", ", e, ">, ", CheckfuSdkError, "> {")
			out.indent(() => {
				out("return ", executeEndpointSseEffect, "(")
				out.indent(() => {
					out("this.#runtime,")
					out(g, ",")
					out(e, ",")
					if (pathArgs.length === 0) {
						out("{},")
					} else {
						out("{ ", pathArgs.map(pathArgEntry).join(", "), " },")
					}
					if (op.queryParams.length > 0 || op.sse?.cursorParam !== undefined) {
						out("params,")
					} else {
						out("undefined,")
					}
					out("options,")
				})
				out(")")
			})
			out("}")
			out()
			return
		}

		const hasQueryOnly = !op.hasBody && op.queryParams.length > 0
		const hasBodyOnly = op.hasBody && op.queryParams.length === 0
		const hasBodyAndQuery = op.hasBody && op.queryParams.length > 0
		const nested = nestedOwner(op)
		const emitSignatureArgs = (mode: "withResponse" | "default" | "impl"): void => {
			if (nested !== undefined) {
				nestedArguments(op, nested, mode === "impl")
			} else {
				for (const pa of pathArgs) {
					out(pa.argName, ": ", PathParam, "<", g, ", ", e, ", ", JSON.stringify(pa.wireName), ">,")
				}
			}
			if (hasBodyOnly && nested === undefined) {
				const opt = !op.bodyRequired && mode !== "withResponse" ? "?" : ""
				const undef = !op.bodyRequired && mode === "withResponse" ? " | undefined" : ""
				out("params", opt, ": ", RequestBody, "<", g, ", ", e, ">", undef, ",")
			} else if (hasQueryOnly) {
				const opt = !op.hasRequiredQuery && mode !== "withResponse" ? "?" : ""
				const undef = !op.hasRequiredQuery && mode === "withResponse" ? " | undefined" : ""
				out(
					"params",
					opt,
					": ",
					RelaxOptionalProps,
					"<",
					EndpointQuery,
					"<",
					g,
					", ",
					e,
					">>",
					undef,
					",",
				)
			} else if (hasBodyAndQuery) {
				const bodyOpt = !op.bodyRequired && mode !== "withResponse" ? "?" : ""
				const bodyUndef = !op.bodyRequired && mode === "withResponse" ? " | undefined" : ""
				out("body", bodyOpt, ": ", RequestBody, "<", g, ", ", e, ">", bodyUndef, ",")
				const queryOpt = !op.hasRequiredQuery && mode !== "withResponse" ? "?" : ""
				const queryUndef = !op.hasRequiredQuery && mode === "withResponse" ? " | undefined" : ""
				out(
					"query",
					queryOpt,
					": ",
					RelaxOptionalProps,
					"<",
					EndpointQuery,
					"<",
					g,
					", ",
					e,
					">>",
					queryUndef,
					",",
				)
			}
			const keyed = op.requiresIdempotencyKey ? " & { readonly idempotencyKey: string }" : ""
			if (mode === "withResponse") {
				out("options: ", WithResponseRequestOptions, keyType, keyed, ",")
			} else if (mode === "default") {
				out(
					op.requiresIdempotencyKey ? "options: " : "options?: ",
					RequestOptions,
					keyType,
					keyed,
					",",
				)
			} else {
				out(
					op.requiresIdempotencyKey ? "options: " : "options?: ",
					AnyRequestOptions,
					keyType,
					keyed,
					",",
				)
			}
		}

		out("/** ", docText, " */")
		const emitWithResponseSignature = (): void => {
			out(op.methodName, "(")
			out.indent(() => emitSignatureArgs("withResponse"))
			out(
				"): ",
				EffectType,
				"<",
				WithResponse,
				"<",
				EndpointSuccess,
				"<",
				g,
				", ",
				e,
				">>, ",
				CheckfuSdkError,
				">",
			)
		}
		emitWithResponseSignature()
		out(op.methodName, "(")
		out.indent(() => emitSignatureArgs("default"))
		out("): ", EffectType, "<", EndpointSuccess, "<", g, ", ", e, ">, ", CheckfuSdkError, ">")
		out(op.methodName, "(")
		out.indent(() => emitSignatureArgs("impl"))
		out(
			"): ",
			EffectType,
			"<",
			EndpointSuccess,
			"<",
			g,
			", ",
			e,
			"> | ",
			WithResponse,
			"<",
			EndpointSuccess,
			"<",
			g,
			", ",
			e,
			">>, ",
			CheckfuSdkError,
			"> {",
		)
		out.indent(() => {
			if (nested !== undefined) {
				normalizeNested(op, nested)
			}
			if (!op.supportsIdempotencyKey) {
				out("options = ", snapshotRequestOptions, "(options)")
			}
			const emitInvoke = (): void => {
				const safetyExpr =
					op.retrySafety === "idempotency-key-gated"
						? 'key !== undefined ? "idempotent" : "pre-commit-only"'
						: JSON.stringify(op.retrySafety)
				out(
					executeWithRetries,
					"(this.#runtime, ",
					JSON.stringify(`checkfu.${op.operationId}`),
					", ",
					safetyExpr,
					", ",
					op.supportsIdempotencyKey ? [withResolvedIdempotencyKey, "(options, key)"] : "options",
					", () =>",
				)
				out.indent(() => {
					out("this.#runtime.raw.", op.apiGroup, ".", op.apiEndpoint, "({")
					out.indent(() => {
						if (pathArgs.length > 0) {
							out("params: pathParams,")
						}
						if (op.queryParams.length > 0) {
							const qVar = hasBodyAndQuery ? "query" : "params"
							const singleQuery = op.queryParams[0]
							if (
								op.queryParams.length === 1 &&
								singleQuery !== undefined &&
								!singleQuery.required
							) {
								const key = JSON.stringify(singleQuery.wireName)
								const field = `${qVar}?.[${key}]`
								out("query: ", field, " === undefined ? {} : { ", key, ": ", field, " },")
							} else {
								out("query: {")
								out.indent(() => {
									for (const qp of op.queryParams) {
										const keyJson = JSON.stringify(qp.wireName)
										if (qp.required) {
											out(keyJson, ": ", qVar, "[", keyJson, "],")
											continue
										}
										out(
											"...(",
											qVar,
											"?.[",
											keyJson,
											"] === undefined ? {} : { ",
											keyJson,
											": ",
											qVar,
											"[",
											keyJson,
											"] }),",
										)
									}
								})
								out("},")
							}
						}
						if (op.requiresIdempotencyKey) {
							out('headers: { "idempotency-key": key },')
						} else if (op.supportsIdempotencyKey) {
							out('headers: key === undefined ? {} : { "idempotency-key": key },')
						}
						if (op.hasBody) {
							const bVar = hasBodyAndQuery ? "body" : "params"
							const payload = [requestPayload, "(", g, ", ", e, ", ", bVar, ")"]
							if (op.bodyRequired) {
								out("payload: ", ...payload, ",")
							} else {
								out("...(", bVar, " === undefined ? {} : { payload: ", ...payload, " }),")
							}
						}
						out('responseMode: "decoded-and-response",')
					})
					out("}),")
				})
				if (op.hasBody || (op.supportsIdempotencyKey && op.queryParams.length > 0)) {
					out.indent(() =>
						out(
							op.hasBody ? "" : "key === undefined ? undefined : ",
							decodeResponse,
							"(",
							CheckfuApi,
							", { group: ",
							g,
							", endpoint: ",
							e,
							" }),",
						),
					)
				}
				out(")")
			}

			const emitWithIdempotency = (): void => {
				if (!op.supportsIdempotencyKey) {
					out(
						EffectFlatMap,
						"(",
						forbidIdempotencyKey,
						"(",
						JSON.stringify(op.operationId),
						", options), () =>",
					)
					out.indent(() => emitInvoke())
					out(")")
					return
				}
				out(
					EffectFlatMap,
					"(",
					op.requiresIdempotencyKey ? resolveRequiredIdempotencyKey : resolveCallIdempotencyKey,
					op.requiresIdempotencyKey
						? "(this.#runtime, options), (key) =>"
						: "(this.#runtime, options), (key) =>",
				)
				out.indent(() => emitInvoke())
				out(")")
			}

			out("return ", unwrapResponse, "(")
			out.indent(() => {
				if (pathArgs.length > 0) {
					out(
						EffectFlatMap,
						"(",
						decodeEndpointParams,
						"(",
						g,
						", ",
						e,
						", { ",
						pathArgs.map(pathArgEntry).join(", "),
						" }), (pathParams) =>",
					)
					out.indent(() => emitWithIdempotency())
					out("),")
				} else {
					emitWithIdempotency()
					out(",")
				}
				out("options,")
			})
			out(")")
		})
		out("}")
		out()

		if (op.kind === "paginated") {
			const emitEffectTraversal = (execute: typeof executePaginatedPagesEffect): void => {
				out("return ", StreamSuspend, "(() => {")
				out.indent(() => {
					out("const query = snapshotPaginationQuery(params)")
					out("const requestOptions = ", snapshotRequestOptions, "(options)")
					out("return ", execute, "(")
					out.indent(() => {
						out("(page) =>")
						out.indent(() => {
							out("this.", op.methodName, "(")
							out.indent(() => {
								for (const pa of pathArgs) {
									out(pa.argName, ",")
								}
								out("{ ...query, ...(page === undefined ? {} : { page }) },")
								out("requestOptions,")
							})
							out("),")
						})
						out("query?.page,")
					})
					out(")")
				})
				out("})")
			}

			out("/** Auto-paginate pages for ", docText, " */")
			out(op.methodName, "Pages(")
			out.indent(() => {
				for (const pa of pathArgs) {
					out(pa.argName, ": ", PathParam, "<", g, ", ", e, ", ", JSON.stringify(pa.wireName), ">,")
				}
				out(
					"params",
					op.hasRequiredQuery ? "" : "?",
					": ",
					RelaxOptionalProps,
					"<",
					EndpointQuery,
					"<",
					g,
					", ",
					e,
					">>,",
				)
				out("options?: ", RequestOptions, keyType, ",")
			})
			out("): ", StreamType, "<", EndpointSuccess, "<", g, ", ", e, ">, ", CheckfuSdkError, "> {")
			out.indent(() => emitEffectTraversal(executePaginatedPagesEffect))
			out("}")
			out()

			out("/** Auto-paginate items for ", docText, " */")
			out(op.methodName, "Stream(")
			out.indent(() => {
				for (const pa of pathArgs) {
					out(pa.argName, ": ", PathParam, "<", g, ", ", e, ", ", JSON.stringify(pa.wireName), ">,")
				}
				out(
					"params",
					op.hasRequiredQuery ? "" : "?",
					": ",
					RelaxOptionalProps,
					"<",
					EndpointQuery,
					"<",
					g,
					", ",
					e,
					">>,",
				)
				out("options?: ", RequestOptions, keyType, ",")
			})
			out(
				"): ",
				StreamType,
				"<",
				ItemOf,
				"<",
				EndpointSuccess,
				"<",
				g,
				", ",
				e,
				">>, ",
				CheckfuSdkError,
				"> {",
			)
			out.indent(() => emitEffectTraversal(executePaginatedStreamEffect))
			out("}")
			out()
		}
	}

	const groupNodes: Array<SurfaceGroupNode> = []
	collectGroupsBottomUp(root, groupNodes)

	for (const node of groupNodes) {
		const clsName = effectClassName(node)
		out("export class ", clsName, " {")
		out.indent(() => {
			if (node.operations.length > 0) {
				out("readonly #runtime: ", EffectSdkRuntime)
			}
			for (const child of node.children) {
				out("readonly ", child.name, ": ", effectClassName(child))
			}
			out()
			out("constructor(runtime: ", EffectSdkRuntime, ") {")
			out.indent(() => {
				if (node.operations.length > 0) {
					out("this.#runtime = runtime")
				}
				for (const child of node.children) {
					out("this.", child.name, " = new ", effectClassName(child), "(runtime)")
				}
			})
			out("}")
			out()
			for (const op of node.operations) {
				emitEffectOperation(op)
			}
		})
		out("}")
		out()
	}

	out("export class EffectResources {")
	out.indent(() => {
		if (root.operations.length > 0) {
			out("readonly #runtime: ", EffectSdkRuntime)
		}
		for (const child of root.children) {
			out("readonly ", child.name, ": ", effectClassName(child))
		}
		out()
		out("constructor(runtime: ", EffectSdkRuntime, ") {")
		out.indent(() => {
			if (root.operations.length > 0) {
				out("this.#runtime = runtime")
			}
			for (const child of root.children) {
				out("this.", child.name, " = new ", effectClassName(child), "(runtime)")
			}
		})
		out("}")
		if (root.operations.length > 0) {
			out()
			for (const op of root.operations) {
				emitEffectOperation(op)
			}
		}
	})
	out("}")
	out()

	return {
		path: "Resources.ts",
		content: cleanGeneratedHeader(out.content),
	}
}

const operationSpec = (op: SurfaceOperation): string =>
	`{ ${[
		`id: ${JSON.stringify(op.operationId)}`,
		`method: ${JSON.stringify(op.httpMethod)}`,
		`path: ${JSON.stringify(op.path)}`,
		`safety: ${JSON.stringify(op.retrySafety)}`,
		...(op.supportsIdempotencyKey
			? [`key: ${JSON.stringify(op.requiresIdempotencyKey ? "required" : "optional")}`]
			: []),
		...(op.queryParams.length > 0
			? [`query: ${JSON.stringify(op.queryParams.map((param) => param.wireName))}`]
			: []),
	].join(", ")} }`

// The Promise client sends requests with fetch alone, so this file imports no package at runtime.
const generateFetchBindingsFile = (
	operations: ReadonlyArray<SurfaceOperation>,
	root: SurfaceGroupNode,
): GeneratedFile => {
	const promiseRuntimeMod = module("../PromiseRuntime.ts")

	const APIPromise = promiseRuntimeMod.ident("APIPromise").ty()
	const AnyPromiseStreamOptions = promiseRuntimeMod.ident("AnyPromiseStreamOptions").ty()
	const CursorPage = promiseRuntimeMod.ident("CursorPage").ty()
	const EventStreamPromise = promiseRuntimeMod.ident("EventStreamPromise").ty()
	const PagePromise = promiseRuntimeMod.ident("PagePromise").ty()
	const PromiseRequestOptions = promiseRuntimeMod.ident("PromiseRequestOptions").ty()
	const PromiseSdkRuntime = promiseRuntimeMod.ident("PromiseSdkRuntime").ty()
	const PromiseStreamOptions = promiseRuntimeMod.ident("PromiseStreamOptions").ty()
	const ItemOf = promiseRuntimeMod.ident("ItemOf").ty()
	const WithRequestId = promiseRuntimeMod.ident("WithRequestId").ty()
	const UnknownSessionEventJson = module("../SseStream.ts").ident("UnknownSessionEventJson").ty()
	const StreamParams = promiseRuntimeMod.ident("StreamSessionEventsParams").ty()
	const Secret = module("../SecretValue.ts").ident("Secret").ty()
	const callOperation = promiseRuntimeMod.ident("callOperation")
	const listOperation = promiseRuntimeMod.ident("listOperation")
	const streamSessionEventsPromise = promiseRuntimeMod.ident("streamSessionEventsPromise")

	const out = file("FetchBindings.ts")
	emitFetchRouteTypes(out)

	const emitOperation = (op: SurfaceOperation): void => {
		const types = `PromiseOperationTypes[${JSON.stringify(op.operationId)}]`
		const query = `${types}["query"]`
		const body = `${types}["body"]`
		const result = `${types}["result"]`
		const keyType = op.supportsIdempotencyKey ? "" : "<never>"
		const docText = formatJsDocComment(op.description || op.summary || op.operationId)
		const pathArgs = op.pathParams.map((p) => ({
			argName: safeParamArgName(p),
			wireName: p.wireName,
		}))
		const pathParamType = (wireName: string) =>
			[`${types}["path"][${JSON.stringify(wireName)}]`] as const
		const pathObject =
			pathArgs.length === 0 ? undefined : `{ ${pathArgs.map(pathArgEntry).join(", ")} }`

		if (op.kind === "sse") {
			if (op.operationId !== "sessions.events.stream") {
				throw new Error(`No Promise binding for the event stream ${op.operationId}.`)
			}
			for (const kind of ["events", "previews", "unknown"] as const) {
				out(op.methodName, "(")
				out.indent(() => {
					out("sessionId: ", ...pathParamType("session_id"), ",")
					out(
						"params?: ",
						StreamParams,
						kind === "events" ? " & { readonly event_deltas?: undefined }," : ",",
					)
					out(
						"options?: ",
						kind === "unknown" ? AnyPromiseStreamOptions : PromiseStreamOptions,
						",",
					)
				})
				out(
					"): ",
					EventStreamPromise,
					"<",
					...(kind === "unknown"
						? ["JsonSessionStreamEvent | ", UnknownSessionEventJson]
						: [kind === "previews" ? "JsonSessionStreamEvent" : "JsonSessionEvent"]),
					">",
				)
			}
			out("/** ", docText, " */")
			out(op.methodName, "(")
			out.indent(() => {
				out("sessionId: ", ...pathParamType("session_id"), ",")
				out("params?: ", StreamParams, ",")
				out("options?: ", AnyPromiseStreamOptions, ",")
			})
			out("): ", EventStreamPromise, "<JsonSessionStreamEvent | ", UnknownSessionEventJson, "> {")
			out.indent(() => {
				out("return ", streamSessionEventsPromise, "(this.#runtime, sessionId, params, options)")
			})
			out("}")
			out()
			return
		}

		if (op.kind === "paginated") {
			out("/** ", docText, " */")
			out(op.methodName, "(")
			out.indent(() => {
				for (const pa of pathArgs) {
					out(pa.argName, ": ", ...pathParamType(pa.wireName), ",")
				}
				out("params", op.hasRequiredQuery ? "" : "?", ": ", query, ",")
				out("options?: ", PromiseRequestOptions, keyType, ",")
			})
			const item = [ItemOf, "<", result, ">"] as const
			out("): ", PagePromise, "<", CursorPage, "<", ...item, ">, ", ...item, "> {")
			out.indent(() => {
				out("return ", listOperation, "(")
				out.indent(() => {
					out("this.#runtime,")
					out(operationSpec(op), ",")
					out(
						pathObject === undefined
							? "{ query: params },"
							: `{ path: ${pathObject}, query: params },`,
					)
					out("options,")
				})
				out(")")
			})
			out("}")
			out()
			return
		}

		const hasQueryOnly = !op.hasBody && op.queryParams.length > 0
		const hasBodyOnly = op.hasBody && op.queryParams.length === 0
		const hasBodyAndQuery = op.hasBody && op.queryParams.length > 0
		const nested = nestedOwner(op)

		out("/** ", docText, " */")
		out(op.methodName, "(")
		out.indent(() => {
			if (nested !== undefined) {
				out(safeParamArgName(nested.child), ": ", ...pathParamType(nested.child.wireName), ",")
				out(
					"params: { readonly ",
					nested.owner.wireName,
					": ",
					...pathParamType(nested.owner.wireName),
					" }",
					...(op.hasBody ? [" & ", body] : []),
					",",
				)
			} else {
				for (const pa of pathArgs) {
					out(pa.argName, ": ", ...pathParamType(pa.wireName), ",")
				}
				if (hasBodyOnly) {
					out("params", op.bodyRequired ? "" : "?", ": ", body, ",")
				} else if (hasQueryOnly) {
					out("params", op.hasRequiredQuery ? "" : "?", ": ", query, ",")
				}
			}
			if (hasBodyAndQuery) {
				out("body", op.bodyRequired ? "" : "?", ": ", body, ",")
				out("query", op.hasRequiredQuery ? "" : "?", ": ", query, ",")
			}
			if (op.requiresIdempotencyKey) {
				out("options: ", PromiseRequestOptions, " & { readonly idempotencyKey: string },")
			} else {
				out("options?: ", PromiseRequestOptions, keyType, ",")
			}
		})
		out("): ", APIPromise, "<", WithRequestId, "<", result, ">> {")
		out.indent(() => {
			let input: string
			if (nested !== undefined) {
				const owner = safeParamArgName(nested.owner)
				const child = safeParamArgName(nested.child)
				const path = `{ ${pathArgEntry({ wireName: nested.owner.wireName, argName: owner })}, ${pathArgEntry({ wireName: nested.child.wireName, argName: child })} }`
				out("const ", owner, " = params.", nested.owner.wireName)
				input = op.hasBody
					? `{ path: ${path}, body: params, omit: ${JSON.stringify(nested.owner.wireName)} }`
					: `{ path: ${path} }`
			} else {
				const fields = [
					...(pathObject === undefined ? [] : [`path: ${pathObject}`]),
					...(hasQueryOnly ? ["query: params"] : []),
					...(hasBodyOnly ? ["body: params"] : []),
					...(hasBodyAndQuery ? ["body", "query"] : []),
				]
				input = fields.length === 0 ? "{}" : `{ ${fields.join(", ")} }`
			}
			out(
				"return ",
				callOperation,
				"(this.#runtime, ",
				operationSpec(op),
				", ",
				input,
				", options)",
			)
		})
		out("}")
		out()
	}

	const groupNodes: Array<SurfaceGroupNode> = []
	collectGroupsBottomUp(root, groupNodes)
	const emitClass = (name: string, node: SurfaceGroupNode): void => {
		out("export class ", name, " {")
		out.indent(() => {
			if (node.operations.length > 0) {
				out("readonly #runtime: ", PromiseSdkRuntime)
			}
			for (const child of node.children) {
				out("readonly ", child.name, ": ", promiseClassName(child))
			}
			out()
			out("constructor(runtime: ", PromiseSdkRuntime, ") {")
			out.indent(() => {
				if (node.operations.length > 0) {
					out("this.#runtime = runtime")
				}
				for (const child of node.children) {
					out("this.", child.name, " = new ", promiseClassName(child), "(runtime)")
				}
			})
			out("}")
			if (node.operations.length > 0) {
				out()
				for (const op of node.operations) {
					emitOperation(op)
				}
			}
		})
		out("}")
		out()
	}
	for (const node of groupNodes) {
		emitClass(promiseClassName(node), node)
	}
	emitClass("PromiseResources", root)
	out("/** A secret field in a request body: a string, or `secret(value)`. */")
	out("export type JsonSecretInput = string | ", Secret)
	out(generatePromiseTypes(operations))

	return {
		path: "FetchBindings.ts",
		content: cleanGeneratedHeader(out.content),
	}
}

const pathArgEntry = (pa: { readonly wireName: string; readonly argName: string }): string =>
	pa.wireName === pa.argName ? pa.argName : `${JSON.stringify(pa.wireName)}: ${pa.argName}`

const singular = (word: string): string =>
	word.endsWith("ies")
		? `${word.slice(0, -3)}y`
		: word.endsWith("s") && !word.endsWith("ss")
			? word.slice(0, -1)
			: word

const pascalCase = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1)

/** `sessions.events.list` -> `SessionEventsList`: the top-level resource is singular. */
const paramsTypeStem = (operationId: string): string => {
	const [resource = "", ...rest] = operationId.split(".")
	return [singular(resource), ...rest].map(pascalCase).join("")
}

const generateParamsFile = (operations: ReadonlyArray<SurfaceOperation>): GeneratedFile => {
	const out = file("Params.ts")
	const PromiseOperationTypes = module("FetchBindings.ts").ident("PromiseOperationTypes").ty()
	const StreamSessionEventsParams = module("../PromiseRuntime.ts")
		.ident("StreamSessionEventsParams")
		.ty()

	const named: Array<SurfaceOperation> = []
	for (const op of operations) {
		const types = [PromiseOperationTypes, "[", JSON.stringify(op.operationId), "]"] as const
		const stem = paramsTypeStem(op.operationId)
		if (op.hasBody || op.queryParams.length > 0) {
			named.push(op)
		}
		const body = [...types, '["body"]'] as const
		const query = [...types, '["query"]'] as const
		const nested = nestedOwner(op)
		const doc = `/** Parameters for \`${op.operationId}\`. */`
		if (op.operationId === "sessions.events.stream") {
			out(doc)
			out("export type ", stem, "Params = ", StreamSessionEventsParams)
		} else if (nested !== undefined) {
			out(doc)
			out(
				"export type ",
				stem,
				"Params = { readonly ",
				nested.owner.wireName,
				": ",
				...types,
				'["path"][',
				JSON.stringify(nested.owner.wireName),
				"] }",
				...(op.hasBody ? [" & ", ...body] : []),
			)
		} else if (op.hasBody) {
			out(doc)
			out("export type ", stem, "Params = ", ...body)
			if (op.queryParams.length > 0) {
				out(`/** Query parameters for \`${op.operationId}\`. */`)
				out("export type ", stem, "QueryParams = ", ...query)
			}
		} else if (op.queryParams.length > 0) {
			out(doc)
			out("export type ", stem, "Params = ", ...query)
		}
	}

	out()
	out("/** The params type of each method that takes params, by operation id. */")
	out("export interface ParamsByOperation {")
	out.indent(() => {
		for (const op of named) {
			out(
				"readonly ",
				JSON.stringify(op.operationId),
				": ",
				paramsTypeStem(op.operationId),
				"Params",
			)
		}
	})
	out("}")

	return {
		path: "Params.ts",
		content: cleanGeneratedHeader(out.content),
	}
}

export const generateSdkFiles = (forge: Forge): ReadonlyArray<GeneratedFile> => {
	const catalog = buildSurfaceCatalog(forge)
	return [
		generateOperationBindingsFile(catalog.operations),
		generateFetchBindingsFile(catalog.operations, catalog.root),
		generateFetchRoutesFile(catalog.operations),
		generateResourcesFile(catalog.root, catalog.operations),
		generateParamsFile(catalog.operations),
		{
			path: "ResponseDefaults.ts",
			content: generateResponseDefaultsFile(
				catalog.operations,
				"// Code generated by @cloudflare/forge. DO NOT EDIT.\n",
			),
		},
	]
}
