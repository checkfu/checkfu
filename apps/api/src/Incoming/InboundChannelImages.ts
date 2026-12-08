import {
	agentVersionLookupKey,
	AgentVersionByNumberView,
} from "@checkfu/domain/Agent/AgentVersionByNumberView.view"
import { File } from "@checkfu/domain/File/File.aggregate"
import { FileId } from "@checkfu/domain/File/File.id"
import type { MessageImage } from "@checkfu/domain/Session/SendUserMessage.command"
import { decodeSessionOverrides } from "@checkfu/domain/Session/SessionRuntime"
import type { SessionViewSnapshot } from "@checkfu/domain/Session/SessionView.view"
import { harnessAcceptsImages } from "@checkfu/harnesses/session-protocol"
import type { ChannelFile } from "@checkfu/integrations/channel-messages"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import { channelImageMediaType, MAX_CHANNEL_IMAGE_BYTES } from "../Connection/VaultChannelFile.ts"
import type { ChannelImageRequest, ChannelImageSource } from "../Connection/VaultChannelFile.ts"
import type { WorkspaceCredential } from "../Connection/WorkspaceCredentials.ts"
import { makeStoreFile } from "../Files/StoreFile.ts"
import { idempotentId } from "../Http/HttpHelpers.ts"
import { ModelImageSupport } from "../Http/ModelImageSupport.ts"
import { configuredApiCustomProviders, resolveCatalogModel } from "../Pi/PiCatalog.ts"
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

interface ChannelImageScope {
	readonly workspaceId: WorkspaceId
	readonly credential: WorkspaceCredential
	readonly authorization: string
}

export const makeInboundChannelImages = Effect.gen(function* () {
	const digest = yield* Digest.Digest
	const files = yield* File
	const store = yield* makeStoreFile
	const vault = yield* InboundChannelVault
	const agentVersions = yield* AgentVersionByNumberView
	const canReadImages = yield* ModelImageSupport
	const customProviders = yield* configuredApiCustomProviders
	const supported = Effect.fnUntraced(function* (session: SessionViewSnapshot) {
		const agent = Option.getOrNull(
			yield* agentVersions
				.get(agentVersionLookupKey(session.agent_id, session.agent_version))
				.pipe(Effect.orElseSucceed(Option.none)),
		)
		if (agent === null) {
			return null
		}
		if (!harnessAcceptsImages(session.runtime?.harness ?? agent.harness, "user_message")) {
			return false
		}
		const model = resolveCatalogModel(
			session.runtime?.model.id ??
				decodeSessionOverrides(session.overrides)?.model?.id ??
				agent.model.id,
			customProviders,
		)
		return model === null ? false : yield* canReadImages(model.provider, model.modelId)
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
		const old = yield* files.get(id)
		if (old.status === "ready") {
			return old.workspace_id === scope.workspaceId &&
				old.content_type === file.mediaType &&
				old.size === file.size
				? image
				: null
		}
		if (old.status === "deleted") {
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
	return { prepare, files }
})
