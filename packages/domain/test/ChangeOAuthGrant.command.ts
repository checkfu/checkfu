import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { OAuthEpoch, OAuthLifecycle } from "../src/Vault/OAuthLifecycle.ts"

export class GrantChanged extends Domain.Event("oauth_grant.changed", OAuthLifecycle.fields) {}
export class ChangeGrant extends Domain.Command("ChangeOAuthGrant", {
	input: {
		id: Schema.String,
		operation: Schema.Literals([
			"authorize",
			"code",
			"reconnect",
			"refresh",
			"refreshed",
			"lose",
			"replace",
			"erase",
		]),
		epoch: OAuthEpoch,
	},
	events: [GrantChanged],
}) {}
