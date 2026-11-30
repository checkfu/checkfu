import * as Schema from "effect/Schema"

export const RELEASE_TAG = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u
export const RELEASE_MANIFEST = "checkfu-release.json"
export const RELEASE_SOURCE = "checkfu-source.tar.gz"

const Digest = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u))
const Revision = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u))
const Package = Schema.Struct({
	version: Schema.String,
	filename: Schema.String.check(Schema.isPattern(/^checkfu(?:-sdk)?-[\w.+-]+\.tgz$/u)),
	integrity: Schema.String.check(Schema.isPattern(/^sha512-[A-Za-z0-9+/]{86}==$/u)),
})

export const DeploymentRelease = Schema.Struct({
	version: Schema.Literal(1),
	tag: Schema.String.check(Schema.isPattern(RELEASE_TAG)),
	revision: Revision,
	source_digest: Digest,
	storage_lock_digest: Digest,
	workspace_image: Digest,
	native_image: Digest,
	cli: Package,
	sdk: Package,
	upgrade_from: Schema.Array(Revision),
	rollback_to: Schema.Array(Revision),
})
