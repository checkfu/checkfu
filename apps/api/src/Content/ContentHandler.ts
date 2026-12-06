import { MIMEType } from "node:util"
import { MAX_ARTIFACT_DOCUMENT_BODY_BYTES } from "@checkfu/sdk/Limits"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as ByteSize from "effect/ByteSize"
import * as Digest from "effect/crypto/Digest"
import type * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Result from "effect/Result"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import type {
	ArtifactVersionNotReady,
	DataAddress,
	DataCall,
	DataReply,
	ResolvedPublication,
} from "../Api.ts"
import type { ArtifactManifest } from "../Artifacts/ArtifactFiles.ts"
import type { ArtifactReaderService, ArtifactStoreError } from "../Artifacts/ArtifactStore.ts"
import {
	CONTENT_PATH_PREFIX,
	PUBLICATION_PATH_PREFIX,
	isPublicationAddress,
	parsePublicationAddress,
	publicationOfHost,
	verifyLink,
} from "./ArtifactLink.ts"
import { DATA_HELPER, DATA_HELPER_PATH } from "./DataHelper.ts"
import { contentRange, matchesETag, requestedRange } from "./ByteRange.ts"

export const CONTENT_SECURITY_POLICY = [
	"sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock",
	"base-uri 'none'",
	"object-src 'none'",
	"form-action 'none'",
].join("; ")

export const CONTENT_HEADERS = {
	"content-security-policy": CONTENT_SECURITY_POLICY,
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
	"access-control-allow-origin": "*",
	"access-control-expose-headers": "etag, accept-ranges, content-range",
	"cross-origin-resource-policy": "cross-origin",
	"cache-control": "private, no-store",
	"x-robots-tag": "noindex",
} as const

export const PRIVATE_CONTENT_HEADERS = {
	"content-security-policy": CONTENT_SECURITY_POLICY,
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
	"cross-origin-resource-policy": "same-origin",
	"cache-control": "private, no-store",
	"x-robots-tag": "noindex",
	vary: "Authorization, X-Api-Key",
} as const

export const extractContentAuthToken = (
	headers: HttpServerRequest.HttpServerRequest["headers"],
): string | null => {
	const auth = headers.authorization
	if (typeof auth === "string") {
		const trimmed = auth.trim()
		if (/^bearer\s+/iu.test(trimmed)) {
			const token = trimmed.slice(trimmed.indexOf(" ") + 1).trim()
			if (token.length > 0) {
				return token
			}
		}
	}
	const apiKey = headers["x-api-key"]
	if (typeof apiKey === "string" && apiKey.trim().length > 0) {
		return apiKey.trim()
	}
	return null
}

