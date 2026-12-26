import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

// Runs in the tenant's own Worker, so it reads only what it compares and leaves the public schemas out.
const decodeCoverage = Schema.decodeOption(
	Schema.fromJsonString(
		Schema.Struct({
			type: Schema.String,
			scope: Schema.optionalKey(
				Schema.Struct({ match: Schema.String, targets: Schema.Array(Schema.String) }),
			),
			mcp_server_url: Schema.optionalKey(Schema.String),
			allowed_hosts: Schema.optionalKey(Schema.Array(Schema.String)),
		}),
	),
)

const coverageOf = (stored: string) => Option.map(decodeCoverage(stored), canonicalJson)

/** Whether two stored authorizations are of one type and scope, whatever they send or refresh with. */
export const sameCredentialTypeAndScope = (one: string, other: string): boolean => {
	const coverage = coverageOf(one)
	return Option.isSome(coverage) && coverage.value === Option.getOrNull(coverageOf(other))
}

/** Whether two stored authorizations are the same in every field, refresh settings included. */
export const sameStoredAuth = (one: string, other: string): boolean =>
	canonicalJson(JSON.parse(one)) === canonicalJson(JSON.parse(other))
