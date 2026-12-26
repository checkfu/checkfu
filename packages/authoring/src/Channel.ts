import { CreateInboundChannel } from "@checkfu/sdk/Api"
import * as Schema from "effect/Schema"

const EnvironmentVariable = Schema.String.check(
	Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u, {
		expected:
			"the name of an environment variable, such as TELEGRAM_BOT_TOKEN, without its value or a $",
	}),
).annotate({
	description:
		"Name of the environment variable that holds the secret when the project is applied.",
})

const ResourceReference = (noun: string) =>
	Schema.String.check(Schema.isMinLength(1)).annotate({
		description: `A path to the ${noun}'s file relative to this definition, or the ${noun}'s ID.`,
	})

const { fields } = CreateInboundChannel

/** A channel file: which catalog channel puts which agent on it, with its secrets named by environment variable. */
export const ChannelDefinition = Schema.Struct({
	channel: fields.type.annotate({
		description: "The catalog channel, such as telegram or slack.",
	}),
	agent: ResourceReference("agent"),
	environment: Schema.optionalKey(
		ResourceReference("environment").annotate({
			description:
				"A path to the environment's file relative to this definition, or its ID. Omit it when the project has exactly one environment.",
		}),
	),
	agent_updates: fields.agent_updates,
	senders: fields.senders,
	sender_vaults: fields.sender_vaults,
	connection_requests: fields.connection_requests,
	application_id: fields.application_id,
	team_id: fields.team_id,
	identity_id: fields.identity_id,
	space: fields.space,
	recipient: fields.recipient,
	settings: fields.settings,
	token_env: EnvironmentVariable.annotate({
		description: "Name of the environment variable that holds the bot token.",
	}),
	signing_secret_env: Schema.optionalKey(EnvironmentVariable).annotate({
		description:
			"Name of the environment variable that holds the vendor's signing secret, for a channel that needs one.",
	}),
	verification_token_env: Schema.optionalKey(EnvironmentVariable).annotate({
		description:
			"Name of the environment variable that holds the vendor's verification token, for a channel that needs one.",
	}),
})
export type ChannelDefinition = typeof ChannelDefinition.Type

/** Settings an update turns on, or off with null when the file leaves them out. */
export const channelSenderSettings = ["sender_vaults", "connection_requests"] as const

/** The fields only a create sets: changing one replaces the channel. */
export const channelCreateInputs = [
	"application_id",
	"team_id",
	"identity_id",
	"space",
	"recipient",
	"settings",
] as const

export const channelSecretSources = [
	"token_env",
	"signing_secret_env",
	"verification_token_env",
] as const

const inlineSecrets = {
	token: "token_env",
	bot_token: "token_env",
	signing_secret: "signing_secret_env",
	verification_token: "verification_token_env",
} as const satisfies Readonly<Record<string, (typeof channelSecretSources)[number]>>

const decode = Schema.decodeUnknownSync(ChannelDefinition, { onExcessProperty: "error" })

export const parseChannelDefinition = (body: Schema.JsonObject): ChannelDefinition => {
	for (const [field, source] of Object.entries(inlineSecrets)) {
		if (Object.hasOwn(body, field)) {
			throw new Error(
				`${field} would put a secret in the file. Keep it in an environment variable and name that variable with ${source}.`,
			)
		}
	}
	if (body["agent"] === undefined) {
		throw new Error(
			"Name the agent that answers on the channel with agent: a path to its file, such as ../agents/support.md, or its ID.",
		)
	}
	if (body["token_env"] === undefined) {
		throw new Error(
			"Name the environment variable that holds the bot token with token_env, such as token_env: TELEGRAM_BOT_TOKEN.",
		)
	}
	return decode(body)
}
