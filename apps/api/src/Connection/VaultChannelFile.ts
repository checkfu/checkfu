import { readChannelFile } from "@checkfu/integrations/channel-messages"
import { API_CALL_TIMEOUT_MS } from "@checkfu/pi/openapi"
import type { CreateInboundChannel } from "@checkfu/sdk/Api"
import { MAX_MULTIPART_FILE_BYTES } from "@checkfu/sdk/Limits"
import { IMAGE_MEDIA_TYPES } from "@checkfu/sdk/Schemas"
import type { FileName, ImageMediaType } from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { CREDENTIAL_HEADER } from "../Workspace/MachineCredentials.ts"
import type { CredentialResolver } from "./CredentialResolver.ts"
import { makeCredentialedFetch } from "./MachineFetch.ts"
import type { SecretCustody } from "./SecretCustody.ts"
import { catalogChannel } from "../Incoming/CatalogChannels.ts"

export const MAX_CHANNEL_IMAGE_BYTES = 256 * 1024

export type ChannelImageSource = CreateInboundChannel["type"]

export interface ChannelImageRequest {
	readonly kind?: "image"
	readonly url: string
	readonly mediaType: ImageMediaType
	readonly size: number
}

/** The largest chat attachment kept as a File: what the Files API takes in one request. */
export const MAX_CHANNEL_DOCUMENT_BYTES = MAX_MULTIPART_FILE_BYTES

/** A chat attachment kept as a File and mounted for the session, whatever its type. */
export interface ChannelDocumentRequest {
	readonly kind: "document"
	readonly url: string
	readonly mediaType: string
	readonly size: number
	readonly name: FileName
}

export type ChannelFileRequest = ChannelImageRequest | ChannelDocumentRequest

export type ChannelImageDownload =
	| { readonly status: "downloaded"; readonly bytes: Uint8Array }
	| { readonly status: "refused" | "retry" }

const refused = { status: "refused" } as const
const retry = { status: "retry" } as const

export const channelImageMediaType = (value: string | null): ImageMediaType | undefined => {
	const mediaType = value?.split(";", 1)[0]?.trim().toLowerCase()
	return IMAGE_MEDIA_TYPES.find((candidate) => candidate === mediaType)
}

const matches = (bytes: Uint8Array, expected: ReadonlyArray<number>, offset = 0) =>
	expected.every((byte, index) => bytes[offset + index] === byte)

const signatures: Readonly<Record<ImageMediaType, (bytes: Uint8Array) => boolean>> = {
	"image/png": (bytes) => matches(bytes, [137, 80, 78, 71, 13, 10, 26, 10]),
	"image/jpeg": (bytes) => matches(bytes, [255, 216, 255]),
	"image/gif": (bytes) =>
		matches(bytes, [71, 73, 70, 56, 55, 97]) || matches(bytes, [71, 73, 70, 56, 57, 97]),
	"image/webp": (bytes) => matches(bytes, [82, 73, 70, 70]) && matches(bytes, [87, 69, 66, 80], 8),
}

const allowedFile = (source: ChannelImageSource, url: string): URL | null => {
	const allowed = parsePublicHttpsWebhookUrl(url)
	if (allowed === null || url.length > 2048) {
		return null
	}
	const target = new URL(allowed)
	if (target.href !== url || target.search !== "" || target.hash !== "") {
		return null
	}
	const rules = catalogChannel(source)?.surface
	if (rules === undefined) {
		return null
	}
	for (const { files, kind } of rules.messages) {
		if (kind !== "direct" || files === undefined || files.credential !== rules.reply.credential) {
			continue
		}
		const base = new URL(files.base_url)
		if (
			target.origin === base.origin &&
			target.pathname.startsWith(base.pathname) &&
			target.pathname.length > base.pathname.length &&
			!target.pathname.endsWith("/")
		) {
			return target
		}
	}
	return null
}

const readBytes = async (stream: ReadableStream<Uint8Array>, size: number) => {
	const reader = stream.getReader()
	const bytes = new Uint8Array(size)
	let offset = 0
	try {
		for (;;) {
			const item = await reader.read()
			if (item.done) {
				return offset === size ? bytes : null
			}
			if (offset + item.value.byteLength > size) {
				return null
			}
			bytes.set(item.value, offset)
			offset += item.value.byteLength
		}
	} finally {
		void reader.cancel().catch(() => undefined)
		reader.releaseLock()
	}
}

/** Private connection operation for a package-projected channel image, under the binding's existing revision. */
export const makeVaultChannelFile = (
	custody: Pick<SecretCustody, "read" | "ended"> & Partial<Pick<SecretCustody, "locked">>,
	fetchFn: typeof fetch,
	resolve: CredentialResolver,
) => {
	const send = makeCredentialedFetch(custody, fetchFn, resolve)
	return async (
		credential: string,
		authorization: string,
		source: ChannelImageSource,
		file: ChannelFileRequest,
		signal: AbortSignal,
	): Promise<ChannelImageDownload> => {
		const url = allowedFile(source, file.url)
		if (
			url === null ||
			authorization === "" ||
			!Number.isSafeInteger(file.size) ||
			file.size < 1 ||
			(file.kind === "document"
				? file.size > MAX_CHANNEL_DOCUMENT_BYTES
				: file.size > MAX_CHANNEL_IMAGE_BYTES ||
					channelImageMediaType(file.mediaType) === undefined)
		) {
			return refused
		}
		try {
			const deadline = AbortSignal.any([signal, AbortSignal.timeout(API_CALL_TIMEOUT_MS)])
			// Carry only the Vault selector into this request. The scoped transport attaches the credential.
			const request = new Request(url, {
				method: "GET",
				headers: { [CREDENTIAL_HEADER]: credential },
				redirect: "manual",
				signal: deadline,
			})
			const answer = await send(request, "binary", authorization)
			if ("refused" in answer) {
				return answer.status === 502 ? retry : refused
			}
			const { response, contentLength } = answer
			if (response.status !== 200) {
				await readChannelFile(response)
				return response.status === 429 || response.status >= 500 ? retry : refused
			}
			if (
				(file.kind !== "document" &&
					channelImageMediaType(answer.contentType) !== file.mediaType) ||
				(contentLength !== null &&
					(!/^\d+$/u.test(contentLength) || Number(contentLength) !== file.size))
			) {
				void response.body?.cancel().catch(() => undefined)
				return refused
			}
			const stream = await readChannelFile(response)
			if (stream === null) {
				return refused
			}
			const bytes = await readBytes(stream, file.size)
			if (bytes === null || (file.kind !== "document" && !signatures[file.mediaType](bytes))) {
				return refused
			}
			return { status: "downloaded", bytes }
		} catch {
			return retry
		}
	}
}
