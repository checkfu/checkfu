// Secret request fields (a vault credential's `auth.token`) take a plain string or `secret(value)`.
// `secret()` wraps the value so it never shows up in logs, errors or `toString()`; the SDK wraps a
// plain string the same way before checking the request.
import type { JsonSchema } from "effect/JsonSchema"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"

/** Wrap a secret for a request field such as a vault credential's `auth.token`. Optional: a plain string works too. */
export const secret = (value: string): Redacted.Redacted<string> => Redacted.make(value)

export type Secret = Redacted.Redacted<string>

export const SECRET_EXPECTED = "a string or secret(value) from @checkfu/sdk"

export interface SecretRule {
	readonly accepts: (value: string) => boolean
	readonly message: string
	readonly jsonSchema: JsonSchema
}

const jsonSchemaOnly = (rule: SecretRule) =>
	Schema.makeFilter((_: string) => true, { toJsonSchema: () => rule.jsonSchema })

const enforced = (rule: SecretRule) =>
	Schema.makeFilter(
		(value: Redacted.Redacted<string>) => rule.accepts(Redacted.value(value)) || rule.message,
	)

export const secretText = (
	[rule, ...rules]: readonly [SecretRule, ...ReadonlyArray<SecretRule>],
	annotations: { readonly description?: string } = {},
): Schema.Redacted<Schema.String> =>
	Schema.Redacted(
		Schema.String.annotate({
			format: "password",
			writeOnly: true,
			"x-forge-sensitive": true,
			...annotations,
		}).check(jsonSchemaOnly(rule), ...rules.map(jsonSchemaOnly)),
	)
		.annotate({ expected: SECRET_EXPECTED })
		.check(enforced(rule), ...rules.map(enforced))
