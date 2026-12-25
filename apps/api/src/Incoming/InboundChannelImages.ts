import { FileId } from "@checkfu/domain/File"
import type { FileMount, MessageImage, SessionViewSnapshot } from "@checkfu/domain/Session"
import { decodeSessionOverrides } from "@checkfu/domain/Session"
import type { ChannelFile } from "@checkfu/integrations/channel-messages"
import { FileName } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import {
	channelImageMediaType,
	MAX_CHANNEL_DOCUMENT_BYTES,
	MAX_CHANNEL_IMAGE_BYTES,
} from "../Connection/VaultChannelFile.ts"
import type {
	ChannelDocumentRequest,
	ChannelFileRequest,
	ChannelImageRequest,
	ChannelImageSource,
} from "../Connection/VaultChannelFile.ts"
import type { WorkspaceCredential } from "../Connection/WorkspaceCredentials.ts"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import { makeStoreFile } from "../Files/StoreFile.ts"
import { idempotentId } from "../ResourceIds.ts"
import { makeMountSessionFile } from "../Session/SessionFileMount.ts"
import { checkImageInputSupport } from "../Session/ImageInputs.ts"
import { ModelImageSupport } from "../Session/ModelImageSupport.ts"
import { configuredApiCustomProviders } from "../Pi/PiCatalog.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { tenantAgentVersionToSnapshot } from "../Tenant/TenantResourceHelpers.ts"
import { agentInSession, workspaceModelOfSession } from "../Workspaces/WorkspaceModels.ts"
import { catalogChannel } from "./CatalogChannels.ts"
import { InboundChannelVault } from "./InboundChannelVault.ts"

export const channelImage = (
	source: ChannelImageSource,
	files: ReadonlyArray<ChannelFile>,
): ChannelImageRequest | undefined => {
	const credential = catalogChannel(source)?.surface.reply.credential
	if (credential === undefined) {
		return undefined
	}
	for (const file of files) {
		const type = channelImageMediaType(file.mediaType)
		const { request, size } = file
		if (
			file.credential === credential &&
			type !== undefined &&
			size !== null &&
			size > 0 &&
			size <= MAX_CHANNEL_IMAGE_BYTES &&
			request.method === "GET" &&
			request.redirect === "manual"
		) {
			return { url: request.url, mediaType: type, size, name: file.name }
		}
	}
	return undefined
}

const sizeText = (bytes: number) =>
	bytes < 1024
		? `${bytes} B`
		: bytes < 1024 * 1024
			? `${Math.round(bytes / 1024)} KB`
			: `${(bytes / (1024 * 1024)).toFixed(1)} MB`

/** The most attachments of one chat message kept as Files and mounted for the session. */
export const MAX_CHANNEL_DOCUMENTS = 8

const isFileName = Schema.is(FileName)
const unsafeInName = (character: string) => {
	const code = character.codePointAt(0) ?? 0
	return character === "/" || character === "\\" || code < 0x20 || (code >= 0x7f && code <= 0x9f)
}

/** The attachment's own name when a File can carry it, else one made safe, else `attachment`. */
export const channelFileName = (name: string | null): FileName => {
	const safe = Array.from(name ?? "", (character) => (unsafeInName(character) ? "_" : character))
		.join("")
		.replace(/^\.+/u, "")
	return isFileName(safe) ? safe : "attachment"
}

const mediaTypeOf = (value: string | null) =>
	value?.split(";", 1)[0]?.trim().toLowerCase() || "application/octet-stream"

const readable = (credential: string | undefined, file: ChannelFile) =>
	credential !== undefined &&
	file.credential === credential &&
	file.request.method === "GET" &&
	file.request.redirect === "manual"

/**
 * The attachments of a message, other than the image `channelImage` chose, that are kept as Files
 * and mounted under /mnt/session/uploads: each one the channel lets the bot read, of a known size
 * the Files API takes in one request, up to `MAX_CHANNEL_DOCUMENTS`.
 */
export const channelDocuments = (
	source: ChannelImageSource,
	files: ReadonlyArray<ChannelFile>,
	delivered: ChannelImageRequest | undefined,
): ReadonlyArray<ChannelDocumentRequest> => {
	const credential = catalogChannel(source)?.surface.reply.credential
	return files
		.flatMap((file): ReadonlyArray<ChannelDocumentRequest> => {
			const { size } = file
			return file.request.url !== delivered?.url &&
				readable(credential, file) &&
				size !== null &&
				size > 0 &&
				size <= MAX_CHANNEL_DOCUMENT_BYTES
				? [
						{
							kind: "document",
							url: file.request.url,
							mediaType: mediaTypeOf(file.mediaType),
							size,
							name: channelFileName(file.name),
						},
					]
				: []
		})
		.slice(0, MAX_CHANNEL_DOCUMENTS)
}

