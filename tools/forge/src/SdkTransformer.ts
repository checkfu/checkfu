import { CREDENTIAL_FORMAT_HEADER } from "@checkfu/sdk/CredentialRepresentation"
import type { Forge } from "@cloudflare/forge"
import { file, module } from "@cloudflare/forge/ts"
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

const generateFetchBindingsFile = (operations: ReadonlyArray<SurfaceOperation>): GeneratedFile => {
	const out = file("FetchBindings.ts")
	out("// The fetch client only loads the metadata needed to send an HTTP request.")
	out("export const SdkFetchFlags = ", JSON.stringify(fetchFlags), " as const")
	out("export type SdkFetchBinding = readonly [")
	out.indent(() => {
		out("operationId: string,")
		out("httpMethod: string,")
		out("path: string,")
		out("flags: number,")
		out("queryParams?: ReadonlyArray<string>,")
		out("requiredQueryParams?: ReadonlyArray<string>,")
	})
	out("]")
	out("export const SDK_FETCH_ROUTES: ReadonlyArray<SdkFetchBinding> = [")
	out.indent(() => {
		for (const op of operations) {
			const flags =
				(op.kind === "sse" ? fetchFlags.stream : 0) |
				(op.supportsIdempotencyKey ? fetchFlags.supportsIdempotencyKey : 0) |
				(op.requiresIdempotencyKey ? fetchFlags.requiresIdempotencyKey : 0) |
				(op.hasBody ? fetchFlags.hasBody : 0) |
				(op.bodyRequired ? fetchFlags.bodyRequired : 0) |
				(op.noContent ? fetchFlags.noContent : 0)
			const query = op.queryParams.map(({ wireName }) => wireName)
			const required = op.queryParams
				.filter(({ required }) => required)
				.map(({ wireName }) => wireName)
			out(
				JSON.stringify([
					op.operationId,
					op.httpMethod,
					op.path,
					flags,
					...(required.length > 0 ? [query, required] : query.length > 0 ? [query] : []),
				]),
				",",
			)
		}
	})
	out("]")

	return {
		path: "FetchBindings.ts",
		content: cleanGeneratedHeader(out.content),
	}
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
		out("readonly supportsPending: boolean")
		out("readonly noContent?: true")
	})
	out("}")
	out()
	out(
		'type FetchOperationBinding = Omit<SdkOperationBinding, "apiGroup" | "apiEndpoint" | "member" | "cliCommand" | "retrySafety" | "supportsPending">',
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
				out("supportsPending: ", op.supportsPending, ",")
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
	const promiseRuntimeMod = module("../PromiseRuntime.ts")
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
	const EndpointBody = runtimeMod.ident("EndpointBody").ty()
	const EndpointJsonSuccess = runtimeMod.ident("EndpointJsonSuccess").ty()
	const EndpointJsonBody = runtimeMod.ident("EndpointJsonBody").ty()
	const EndpointParams = runtimeMod.ident("EndpointParams").ty()
	const PathParam = runtimeMod.ident("PathParam").ty()
	const EndpointQuery = runtimeMod.ident("EndpointQuery").ty()
	const EndpointSseEvent = runtimeMod.ident("EndpointSseEvent").ty()
	const EndpointSuccess = runtimeMod.ident("EndpointSuccess").ty()
	const IsoDateTimes = runtimeMod.ident("IsoDateTimes").ty()
	const ItemOf = runtimeMod.ident("ItemOf").ty()
	const OperationShape = runtimeMod.ident("OperationShape").ty()
	const RelaxOptionalProps = runtimeMod.ident("RelaxOptionalProps").ty()
	const RequestOptions = runtimeMod.ident("RequestOptions").ty()
	const SessionEventsStreamOptions = runtimeMod.ident("SessionEventsStreamOptions").ty()
	const WithResponse = runtimeMod.ident("WithResponse").ty()
	const WithResponseRequestOptions = runtimeMod.ident("WithResponseRequestOptions").ty()

	const decodeEndpointParams = runtimeMod.ident("decodeEndpointParams")
	const dropUndefinedKeys = runtimeMod.ident("dropUndefinedKeys")
	const RequestBody = runtimeMod.ident("RequestBody").ty()
	const executeEndpointSseEffect = runtimeMod.ident("executeEndpointSseEffect")
	const executePaginatedPagesEffect = runtimeMod.ident("executePaginatedPagesEffect")
	const executePaginatedStreamEffect = runtimeMod.ident("executePaginatedStreamEffect")
	const executeWithRetries = runtimeMod.ident("executeWithRetries")
	const decodeResponse = module("effect/http-api/HttpApiClient").ident("decodeResponse")
	const CheckfuApi = module("../Api.ts").ident("CheckfuApi")
	const forbidIdempotencyKey = runtimeMod.ident("forbidIdempotencyKey")
	const snapshotRequestOptions = runtimeMod.ident("snapshotRequestOptions")
	const pendingUpdateReadiness = runtimeMod.ident("pendingUpdateReadiness")
	const resolveCallIdempotencyKey = runtimeMod.ident("resolveCallIdempotencyKey")
	const resolveRequiredIdempotencyKey = runtimeMod.ident("resolveRequiredIdempotencyKey")
	const unwrapResponse = runtimeMod.ident("unwrapResponse")
	const withPendingReadiness = runtimeMod.ident("withPendingReadiness")
	const withResolvedIdempotencyKey = runtimeMod.ident("withResolvedIdempotencyKey")

	const APIPromise = promiseRuntimeMod.ident("APIPromise").ty()
	const AnyPromiseStreamOptions = promiseRuntimeMod.ident("AnyPromiseStreamOptions").ty()
	const CursorPage = promiseRuntimeMod.ident("CursorPage").ty()
	const EventStreamPromise = promiseRuntimeMod.ident("EventStreamPromise").ty()
	const PagePromise = promiseRuntimeMod.ident("PagePromise").ty()
	const PromiseRequestOptions = promiseRuntimeMod.ident("PromiseRequestOptions").ty()
	const PromiseSdkRuntime = promiseRuntimeMod.ident("PromiseSdkRuntime").ty()
	const PromiseStreamOptions = promiseRuntimeMod.ident("PromiseStreamOptions").ty()

	const executePaginatedPromise = promiseRuntimeMod.ident("executePaginatedPromise")
	const executeSseStreamPromise = promiseRuntimeMod.ident("executeSseStreamPromise")
	const executeUnaryPromise = promiseRuntimeMod.ident("executeUnaryPromise")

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
					if (op.sse?.cursorParam !== undefined) {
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
		form: "ownerOption" | "implementation",
	) => {
		const g = JSON.stringify(op.apiGroup)
		const e = JSON.stringify(op.apiEndpoint)
		const child = [
			PathParam,
			"<",
			g,
			", ",
			e,
			", ",
			JSON.stringify(nested.child.wireName),
			">",
		] as const
		const owner = [
			PathParam,
			"<",
			g,
			", ",
			e,
			", ",
			JSON.stringify(nested.owner.wireName),
			">",
		] as const
		const body = op.hasBody ? ([" & ", RequestBody, "<", g, ", ", e, ">"] as const) : []
		out(form === "ownerOption" ? safeParamArgName(nested.child) : "firstId", ": ", ...child, ",")
		out(
			form === "ownerOption" ? "params" : "ownerOrChild",
			": ",
			...(form === "implementation" ? [...child, " | ("] : []),
			"{ readonly ",
			nested.owner.wireName,
			": ",
			...owner,
			" }",
			...body,
			form === "implementation" ? ")," : ",",
		)
	}

	const emitOwnerBodyArguments = (
		op: SurfaceOperation,
		nested: NonNullable<ReturnType<typeof nestedOwner>>,
		optionsType: typeof AnyRequestOptions,
		keyType: string,
	) => {
		const g = JSON.stringify(op.apiGroup)
		const e = JSON.stringify(op.apiEndpoint)
		out("...args:")
		out.indent(() => {
			out("| [")
			out.indent(() => {
				for (const param of [nested.owner, nested.child]) {
					out(
						safeParamArgName(param),
						": ",
						PathParam,
						"<",
						g,
						", ",
						e,
						", ",
						JSON.stringify(param.wireName),
						">,",
					)
				}
				out(op.bodyRequired ? "params: " : "params?: ", RequestBody, "<", g, ", ", e, ">,")
				out("options?: ", optionsType, keyType, " | undefined,")
			})
			out("]")
			out("| [")
			out.indent(() => {
				nestedArguments(op, nested, "ownerOption")
				out("options?: ", optionsType, keyType, " | undefined,")
			})
			out("]")
		})
	}

	out("const hasPositionalChild = <")
	out.indent(() => {
		out("Legacy extends readonly [string, string, ...ReadonlyArray<unknown>],")
		out("Scoped extends readonly [string, object, ...ReadonlyArray<unknown>],")
	})
	out('>(args: Legacy | Scoped): args is Legacy => typeof args[1] !== "object" || args[1] === null')
	out()

	const normalizeNested = (
		op: SurfaceOperation,
		nested: NonNullable<ReturnType<typeof nestedOwner>>,
		snapshotOptions: boolean,
	) => {
		const parent = safeParamArgName(nested.owner)
		const child = safeParamArgName(nested.child)
		if (!op.hasBody) {
			out('const legacy = typeof ownerOrChild !== "object" || ownerOrChild === null')
			out("const ", parent, " = legacy ? firstId : ownerOrChild.", nested.owner.wireName)
			out("const ", child, " = legacy ? ownerOrChild : firstId")
			return
		}
		const omit = module("effect/Struct").ident("omit")
		out("const legacy = hasPositionalChild(args)")
		out("const ", parent, " = legacy ? args[0] : args[1].", nested.owner.wireName)
		out("const ", child, " = legacy ? args[1] : args[0]")
		out(
			"const params = legacy ? args[2] : ",
			omit,
			"(args[1], [",
			JSON.stringify(nested.owner.wireName),
			"])",
		)
		out(snapshotOptions ? "let " : "const ", "options = legacy ? args[3] : args[2]")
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
						out("params?: { readonly after?: number | undefined },")
						out(
							"options?: ",
							kind === "unknown" ? AnySessionEventsStreamOptions : SessionEventsStreamOptions,
							kind === "events" ? " & { readonly event_deltas?: undefined }," : ",",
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
					if (op.sse?.cursorParam !== undefined) {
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
		const emitSignatureArgs = (
			mode: "withResponse" | "default" | "impl",
			childFirst = false,
		): void => {
			if (nested !== undefined && (childFirst || mode === "impl")) {
				if (op.hasBody && mode === "impl") {
					emitOwnerBodyArguments(op, nested, AnyRequestOptions, keyType)
					return
				}
				nestedArguments(op, nested, mode === "impl" ? "implementation" : "ownerOption")
			} else {
				for (const pa of pathArgs) {
					out(pa.argName, ": ", PathParam, "<", g, ", ", e, ", ", JSON.stringify(pa.wireName), ">,")
				}
			}
			if (hasBodyOnly && !(nested !== undefined && childFirst)) {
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
		const emitWithResponseSignature = (childFirst = false): void => {
			out(op.methodName, "(")
			out.indent(() => emitSignatureArgs("withResponse", childFirst))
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
		if (nested !== undefined) {
			emitWithResponseSignature(true)
			out(op.methodName, "(")
			out.indent(() => emitSignatureArgs("default", true))
			out("): ", EffectType, "<", EndpointSuccess, "<", g, ", ", e, ">, ", CheckfuSdkError, ">")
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
				normalizeNested(op, nested, true)
			}
			if (!op.supportsIdempotencyKey) {
				out("options = ", snapshotRequestOptions, "(options)")
			}
			const emitRawInvoke = (): void => {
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
						} else if (op.headers.some((header) => header.wireName === CREDENTIAL_FORMAT_HEADER)) {
							out("headers: {},")
						}
						if (op.hasBody) {
							const bVar = hasBodyAndQuery ? "body" : "params"
							const payload = [
								dropUndefinedKeys,
								"<",
								EndpointBody,
								"<",
								g,
								", ",
								e,
								">>(",
								bVar,
								")",
							]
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

			const emitInvoke = (): void => {
				if (
					!op.supportsPending ||
					op.operationId === "agents.update" ||
					op.operationId === "automations.update"
				) {
					emitRawInvoke()
					return
				}
				const bVar = hasBodyAndQuery ? "body" : "params"
				out(withPendingReadiness, "(")
				out.indent(() => {
					emitRawInvoke()
					out(",")
					if (op.methodName === "create") {
						out('{ kind: "create" },')
					} else if (op.methodName === "archive") {
						out('{ kind: "archive" },')
					} else if (op.methodName === "update" && op.hasBody) {
						out(pendingUpdateReadiness, "(", bVar, ", ", JSON.stringify(op.operationId), "),")
					} else {
						out('{ kind: "requires-until", operation: ', JSON.stringify(op.operationId), " },")
					}
				})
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

	const emitPromiseOperation = (op: SurfaceOperation, effectClsName: string): void => {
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
						out("params?: { readonly after?: number | undefined },")
						out(
							"options?: ",
							kind === "unknown" ? AnyPromiseStreamOptions : PromiseStreamOptions,
							kind === "events" ? " & { readonly event_deltas?: undefined }," : ",",
						)
					})
					out(
						"): ",
						EventStreamPromise,
						"<",
						IsoDateTimes,
						"<",
						kind === "unknown"
							? EndpointSseEvent
							: kind === "previews"
								? SessionStreamEvent
								: SessionEvent,
						...(kind === "unknown" ? ["<", g, ", ", e, ">"] : []),
						">>",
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
					if (op.sse?.cursorParam !== undefined) {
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
				out("options?: ", AnyPromiseStreamOptions, ",")
			})
			out(
				"): ",
				EventStreamPromise,
				"<",
				IsoDateTimes,
				"<",
				EndpointSseEvent,
				"<",
				g,
				", ",
				e,
				">>> {",
			)
			out.indent(() => {
				out(
					"return ",
					executeSseStreamPromise,
					"(this.#runtime, options, (effectRuntime, effectStreamOpts) =>",
				)
				out.indent(() => {
					out("new ", effectClsName, "(effectRuntime).", op.methodName, "(")
					out.indent(() => {
						for (const pa of pathArgs) {
							out(pa.argName, ",")
						}
						if (op.queryParams.length > 0 || op.sse?.cursorParam !== undefined) {
							out("params,")
						}
						out("effectStreamOpts,")
					})
					out("),")
				})
				out(")")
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
					">>",
					",",
				)
				out("options?: ", PromiseRequestOptions, keyType, ",")
			})
			out(
				"): ",
				PagePromise,
				"<",
				CursorPage,
				"<",
				ItemOf,
				"<",
				EndpointJsonSuccess,
				"<",
				g,
				", ",
				e,
				">>>, ",
				ItemOf,
				"<",
				EndpointJsonSuccess,
				"<",
				g,
				", ",
				e,
				">>> {",
			)
			out.indent(() => {
				out("const query = snapshotPaginationQuery(params)")
				out("return ", executePaginatedPromise, "(")
				out.indent(() => {
					out("this.#runtime,")
					out("query?.page,")
					out("options,")
					out("(effectRuntime, page, effectOpts) =>")
					out.indent(() => {
						out("new ", effectClsName, "(effectRuntime).", op.methodName, "(")
						out.indent(() => {
							for (const pa of pathArgs) {
								out(pa.argName, ",")
							}
							out("{")
							out.indent(() => {
								out("...query,")
								out("...(page === undefined ? {} : { page }),")
							})
							out("},")
							out("{ ...effectOpts, withResponse: true },")
						})
						out("),")
					})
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
		const emitSignature = (form: "ownerOption" | "legacy" | "implementation") => {
			if (nested !== undefined && form !== "legacy") {
				if (op.hasBody && form === "implementation") {
					emitOwnerBodyArguments(op, nested, PromiseRequestOptions, keyType)
					return
				}
				nestedArguments(op, nested, form)
			} else {
				for (const pa of pathArgs) {
					out(pa.argName, ": ", PathParam, "<", g, ", ", e, ", ", JSON.stringify(pa.wireName), ">,")
				}
			}
			if (hasBodyOnly && !(nested !== undefined && form === "ownerOption")) {
				out("params", op.bodyRequired ? "" : "?", ": ", RequestBody, "<", g, ", ", e, ">,")
			} else if (hasQueryOnly) {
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
					">>",
					",",
				)
			} else if (hasBodyAndQuery) {
				out("body", op.bodyRequired ? "" : "?", ": ", RequestBody, "<", g, ", ", e, ">,")
				out(
					"query",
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
			}
			if (op.requiresIdempotencyKey) {
				out("options: ", PromiseRequestOptions, " & { readonly idempotencyKey: string },")
			} else {
				out("options?: ", PromiseRequestOptions, keyType, ",")
			}
		}
		const emitPromiseSignature = (
			form: "ownerOption" | "legacy" | "implementation",
			implementation: boolean,
		) => {
			out(op.methodName, "(")
			out.indent(() => emitSignature(form))
			out(
				"): ",
				APIPromise,
				"<",
				EndpointJsonSuccess,
				"<",
				g,
				", ",
				e,
				">>",
				implementation ? " {" : "",
			)
		}
		out("/** ", docText, " */")
		if (nested !== undefined) {
			emitPromiseSignature("ownerOption", false)
			emitPromiseSignature("legacy", false)
		}
		emitPromiseSignature("implementation", true)
		out.indent(() => {
			if (nested !== undefined) {
				normalizeNested(op, nested, false)
			}
			out("return ", executeUnaryPromise, "(this.#runtime, options, (effectRuntime, effectOpts) =>")
			out.indent(() => {
				out("new ", effectClsName, "(effectRuntime).", op.methodName, "(")
				out.indent(() => {
					for (const pa of pathArgs) {
						out(pa.argName, ",")
					}
					if (hasBodyOnly || hasQueryOnly) {
						out("params,")
					} else if (hasBodyAndQuery) {
						out("body,")
						out("query,")
					}
					out(
						op.requiresIdempotencyKey
							? "{ ...effectOpts, idempotencyKey: options?.idempotencyKey, withResponse: true },"
							: "{ ...effectOpts, withResponse: true },",
					)
				})
				out("),")
			})
			out(")")
		})
		out("}")
		out()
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

	for (const node of groupNodes) {
		const clsName = promiseClassName(node)
		const effectClsName = effectClassName(node)
		out("export class ", clsName, " {")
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
			out()
			for (const op of node.operations) {
				emitPromiseOperation(op, effectClsName)
			}
		})
		out("}")
		out()
	}

	out("export class PromiseResources {")
	out.indent(() => {
		if (root.operations.length > 0) {
			out("readonly #runtime: ", PromiseSdkRuntime)
		}
		for (const child of root.children) {
			out("readonly ", child.name, ": ", promiseClassName(child))
		}
		out()
		out("constructor(runtime: ", PromiseSdkRuntime, ") {")
		out.indent(() => {
			if (root.operations.length > 0) {
				out("this.#runtime = runtime")
			}
			for (const child of root.children) {
				out("this.", child.name, " = new ", promiseClassName(child), "(runtime)")
			}
		})
		out("}")
		if (root.operations.length > 0) {
			out()
			for (const op of root.operations) {
				emitPromiseOperation(op, "EffectResources")
			}
		}
	})
	out("}")

	return {
		path: "Resources.ts",
		content: cleanGeneratedHeader(out.content),
	}
}

const pathArgEntry = (pa: { readonly wireName: string; readonly argName: string }): string =>
	pa.wireName === pa.argName ? pa.argName : `${JSON.stringify(pa.wireName)}: ${pa.argName}`

export const generateSdkFiles = (forge: Forge): ReadonlyArray<GeneratedFile> => {
	const catalog = buildSurfaceCatalog(forge)
	return [
		generateOperationBindingsFile(catalog.operations),
		generateFetchBindingsFile(catalog.operations),
		generateResourcesFile(catalog.root, catalog.operations),
	]
}
