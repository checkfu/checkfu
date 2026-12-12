import { VaultId } from "@checkfu/domain/Vault"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { signToken } from "../Session/SessionToken.ts"

export const CONNECT_TOKEN_PREFIX = "cns_tok_"

const ConnectClaims = Schema.Struct({
	workspace_id: WorkspaceId,
	vault_id: VaultId,
	services: Schema.NullOr(Schema.Array(Schema.String)),
	return_url: Schema.NullOr(Schema.String),
	exp: Schema.Finite,
})
type ConnectClaims = typeof ConnectClaims.Type

export const mintConnectToken = (claims: ConnectClaims, signingSecret: string) =>
	signToken(CONNECT_TOKEN_PREFIX, JSON.stringify(claims), signingSecret)
