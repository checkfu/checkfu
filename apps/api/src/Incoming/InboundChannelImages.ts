import { FileId } from "@checkfu/domain/File"
import type { MessageImage, SessionViewSnapshot } from "@checkfu/domain/Session"
import { decodeSessionOverrides } from "@checkfu/domain/Session"
import type { ChannelFile } from "@checkfu/integrations/channel-messages"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import { channelImageMediaType, MAX_CHANNEL_IMAGE_BYTES } from "../Connection/VaultChannelFile.ts"
import type { ChannelImageRequest, ChannelImageSource } from "../Connection/VaultChannelFile.ts"
import type { WorkspaceCredential } from "../Connection/WorkspaceCredentials.ts"
import { makeStoreFile } from "../Files/StoreFile.ts"
import { idempotentId } from "../Http/HttpHelpers.ts"
import { checkImageInputSupport } from "../Http/MessageImages.ts"
import { ModelImageSupport } from "../Http/ModelImageSupport.ts"
import { configuredApiCustomProviders } from "../Pi/PiCatalog.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { tenantAgentVersionToSnapshot } from "../Tenant/TenantResourceHelpers.ts"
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
			return { url: request.url, mediaType: type, size }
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

/**
 * One line for each attachment of a message that does not reach the agent, naming it and why, so
 * neither the agent nor the sender takes the message as complete. `delivered` is the one image
 * that `channelImage` chose.
 */
export const undeliveredAttachments = (
	files: ReadonlyArray<ChannelFile>,
	delivered: ChannelImageRequest | undefined,
): ReadonlyArray<string> =>
	files.flatMap((file) => {
		if (delivered !== undefined && file.request.url === delivered.url) {
			return []
		}
		const facts = [
			file.name ?? "an unnamed file",
			...(file.mediaType === null ? [] : [file.mediaType]),
			...(file.size === null ? [] : [sizeText(file.size)]),
		].join(", ")
		const image = channelImageMediaType(file.mediaType) !== undefined
		const reason = !image
			? "Only images reach the agent for now."
			: file.size !== null && file.size > MAX_CHANNEL_IMAGE_BYTES
				? `Images over ${sizeText(MAX_CHANNEL_IMAGE_BYTES)} are not delivered.`
				: delivered !== undefined
					? "One image is delivered with each message."
					: "It could not be read from the channel."
		return [`[Attachment not delivered: ${facts}. ${reason}]`]
	})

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
	const supported = Effect.fnUntraced(function* (session: SessionViewSnapshot) {
		const version = yield* tenants
			.forTenant(session.workspace_id)
			.getAgentVersionV2(session.agent_id, session.agent_version)
			.pipe(Effect.orElseSucceed(() => null))
		if (version === null) {
			return null
		}
		const agent = tenantAgentVersionToSnapshot(version)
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
		)
		return outcome.supported
	})
	const prepare = Effect.fnUntraced(function* (
		scope: ChannelImageScope,
		source: ChannelImageSource,
		file: ChannelImageRequest,
		session: SessionViewSnapshot,
		delivery: string,
	): Effect.fn.Return<MessageImage | "retry" | null> {
		const compatible = yield* supported(session)
		if (compatible !== true) {
			return compatible === null ? "retry" : null
		}
		const id = FileId.make(
			(yield* idempotentId(digest, "file", [
				"channel-image",
				scope.workspaceId,
				session.id,
				delivery,
			])).slice(0, "file_".length + 32),
		)
		const image = { file_id: id, media_type: file.mediaType }
		const old = yield* tenants.forTenant(scope.workspaceId).getFile(id)
		if (old !== null && old.status === "ready") {
			return old.workspace_id === scope.workspaceId &&
				old.content_type === file.mediaType &&
				old.size === file.size
				? image
				: null
		}
		if (old !== null && old.status === "deleted") {
			return null
		}
		const downloaded = yield* vault.file(scope, source, file, `channel-file:${id}`)
		if (downloaded.status !== "downloaded") {
			return downloaded.status === "retry" ? "retry" : null
		}
		const stillActive = Effect.flatMap(vault.active(scope), (access) =>
			access === "active" ? Effect.void : Effect.fail(access),
		)
		const access = yield* vault.active(scope)
		if (access !== "active") {
			return access === "unavailable" ? "retry" : null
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
			return outcome.failure === "ended" ? null : "retry"
		}
		if (outcome.success._tag === "Stored") {
			return image
		}
		return outcome.success._tag === "Busy" ? "retry" : null
	})
	return { prepare }
})