const facts = (name: string | null, mediaType: string | null, size: number | null) =>
	[
		name ?? "an unnamed file",
		...(mediaType === null ? [] : [mediaType]),
		...(size === null ? [] : [sizeText(size)]),
	].join(", ")

/** The line that tells the agent where an attachment kept as a File is mounted. */
export const mountedAttachment = (mountPath: string, file: ChannelDocumentRequest) =>
	`[Attachment: ${mountPath}, ${file.mediaType}, ${sizeText(file.size)}]`

/** The line for a chosen attachment that could not be read, kept, mounted or shown to the model. */
export const unreadAttachment = (
	file: ChannelFileRequest,
	reason = "It could not be read from the channel.",
) => `[Attachment not delivered: ${facts(file.name ?? null, file.mediaType, file.size)}. ${reason}]`

/**
 * One line for each attachment of a message that does not reach the agent, naming it and why, so
 * neither the agent nor the sender takes the message as complete. `delivered` is the one image
 * that `channelImage` chose and `documents` those `channelDocuments` chose.
 */
export const undeliveredAttachments = (
	files: ReadonlyArray<ChannelFile>,
	delivered: ChannelImageRequest | undefined,
	documents: ReadonlyArray<ChannelDocumentRequest>,
): ReadonlyArray<string> => {
	const chosen = new Set([delivered?.url, ...documents.map(({ url }) => url)])
	return files.flatMap((file) => {
		if (chosen.has(file.request.url)) {
			return []
		}
		const reason =
			file.size !== null && file.size > MAX_CHANNEL_DOCUMENT_BYTES
				? `Files over ${sizeText(MAX_CHANNEL_DOCUMENT_BYTES)} are not delivered.`
				: documents.length === MAX_CHANNEL_DOCUMENTS && file.size !== null && file.size > 0
					? `At most ${MAX_CHANNEL_DOCUMENTS} files are delivered with each message.`
					: "It could not be read from the channel."
		return [`[Attachment not delivered: ${facts(file.name, file.mediaType, file.size)}. ${reason}]`]
	})
}

/** The image a message carries, or the line that says why it does not. */
type PreparedImage = { readonly image: MessageImage } | { readonly line: string }

interface ChannelImageScope {
	readonly workspaceId: WorkspaceId
	readonly credential: WorkspaceCredential
	readonly authorization: string
}

