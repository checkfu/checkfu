import { Option, Schema } from "effect"

const AccountIds = { vault_id: Schema.NonEmptyString, credential_id: Schema.NonEmptyString }
export const AgentTestAccount = Schema.Struct({
	...AccountIds,
	server_url: Schema.String,
	vault_name: Schema.String,
	display_name: Schema.String,
})
export const agentTestAccountLabel = ({ vault_name, display_name }: typeof AgentTestAccount.Type) =>
	`${vault_name} · ${display_name}`
export const AgentTestAccounts = Schema.Record(Schema.String, AgentTestAccount)
export const SessionTestAccounts = Schema.Array(
	Schema.Struct({ ...AccountIds, server: Schema.NonEmptyString }),
)
const decodeAccounts = Schema.decodeUnknownOption(SessionTestAccounts)

export const parseSessionTestAccounts = (value: string | undefined) => {
	if (value === undefined) {
		return []
	}
	if (value.length > 8192) {
		return null
	}
	try {
		const parsed = decodeAccounts(JSON.parse(value))
		return Option.isSome(parsed) &&
			new Set(parsed.value.map(({ server }) => server)).size === parsed.value.length
			? parsed.value
			: null
	} catch {
		return null
	}
}
