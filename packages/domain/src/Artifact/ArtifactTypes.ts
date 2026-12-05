import * as Schema from "effect/Schema"
import { SessionId } from "../Session/Session.id.ts"

export { ArtifactName, NonEmptyString, NonNegativeInt, PositiveInt } from "@checkfu/sdk/Schemas"

export const MANIFEST_HASH_LENGTH = 64

export const ManifestHash = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MANIFEST_HASH_LENGTH),
)

export const PublicationToken = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32))

export const ArtifactWriteRequest = Schema.String.check(Schema.isMaxLength(64))

export const ArtifactOriginSessionId = Schema.optionalKey(SessionId)