const hardenPrivateResponse = (
	response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse =>
	response.pipe(
		HttpServerResponse.removeHeader("access-control-allow-origin"),
		HttpServerResponse.removeHeader("access-control-expose-headers"),
		HttpServerResponse.setHeader("cache-control", "private, no-store"),
		HttpServerResponse.setHeader("cross-origin-resource-policy", "same-origin"),
		HttpServerResponse.setHeader("vary", "Authorization, X-Api-Key"),
	)

const ALLOWED_METHODS = "GET, HEAD, OPTIONS"

const PREFLIGHT_HEADERS = {
	...CONTENT_HEADERS,
	allow: ALLOWED_METHODS,
	"access-control-allow-methods": ALLOWED_METHODS,
	"access-control-allow-headers": "*",
	"access-control-max-age": "86400",
}

const RESERVED_PREFIX = "_/"
const DATA_SEGMENT = "data"
const RETRY_AFTER_SECONDS = "60"
const COLLECTION_METHODS = "GET, POST, OPTIONS"
const DOCUMENT_METHODS = "GET, PUT, DELETE, OPTIONS"

const dataRoute = (path: string) => {
	const [, segment, collection = "", id = "", ...more] = path.split("/")
	return segment !== DATA_SEGMENT || collection === "" || more.length > 0
		? null
		: { collection, id, isDocument: path.split("/").length === 4 }
}

const dataOperation = (method: string, isDocument: boolean): DataCall["operation"] | undefined => {
	if (method === "GET") {
		return isDocument ? "get" : "list"
	}
	if (isDocument) {
		return method === "PUT" ? "put" : method === "DELETE" ? "delete" : undefined
	}
	return method === "POST" ? "add" : undefined
}

const HELPER_METHODS = "GET, HEAD, OPTIONS"
const HELPER_TYPE = "text/javascript; charset=utf-8"
const helperBytes = new TextEncoder().encode(DATA_HELPER)

const helperResponse = (method: string) => {
	if (method === "GET") {
		return HttpServerResponse.uint8Array(helperBytes, {
			status: 200,
			contentType: HELPER_TYPE,
			headers: CONTENT_HEADERS,
		})
	}
	if (method === "HEAD") {
		return HttpServerResponse.empty({
			status: 200,
			headers: {
				...CONTENT_HEADERS,
				"content-type": HELPER_TYPE,
				"content-length": String(helperBytes.byteLength),
			},
		})
	}
	return method === "OPTIONS"
		? HttpServerResponse.empty({
				status: 204,
				headers: {
					...CONTENT_HEADERS,
					allow: HELPER_METHODS,
					"access-control-allow-methods": HELPER_METHODS,
					"access-control-max-age": "86400",
				},
			})
		: HttpServerResponse.text("Method not allowed.", {
				status: 405,
				headers: { ...CONTENT_HEADERS, allow: HELPER_METHODS },
			})
}

const INDEX_FILE = "index.html"

const FILE_CACHE_CONTROL = "private, no-cache"

const plain = (status: number, message: string) =>
	HttpServerResponse.text(message, { status, headers: CONTENT_HEADERS })

const notFound = plain(404, "Not found.")

const TEXT_TYPE =
	/^(?:text\/|application\/(?:javascript|json|xml)$|image\/svg\+xml$|[^;]+\+(?:json|xml)$)/i

const withCharset = (contentType: string): string => {
	try {
		const media = new MIMEType(contentType)
		if (TEXT_TYPE.test(media.essence) && !media.params.has("charset")) {
			const appended = `${contentType}; charset=utf-8`
			const parameters = contentType.indexOf(";")
			if (parameters === -1 || new MIMEType(appended).params.has("charset")) {
				return appended
			}
			// An unterminated parameter value would consume an appended charset.
			return `${contentType.slice(0, parameters)}; charset=utf-8${contentType.slice(parameters)}`
		}
	} catch {
		return contentType
	}
	return contentType
}

const decodePath = (encoded: string): string | null => {
	try {
		return decodeURIComponent(encoded)
	} catch {
		return null
	}
}

const escapeHtml = (text: string) =>
	text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;")

const folderEntries = (manifest: ArtifactManifest, folder: string) => {
	const entries = new Set<string>()
	for (const { path } of manifest.files) {
		if (path.startsWith(folder)) {
			const rest = path.slice(folder.length)
			const slash = rest.indexOf("/")
			entries.add(slash === -1 ? rest : rest.slice(0, slash + 1))
		}
	}
	return [...entries].toSorted()
}

const folderListing = (folder: string, entries: ReadonlyArray<string>) => {
	const title = escapeHtml(`/${folder}`)
	const items = entries.map((entry) => {
		const name = entry.endsWith("/") ? entry.slice(0, -1) : entry
		const href = `${encodeURIComponent(name)}${entry.endsWith("/") ? "/" : ""}`
		return `<li><a href="${escapeHtml(href)}">${escapeHtml(entry)}</a></li>`
	})
	return `<!doctype html><meta charset="utf-8"><title>${title}</title><h1>${title}</h1><ul>${items.join("")}</ul>`
}

const utf8Encoder = new TextEncoder()
const LISTING_TYPE = "text/html; charset=utf-8"

export interface ContentRequest {
	readonly method: string
	readonly url: string
	readonly headers: HttpServerRequest.HttpServerRequest["headers"]
	readonly text: Effect.Effect<string, "too_large" | "invalid">
}

export type ContentAccessTarget =
	| {
			readonly kind: "publication"
			readonly address: string
			readonly artifactId: string
	  }
	| {
			readonly kind: "artifact_link"
			readonly artifactId: string
			readonly version: number
	  }

export const contentRequestOf = (request: HttpServerRequest.HttpServerRequest): ContentRequest => ({
	method: request.method,
	url: request.originalUrl,
	headers: request.headers,
	text: request.text.pipe(
		Effect.provideService(
			HttpIncomingMessage.MaxBodySize,
			ByteSize.bytes(MAX_ARTIFACT_DOCUMENT_BODY_BYTES),
		),
		Effect.mapError((error) =>
			error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
				? ("too_large" as const)
				: ("invalid" as const),
		),
	),
})

export const serveContent = (options: {
	readonly mac: Mac.Mac["Service"]
	readonly digest: Digest.Digest["Service"]
	readonly key: Mac.Key
	readonly store: ArtifactReaderService
	readonly resolveArtifactVersion: (
		artifactId: string,
		version: number,
	) => Effect.Effect<string | null, ArtifactStoreError | ArtifactVersionNotReady>
	readonly resolvePublication: (
		address: string,
	) => Effect.Effect<ResolvedPublication | null, ArtifactStoreError | ArtifactVersionNotReady>
	readonly artifactData: (
		address: DataAddress,
		call: DataCall,
	) => Effect.Effect<DataReply, ArtifactStoreError | ArtifactVersionNotReady>
	readonly scope: string
	readonly publishDomain?: string | undefined
	readonly nowMillis: Effect.Effect<number>
	readonly authorize?: (
		target: ContentAccessTarget,
		request: ContentRequest,
	) => Effect.Effect<HttpServerResponse.HttpServerResponse | null>
	readonly authorizePrivatePublication?: (
		token: string,
		workspaceId: WorkspaceId,
	) => Effect.Effect<boolean>
}) => {
	const {
		mac,
		digest,
		key,
		store,
		resolveArtifactVersion,
		resolvePublication,
		artifactData,
		scope,
		publishDomain,
		nowMillis,
		authorize,
		authorizePrivatePublication,
	} = options

	const enforcePrivatePublication = (
		visibility: "public" | "private",
		workspaceId: WorkspaceId,
		request: ContentRequest,
	): Effect.Effect<HttpServerResponse.HttpServerResponse | null> =>
		Effect.gen(function* () {
			if (visibility !== "private") {
				return null
			}
			const token = extractContentAuthToken(request.headers)
			const allowed =
				token !== null && authorizePrivatePublication !== undefined
					? yield* authorizePrivatePublication(token, workspaceId)
					: false
			return allowed
				? null
				: HttpServerResponse.text("Authentication required.", {
						status: 401,
						headers: {
							...PRIVATE_CONTENT_HEADERS,
							"www-authenticate": "Bearer",
						},
					})
		})

	const locate = (url: URL) => {
		const hosted = publicationOfHost(url.hostname, publishDomain)
		const prefix =
			hosted === undefined
				? [CONTENT_PATH_PREFIX, PUBLICATION_PATH_PREFIX].find((candidate) =>
						url.pathname.startsWith(candidate),
					)
				: PUBLICATION_PATH_PREFIX
		if (prefix === undefined) {
			return null
		}
		const rest =
			hosted === undefined ? url.pathname.slice(prefix.length) : `${hosted}${url.pathname}`
		const slash = rest.indexOf("/")
		return {
			prefix,
			name: slash === -1 ? rest : rest.slice(0, slash),
			path: slash === -1 ? null : decodePath(rest.slice(slash + 1)),
			isFolder: slash !== -1,
		}
	}

	const addressed = (prefix: string, name: string) =>
		Effect.gen(function* () {
			if (prefix === PUBLICATION_PATH_PREFIX) {
				const parsed = parsePublicationAddress(name)
				return parsed === null
					? null
					: {
							address: { kind: "publication" as const, address: name },
							access: {
								kind: "publication" as const,
								address: name,
								artifactId: parsed.artifactId,
							},
						}
			}
			const claims = yield* verifyLink(mac, key, name, yield* nowMillis)
			return claims === null || claims.scope !== scope
				? null
				: {
						address: { kind: "link" as const, token: name },
						access: {
							kind: "artifact_link" as const,
							artifactId: claims.artifactId,
							version: claims.version,
						},
					}
		})

	const serveData = (
		request: ContentRequest,
		url: URL,
		located: { readonly prefix: string; readonly name: string },
		path: string,
	) =>
		Effect.gen(function* () {
			if (path === DATA_HELPER_PATH) {
				return helperResponse(request.method)
			}
			const route = dataRoute(path)
			if (route === null) {
				return notFound
			}
			const methods = route.isDocument ? DOCUMENT_METHODS : COLLECTION_METHODS
			if (request.method === "OPTIONS") {
				return HttpServerResponse.empty({
					status: 204,
					headers: {
						...CONTENT_HEADERS,
						allow: methods,
						"access-control-allow-methods": methods,
						"access-control-allow-headers": "content-type, idempotency-key",
						"access-control-max-age": "86400",
					},
				})
			}
			const operation = dataOperation(request.method, route.isDocument)
			if (operation === undefined) {
				return HttpServerResponse.text("Method not allowed.", {
					status: 405,
					headers: { ...CONTENT_HEADERS, allow: methods },
				})
			}
			const found = yield* addressed(located.prefix, located.name)
			if (found === null) {
				return notFound
			}
			let isPrivate = false
			if (found.address.kind === "publication") {
				const pub = yield* resolvePublication(found.address.address)
				if (pub === null) {
					return notFound
				}
				const visibility = pub.visibility ?? "public"
				isPrivate = visibility === "private"
				const unauthorized = yield* enforcePrivatePublication(
					visibility,
					pub.workspace_id ?? DEFAULT_WORKSPACE_ID,
					request,
				)
				if (unauthorized !== null) {
					return unauthorized
				}
			}
			if (authorize !== undefined) {
				const denied = yield* authorize(found.access, request)
				if (denied !== null) {
					return denied
				}
			}
			const body = yield* Effect.result(
				operation === "add" || operation === "put" ? request.text : Effect.succeed(""),
			)
			if (Result.isFailure(body)) {
				return body.failure === "too_large"
					? plain(413, `Send at most ${MAX_ARTIFACT_DOCUMENT_BODY_BYTES} bytes.`)
					: plain(400, "Could not read the request body.")
			}
			const reply = yield* artifactData(found.address, {
				operation,
				collection: route.collection,
				id: route.id,
				body: body.success,
				page: url.searchParams.get("page") ?? "",
				limit: url.searchParams.get("limit") ?? "",
				idempotency_key: request.headers["idempotency-key"] ?? "",
				caller: request.headers["cf-connecting-ip"] ?? "",
			})
			const dataResponse = HttpServerResponse.text(reply.body, {
				status: reply.status,
				contentType: "application/json",
				headers:
					reply.status === 429
						? {
								...CONTENT_HEADERS,
								"retry-after": RETRY_AFTER_SECONDS,
								"access-control-expose-headers": "retry-after",
							}
						: CONTENT_HEADERS,
			})
			return isPrivate ? hardenPrivateResponse(dataResponse) : dataResponse
		})

	const target = (prefix: string, name: string) =>
		Effect.gen(function* () {
			if (prefix === PUBLICATION_PATH_PREFIX) {
				if (!isPublicationAddress(name)) {
					return null
				}
				const found = yield* resolvePublication(name)
				return found === null
					? null
					: {
							access: {
								kind: "publication" as const,
								address: name,
								artifactId: found.artifact_id,
							},
							manifest: found.manifest,
							visibility: found.visibility ?? ("public" as const),
							workspaceId: found.workspace_id ?? DEFAULT_WORKSPACE_ID,
						}
			}
			const claims = yield* verifyLink(mac, key, name, yield* nowMillis)
			if (claims === null || claims.scope !== scope) {
				return null
			}
			const manifest = yield* resolveArtifactVersion(claims.artifactId, claims.version)
			return manifest === null
				? null
				: {
						access: {
							kind: "artifact_link" as const,
							artifactId: claims.artifactId,
							version: claims.version,
						},
						manifest,
						visibility: "public" as const,
						workspaceId: DEFAULT_WORKSPACE_ID,
					}
		})

	return (request: ContentRequest): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
		Effect.gen(function* () {
			const url = URL.parse(request.url)
			const located = url === null ? null : locate(url)
			if (
				url !== null &&
				located !== null &&
				located.path !== null &&
				located.path.startsWith(RESERVED_PREFIX)
			) {
				return yield* serveData(request, url, located, located.path)
			}
			if (request.method === "OPTIONS") {
				return HttpServerResponse.empty({ status: 204, headers: PREFLIGHT_HEADERS })
			}
			if (request.method !== "GET" && request.method !== "HEAD") {
				return HttpServerResponse.text("Method not allowed.", {
					status: 405,
					headers: { ...CONTENT_HEADERS, allow: ALLOWED_METHODS },
				})
			}
			if (url === null || located === null) {
				return notFound
			}
			const toFolder = HttpServerResponse.empty({
				status: 308,
				headers: { ...CONTENT_HEADERS, location: `${url.pathname}/${url.search}` },
			})
			if (!located.isFolder) {
				return located.name.length === 0 ? notFound : toFolder
			}
			const found = yield* target(located.prefix, located.name)
			const requested = located.path
			if (found === null || requested === null) {
				return notFound
			}
			const unauthorized = yield* enforcePrivatePublication(
				found.visibility,
				found.workspaceId,
				request,
			)
			if (unauthorized !== null) {
				return unauthorized
			}
			if (authorize !== undefined) {
				const denied = yield* authorize(found.access, request)
				if (denied !== null) {
					return denied
				}
			}
			const maybePrivate = (response: HttpServerResponse.HttpServerResponse) =>
				found.visibility === "private" ? hardenPrivateResponse(response) : response
			const { artifactId } = found.access
			const manifest = yield* store.getManifest(artifactId, found.manifest)
			if (manifest === null) {
				return notFound
			}
			const isFolder = requested === "" || requested.endsWith("/")
			const path = isFolder ? `${requested}${INDEX_FILE}` : requested
			const file = manifest.files.find((entry) => entry.path === path)
			if (file === undefined) {
				if (!isFolder) {
					return manifest.files.some((entry) => entry.path.startsWith(`${requested}/`))
						? maybePrivate(toFolder)
						: notFound
				}
				const entries = folderEntries(manifest, requested)
				if (entries.length === 0) {
					return notFound
				}
				const listing = utf8Encoder.encode(folderListing(requested, entries))
				return maybePrivate(
					request.method === "HEAD"
						? HttpServerResponse.empty({
								status: 200,
								headers: {
									...CONTENT_HEADERS,
									"content-type": LISTING_TYPE,
									"content-length": String(listing.byteLength),
								},
							})
						: HttpServerResponse.uint8Array(listing, {
								status: 200,
								contentType: LISTING_TYPE,
								headers: CONTENT_HEADERS,
							}),
				)
			}
			const contentType = withCharset(file.content_type)
			const typeDigest = yield* digest.digestHex(Digest.sha256, utf8Encoder.encode(contentType))
			const fileHeaders = {
				...CONTENT_HEADERS,
				"cache-control": FILE_CACHE_CONTROL,
				etag: `"${file.sha256}-${typeDigest.slice(0, 16)}"`,
				"accept-ranges": "bytes",
			}
			if (matchesETag(request.headers["if-none-match"], fileHeaders.etag)) {
				return maybePrivate(HttpServerResponse.empty({ status: 304, headers: fileHeaders }))
			}
			if (request.method === "HEAD") {
				return (yield* store.hasBlob(artifactId, file.sha256))
					? maybePrivate(
							HttpServerResponse.empty({
								status: 200,
								headers: {
									...fileHeaders,
									"content-type": contentType,
									"content-length": String(file.size),
								},
							}),
						)
					: notFound
			}
			const range = requestedRange(
				request.headers.range,
				request.headers["if-range"],
				fileHeaders.etag,
				file.size,
			)
			if (range === "unsatisfiable") {
				return maybePrivate(
					HttpServerResponse.empty({
						status: 416,
						headers: { ...fileHeaders, "content-range": `bytes */${file.size}` },
					}),
				)
			}
			const body = yield* store.blobStream(artifactId, file.sha256, range)
			if (body === null) {
				return notFound
			}
			return maybePrivate(
				HttpServerResponse.stream(body, {
					status: range === undefined ? 200 : 206,
					contentType,
					contentLength: range?.length ?? file.size,
					headers:
						range === undefined
							? fileHeaders
							: { ...fileHeaders, "content-range": contentRange(range, file.size) },
				}),
			)
		}).pipe(
			Effect.catchTags({
				ArtifactStoreError: (error) =>
					Effect.as(
						Effect.logError("Artifact storage failed while serving content", error),
						plain(503, "Storage is unavailable. Try again."),
					),
				ArtifactVersionNotReady: () =>
					Effect.succeed(
						HttpServerResponse.text("This version is not ready yet. Try again.", {
							status: 503,
							headers: { ...CONTENT_HEADERS, "retry-after": "1" },
						}),
					),
			}),
		)
}
