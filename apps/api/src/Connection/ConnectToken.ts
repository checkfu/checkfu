import { VaultId } from "@checkfu/domain/Vault"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { signToken, verifyToken } from "../Session/SessionToken.ts"
import { deriveWebhookSigningSecret, WebhookSigningMasterKey } from "../Webhooks/WebhookSigning.ts"

export const CONNECT_TOKEN_PREFIX = "cns_tok_"

const ConnectClaims = Schema.Struct({
	workspace_id: WorkspaceId,
	vault_id: VaultId,
	services: Schema.NullOr(Schema.Array(Schema.String)),
	return_url: Schema.NullOr(Schema.String),
	exp: Schema.Finite,
})
type ConnectClaims = typeof ConnectClaims.Type

export const connectSigningSecret = Effect.gen(function* () {
	const mac = yield* Mac.Mac
	const { key } = yield* WebhookSigningMasterKey
	return () =>
		Effect.flatMap(key, (master) =>
			deriveWebhookSigningSecret(mac, master, {
				webhookId: "connect-session",
				secretRevision: 1,
				secretSalt: "connect-session-token",
			}),
		)
})

export const mintConnectToken = (claims: ConnectClaims, signingSecret: string) =>
	signToken(CONNECT_TOKEN_PREFIX, JSON.stringify(claims), signingSecret)

const decodeClaims = Schema.decodeUnknownOption(Schema.fromJsonString(ConnectClaims))

export const readConnectToken = async (
	token: string,
	signingSecret: string,
	nowSec: number,
): Promise<
	ConnectClaims | { readonly expired: true; readonly return_url: string | null } | null
> => {
	const payload = await verifyToken(CONNECT_TOKEN_PREFIX, token, signingSecret)
	const claims = payload === null ? null : Option.getOrNull(decodeClaims(payload))
	return claims === null || claims.exp > nowSec
		? claims
		: { expired: true, return_url: claims.return_url }
}
