import { createHash } from "node:crypto"
import * as Schema from "effect/Schema"

export const RELEASE_TAG = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u
export const RELEASE_MANIFEST = "checkfu-release.json"
export const RELEASE_SOURCE = "checkfu-source.tar.gz"

export const ImageDigest = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u))
export const REVISION = /^[a-f0-9]{40}$/u
const Revision = Schema.String.check(Schema.isPattern(REVISION))
const Package = Schema.Struct({
	version: Schema.String,
	filename: Schema.String.check(Schema.isPattern(/^checkfu(?:-sdk)?-[\w.+-]+\.tgz$/u)),
	integrity: Schema.String.check(Schema.isPattern(/^sha512-[A-Za-z0-9+/]{86}==$/u)),
})

export const DeploymentRelease = Schema.Struct({
	version: Schema.Literal(1),
	tag: Schema.String.check(Schema.isPattern(RELEASE_TAG)),
	revision: Revision,
	source_digest: ImageDigest,
	storage_lock_digest: ImageDigest,
	workspace_image: ImageDigest,
	native_image: ImageDigest,
	cli: Package,
	sdk: Package,
	upgrade_from: Schema.Array(Revision),
	rollback_to: Schema.Array(Revision),
})

export type DeploymentRelease = typeof DeploymentRelease.Type
export const decodeRelease = Schema.decodeUnknownSync(Schema.fromJsonString(DeploymentRelease))

export const releaseAsset = (tag: string, file: string) =>
	`https://github.com/checkfu/checkfu/releases/download/${tag}/${file}`

export const sha256Digest = (input: Uint8Array) =>
	`sha256:${createHash("sha256").update(input).digest("hex")}`

export const matchesReleaseImages = (release: DeploymentRelease, image: string, native: string) =>
	image.endsWith(`@${release.workspace_image}`) && native.endsWith(`@${release.native_image}`)
