import { FileId } from "@checkfu/domain/File"
import type { FileMount, MessageImage, SessionViewSnapshot } from "@checkfu/domain/Session"
import { decodeSessionOverrides } from "@checkfu/domain/Session"
import type { ChannelFile } from "@checkfu/integrations/channel-messages"
import { FileName, MAX_SESSION_FILES } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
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

/** What a file system takes as one name. */
const MAX_NAME_BYTES = 255
const bytesOf = (text: string) => new TextEncoder().encode(text).byteLength

/** The name cut to what a file system takes, with its ending kept. */
const fitted = (name: string) => {
	if (bytesOf(name) <= MAX_NAME_BYTES) {
		return name
	}
	const dot = name.lastIndexOf(".")
	const ending = dot > 0 && bytesOf(name.slice(dot)) <= 32 ? name.slice(dot) : ""
	let room = MAX_NAME_BYTES - bytesOf(ending)
	let kept = ""
	for (const character of name) {
		room -= bytesOf(character)
		if (room < 0) {
			break
		}
		kept += character
	}
	return kept + ending
}

/** The attachment's own name when a File and a machine can carry it, else one made safe or shorter, else `attachment`. */
export const channelFileName = (name: string | null): FileName => {
	const safe = Array.from(name ?? "", (character) => (unsafeInName(character) ? "_" : character))
		.join("")
		.replace(/^\.+/u, "")
	const short = fitted(safe)
	return isFileName(short) ? short : "attachment"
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
const unreadAttachment = (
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

/** The attachments of one waiting message, and what became of them so far. */
export interface ChannelAttachments {
	readonly deliveryId: string
	readonly receivedAt: number
	readonly file?: ChannelImageRequest
	readonly image?: MessageImage | null
	/** Says why `file` is not delivered, when `image` is null for that. */
	readonly imageLine?: string
	readonly documents?: ReadonlyArray<ChannelDocumentRequest>
	/** One line for each of `documents`, kept once they are mounted so a retry sends the same text. */
	readonly documentLines?: ReadonlyArray<string>
	/** When an attachment first could not be read for now. */
	readonly unreadSince?: number
	/** A defect while an attachment was prepared is in the log, which later tries do not repeat. */
	readonly defectLogged?: true
}

/** How long after its arrival a message waits for an attachment that cannot be read for now. The messages behind it wait too, so the time is not counted from its turn; one whose turn comes later still gets a second try, unless the first was slow. */
const ATTACHMENT_MS = 2 * 60 * 1000
const SLOW_READ_MS = 5000
/** A message this close to its own limit waits for no attachment, so that at least its text arrives. */
const ADMIT_MARGIN_MS = 60 * 1000
const LATE_ATTACHMENT = "It could not be prepared in time."

interface ChannelImageScope {
	readonly workspaceId: WorkspaceId
	readonly credential: WorkspaceCredential
	readonly authorization: string
}

/**
 * Prepares what a message carries, or says that the message waits for it. Either way `job` is the one to
 * store: the same object when nothing changed.
 */
export const makeAttachments = ({
	prepare,
	prepareDocument,
}: {
	readonly prepare: (
		scope: ChannelImageScope,
		source: ChannelImageSource,
		file: ChannelImageRequest,
		session: SessionViewSnapshot,
		delivery: string,
	) => Effect.Effect<PreparedImage | "retry">
	readonly prepareDocument: (
		scope: ChannelImageScope,
		source: ChannelImageSource,
		file: ChannelDocumentRequest,
		session: SessionViewSnapshot,
		delivery: string,
		index: number,
		readMs?: number,
	) => Effect.Effect<{ readonly line: string; readonly mount?: FileMount } | "retry">
}) =>
	Effect.fnUntraced(function* (
		scope: ChannelImageScope & { readonly channel: { readonly id: string } },
		source: ChannelImageSource,
		job: ChannelAttachments,
		session: Effect.Effect<SessionViewSnapshot | null>,
		/** When the message itself is given up. */
		expiresAt: number,
	): Effect.fn.Return<{ readonly status: "ready" | "wait"; readonly job: ChannelAttachments }> {
		let latest = job
		let defectLogged = job.defectLogged === true
		const orRetry = Effect.catchDefect((defect) => {
			if (defectLogged) {
				return Effect.succeed("retry" as const)
			}
			defectLogged = true
			return Effect.as(
				Effect.logWarning("An attachment could not be prepared", {
					channel: scope.channel.id,
					delivery: job.deliveryId,
					defect,
				}),
				"retry" as const,
			)
		})
		const triedAt = yield* Clock.currentTimeMillis
		/** Set once this try gave a slow file up: the channel waits meanwhile, so its other files get less time. */
		let readMs: number | undefined
		const waits = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			if (
				(now - job.receivedAt >= ATTACHMENT_MS &&
					(job.unreadSince !== undefined || now - triedAt >= SLOW_READ_MS)) ||
				now >= expiresAt - ADMIT_MARGIN_MS
			) {
				if (now - triedAt >= SLOW_READ_MS) {
					readMs = SLOW_READ_MS
				}
				return false
			}
			if (job.unreadSince === undefined || defectLogged !== (job.defectLogged === true)) {
				latest = {
					...latest,
					unreadSince: job.unreadSince ?? now,
					...(defectLogged ? { defectLogged } : {}),
				}
			}
			return true
		})
		if (job.file !== undefined && job.image === undefined) {
			const view = yield* session
			if (view === null) {
				return { status: "wait", job: latest }
			}
			const prepared = yield* prepare(scope, source, job.file, view, job.deliveryId).pipe(orRetry)
			if (prepared === "retry" && (yield* waits)) {
				return { status: "wait", job: latest }
			}
			latest =
				prepared !== "retry" && "image" in prepared
					? { ...latest, image: prepared.image }
					: {
							...latest,
							image: null,
							imageLine:
								prepared === "retry" ? unreadAttachment(job.file, LATE_ATTACHMENT) : prepared.line,
						}
		}
		if (job.documents !== undefined && job.documentLines === undefined) {
			const view = yield* session
			if (view === null) {
				return { status: "wait", job: latest }
			}
			const resources = [...view.resources]
			const lines: Array<string> = []
			for (const [index, document] of job.documents.entries()) {
				const prepared = yield* prepareDocument(
					scope,
					source,
					document,
					{ ...view, resources },
					job.deliveryId,
					index,
					readMs,
				).pipe(orRetry)
				if (prepared === "retry") {
					if (yield* waits) {
						return { status: "wait", job: latest }
					}
					lines.push(unreadAttachment(document, LATE_ATTACHMENT))
					continue
				}
				lines.push(prepared.line)
				if (prepared.mount !== undefined) {
					resources.push(prepared.mount)
				}
			}
			latest = { ...latest, documentLines: lines }
		}
		return { status: "ready", job: latest }
	})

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
		if (session.resources.filter(({ type }) => type === "file").length >= MAX_SESSION_FILES) {
			return {
				line: unreadAttachment(
					file,
					`This conversation already holds ${MAX_SESSION_FILES} files. Start a new thread to send more.`,
				),
			}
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
	return { attachments: makeAttachments({ prepare, prepareDocument }) }
})