export const makeInboundChannelImages = Effect.gen(function* () {
	const digest = yield* Digest.Digest
	const tenants = yield* TenantClient
	const store = yield* makeStoreFile
	const vault = yield* InboundChannelVault
	const canReadImages = yield* ModelImageSupport
	const customProviders = yield* configuredApiCustomProviders
	const savedProviders = yield* ProviderCredentialRegistry
	const mountFile = yield* makeMountSessionFile
	const supported = Effect.fnUntraced(function* (session: SessionViewSnapshot) {
		const version = yield* tenants
			.forTenant(session.workspace_id)
			.getAgentVersionV2(session.agent_id, session.agent_version)
			.pipe(Effect.orElseSucceed(() => null))
		if (version === null) {
			return null
		}
		const agent = agentInSession(
			tenantAgentVersionToSnapshot(version),
			yield* workspaceModelOfSession(tenants, session, version.model_id),
		)
		const modelId =
			session.runtime?.model.id ??
			decodeSessionOverrides(session.overrides)?.model?.id ??
			agent.model.id
		const outcome = yield* checkImageInputSupport(
			session.runtime?.harness ?? agent.harness,
			modelId,
			"user_message",
			customProviders,
			session.workspace_id,
			canReadImages,
		).pipe(Effect.provideService(ProviderCredentialRegistry, savedProviders))
		return outcome.supported
	})
	const prepare = Effect.fnUntraced(function* (
		scope: ChannelImageScope,
		source: ChannelImageSource,
		file: ChannelImageRequest,
		session: SessionViewSnapshot,
		delivery: string,
	): Effect.fn.Return<PreparedImage | "retry"> {
		const compatible = yield* supported(session)
		if (compatible !== true) {
			return compatible === null
				? "retry"
				: { line: unreadAttachment(file, "The model does not take images.") }
		}
		const id = FileId.make(
			(yield* idempotentId(digest, "file", [
				"channel-image",
				scope.workspaceId,
				session.id,
				delivery,
			])).slice(0, "file_".length + 32),
		)
		const image = { image: { file_id: id, media_type: file.mediaType } }
		const unread = { line: unreadAttachment(file) }
		const old = yield* tenants.forTenant(scope.workspaceId).getFile(id)
		if (old !== null && old.status === "ready") {
			return old.workspace_id === scope.workspaceId &&
				old.content_type === file.mediaType &&
				old.size === file.size
				? image
				: unread
		}
		if (old !== null && old.status === "deleted") {
			return unread
		}
		const downloaded = yield* vault.file(scope, source, file, `channel-file:${id}`)
		if (downloaded.status !== "downloaded") {
			return downloaded.status === "retry" ? "retry" : unread
		}
		const stillActive = Effect.flatMap(vault.active(scope), (access) =>
			access === "active" ? Effect.void : Effect.fail(access),
		)
		const access = yield* vault.active(scope)
		if (access !== "active") {
			return access === "unavailable" ? "retry" : unread
		}
		const outcome = yield* store(
			{
				id,
				workspace_id: scope.workspaceId,
				filename: `attachment.${file.mediaType.split("/")[1]}`,
				content_type: file.mediaType,
				origin: null,
				body: Stream.succeed(downloaded.bytes),
				size: file.size,
			},
			{ beforeCommit: stillActive },
		).pipe(Effect.result)
		if (Result.isFailure(outcome)) {
			return outcome.failure === "ended" ? unread : "retry"
		}
		if (outcome.success._tag === "Stored") {
			return image
		}
		return outcome.success._tag === "Busy" ? "retry" : unread
	})
	/**
	 * Keeps one chat attachment as a File and mounts it for the session, answering the line the
	 * message carries for it. Each step is keyed by the delivery, so a retry finds what it did.
	 */
	const prepareDocument = Effect.fnUntraced(function* (
		scope: ChannelImageScope,
		source: ChannelImageSource,
		file: ChannelDocumentRequest,
		session: Pick<SessionViewSnapshot, "id" | "workspace_id" | "resources">,
		delivery: string,
		index: number,
		/** How long the channel's file host may take to answer; its own time limit when left out. */
		readMs?: number,
	): Effect.fn.Return<{ readonly line: string; readonly mount?: FileMount } | "retry"> {
		const id = FileId.make(
			(yield* idempotentId(digest, "file", [
				"channel-document",
				scope.workspaceId,
				session.id,
				delivery,
				String(index),
			])).slice(0, "file_".length + 32),
		)
		const mounted = session.resources.find(
			(resource): resource is FileMount => resource.type === "file" && resource.file_id === id,
		)
		if (mounted !== undefined) {
			return { line: mountedAttachment(mounted.mount_path, file) }
		}
		const old = yield* tenants.forTenant(scope.workspaceId).getFile(id)
		if (old !== null && old.status === "deleted") {
			return { line: unreadAttachment(file) }
		}
		if (old !== null && old.status === "ready") {
			if (old.workspace_id !== scope.workspaceId || old.size !== file.size) {
				return { line: unreadAttachment(file) }
			}
		} else {
			const reading = vault.file(scope, source, file, `channel-file:${id}`)
			const downloaded = yield* readMs === undefined
				? reading
				: Effect.timeoutOrElse(reading, {
						duration: readMs,
						orElse: () => Effect.succeed({ status: "retry" } as const),
					})
			if (downloaded.status !== "downloaded") {
				return downloaded.status === "retry" ? "retry" : { line: unreadAttachment(file) }
			}
			const stillActive = Effect.flatMap(vault.active(scope), (access) =>
				access === "active" ? Effect.void : Effect.fail(access),
			)
			const outcome = yield* store(
				{
					id,
					workspace_id: scope.workspaceId,
					filename: file.name,
					content_type: file.mediaType,
					origin: null,
					body: Stream.succeed(downloaded.bytes),
					size: file.size,
				},
				{ beforeCommit: stillActive },
			).pipe(Effect.result)
			if (Result.isFailure(outcome)) {
				return outcome.failure === "ended" ? { line: unreadAttachment(file) } : "retry"
			}
			if (outcome.success._tag !== "Stored") {
				return outcome.success._tag === "Busy" ? "retry" : { line: unreadAttachment(file) }
			}
		}
		const mountAt = (path: string) =>
			mountFile(session, { type: "file", file_id: id, mount_path: path })
		// The name can be taken by a file that another message mounted since the session was read.
		const added = yield* mountAt(file.name).pipe(
			Effect.catchIf(
				(error) => !error.retryable,
				() => mountAt(`${id}/${file.name}`),
			),
			Effect.result,
		)
		if (Result.isFailure(added)) {
			return added.failure.retryable
				? "retry"
				: { line: unreadAttachment(file, "It could not be mounted for the session.") }
		}
		return { line: mountedAttachment(added.success.mount_path, file), mount: added.success }
	})
	return { prepare, prepareDocument }
})
