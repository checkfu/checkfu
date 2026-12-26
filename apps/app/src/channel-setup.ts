import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import type { FetchResult } from "@checkfu/sdk/fetch"
import { Schema } from "effect"

const ChannelInput = Schema.Literals([
	"space",
	"settings",
	"application_id",
	"identity_id",
	"recipient",
	"signing_secret",
	"verification_token",
])
type ChannelInput = typeof ChannelInput.Type

/** The parts of a catalog entry that setting up its channel reads. */
export const ChannelEntry = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	api: Schema.optionalKey(
		Schema.Struct({
			settings: Schema.Array(
				Schema.Struct({
					id: Schema.String,
					label: Schema.String,
					help: Schema.optionalKey(Schema.String),
					placeholder: Schema.optionalKey(Schema.String),
				}),
			),
			credentials: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String })),
		}),
	),
	channel: Schema.optionalKey(
		Schema.Struct({
			inputs: Schema.Array(ChannelInput),
			credential: Schema.String,
			registration: Schema.Literals(["automatic", "manual"]),
			create_without_credential: Schema.Boolean,
			pairing_codes: Schema.Boolean,
			steps: Schema.Array(Schema.String),
		}),
	),
})
export type ChannelEntry = typeof ChannelEntry.Type

export const channelEntry = ({
	id,
	name,
	api,
	channel,
}: FetchResult<"catalogEntries.retrieve">): ChannelEntry => ({
	id,
	name,
	...(api === undefined
		? {}
		: {
				api: {
					settings: api.settings.map(({ id, label, help, placeholder }) => ({
						id,
						label,
						...(help === undefined ? {} : { help }),
						...(placeholder === undefined ? {} : { placeholder }),
					})),
					credentials: api.credentials.map(({ id, label }) => ({ id, label })),
				},
			}),
	...(channel === undefined
		? {}
		: {
				channel: {
					inputs: channel.inputs,
					credential: channel.credential,
					registration: channel.registration,
					create_without_credential: channel.create_without_credential,
					pairing_codes: channel.pairing_codes,
					steps: channel.steps,
				},
			}),
})

/** The vault channel bot tokens go in when no other is chosen, as the CLI names it. */
export const CHANNEL_VAULT_NAME = "Channel credentials"
export const TOKEN_FIELD = "token"
export const ENVIRONMENT_FIELD = "environment"

export interface ChannelField {
	readonly id: string
	readonly input: ChannelInput | "api_setting"
	readonly label: string
	readonly description?: string
	readonly placeholder?: string
	readonly secret: boolean
	readonly tel: boolean
}

export type ChannelForm =
	| {
			readonly _tag: "Form"
			readonly credential: string
			readonly tokenLabel: string
			readonly fields: ReadonlyArray<ChannelField>
			readonly settingsInCreate: boolean
			readonly automatic: boolean
	  }
	| { readonly _tag: "Missing"; readonly reason: string }

const plain = (
	id: ChannelInput,
	label: string,
	description: string,
	options: { readonly secret?: boolean; readonly tel?: boolean } = {},
): ChannelField => ({
	id,
	input: id,
	label,
	description,
	secret: options.secret === true,
	tel: options.tel === true,
})

const inputField = (input: Exclude<ChannelInput, "settings">, name: string): ChannelField => {
	switch (input) {
		case "application_id":
			return plain(input, `${name} app ID`, `The ID of your app in ${name}’s developer settings.`)
		case "identity_id":
			return plain(
				input,
				`${name} account ID`,
				`The bot, page, number or account ID that ${name} names in its deliveries.`,
			)
		case "space":
			return plain(
				input,
				`${name} space`,
				`The organization, project or thread this channel covers, as ${name} names it.`,
			)
		case "recipient":
			return plain(input, "Receiving number", "The number people write to.", { tel: true })
		case "signing_secret":
			return plain(
				input,
				`${name} signing secret`,
				`Proves that deliveries came from ${name}. It is never shown again.`,
				{ secret: true },
			)
		case "verification_token":
			return plain(
				input,
				"Verification token",
				`Choose one and enter the same token in ${name}’s webhook settings. It is never shown again.`,
				{ secret: true },
			)
	}
}

/** What the form for a catalog channel asks for, read from what create still needs. */
export const channelForm = (entry: ChannelEntry): ChannelForm => {
	const requirements = entry.channel
	if (requirements === undefined) {
		return {
			_tag: "Missing",
			reason: `Checkfu cannot create a ${entry.name} channel yet: the API has no way to connect one.`,
		}
	}
	const settings = entry.api?.settings ?? []
	const settingsInCreate = requirements.inputs.includes("settings")
	if (settingsInCreate && settings.length === 0) {
		return {
			_tag: "Missing",
			reason: `A ${entry.name} channel needs settings its catalog entry does not describe, so this form cannot ask for them yet. Create it with POST /v1/inbound_channels.`,
		}
	}
	const fields = [
		...requirements.inputs.flatMap((input) =>
			input === "settings" ? [] : [inputField(input, entry.name)],
		),
		...settings.map((setting): ChannelField => ({
			id: `setting:${setting.id}`,
			input: "api_setting",
			label: setting.label,
			...(setting.help === undefined ? {} : { description: setting.help }),
			...(setting.placeholder === undefined ? {} : { placeholder: setting.placeholder }),
			secret: false,
			tel: false,
		})),
	]
	const listed = entry.api?.credentials.find(({ id }) => id === requirements.credential)
	return {
		_tag: "Form",
		credential: requirements.credential,
		tokenLabel: listed?.label ?? `${entry.name} bot token`,
		fields,
		settingsInCreate,
		automatic: requirements.registration === "automatic",
	}
}

/** Channels that need nothing at the vendor come first, then those that need the fewest inputs. */
export const channelRank = (entry: ChannelEntry): number =>
	entry.channel === undefined
		? 3
		: entry.channel.registration === "automatic"
			? entry.channel.inputs.length === 0
				? 0
				: 1
			: 2

export const orderChannels = <Entry extends ChannelEntry>(entries: ReadonlyArray<Entry>) =>
	entries.toSorted(
		(left, right) =>
			channelRank(left) - channelRank(right) ||
			(left.channel?.inputs.length ?? 0) - (right.channel?.inputs.length ?? 0) ||
			left.name.localeCompare(right.name),
	)

const refusalWords: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
	[["verification token"], "verification_token"],
	[["signing secret", "public key", "channel secret", "app secret"], "signing_secret"],
	[["application", "app id"], "application_id"],
	[["recipient", "receiving number"], "recipient"],
	[["identity", "account"], "identity_id"],
	[["space"], "space"],
	[["agent or environment", "environment"], ENVIRONMENT_FIELD],
	[["token", "credential"], TOKEN_FIELD],
]

/** The form field an API refusal concerns, or null when it names none of them. */
export const refusalField = (message: string, fields: ReadonlyArray<string>): string | null => {
	const lower = message.toLowerCase()
	for (const [words, field] of refusalWords) {
		if (fields.includes(field) && words.some((word) => lower.includes(word))) {
			return field
		}
	}
	return null
}

export const redact = (message: string, secrets: ReadonlyArray<string>) =>
	secrets
		.filter((secret) => secret !== "")
		.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), message)

export const fillSteps = (steps: ReadonlyArray<string>, url: string | undefined) =>
	steps.map((step) =>
		step.replaceAll("{events_url}", url ?? "the receiver URL shown after you connect"),
	)

/** What a channel has done so far, which a manual registration alone cannot tell. */
export interface ChannelProgress {
	readonly stepsLeft: boolean
	readonly received: boolean | "unknown"
}

export const registrationLabel = (
	status: "registered" | "manual" | "pending" | "failed" | undefined,
	vendor: string,
	{ stepsLeft, received }: ChannelProgress,
) =>
	status === "registered"
		? ({ label: `Registered with ${vendor}`, tone: "green" } as const)
		: status === "pending"
			? ({ label: `Waiting for the ${vendor} app`, tone: "yellow" } as const)
			: status === "failed"
				? ({ label: "Registration failed", tone: "red" } as const)
				: status === "manual" && received === "unknown"
					? ({ label: "Manual registration", tone: "gray" } as const)
					: status === "manual" && received
						? ({ label: "Connected", tone: "green" } as const)
						: status === "manual" && stepsLeft
							? ({ label: `Finish setup at ${vendor}`, tone: "yellow" } as const)
							: ({ label: "Ready", tone: "gray" } as const)

type ChannelEventReason = NonNullable<
	FetchResult<"inboundChannels.listEvents">["data"][number]["reason"]
>

export const channelEventReasons: Record<
	| ChannelEventReason
	| "agent_archived"
	| "workspace_paused"
	| "turn_failed"
	| "not_in_conversation",
	string
> = {
	sender_not_admitted: "the sender is not admitted",
	not_covered: "no rule covers the message",
	queue_full: "too many messages were waiting",
	reply_refused: "the vendor refused the reply",
	reply_throttled: "the vendor throttled the reply",
	reply_unavailable: "the vendor could not be reached",
	reply_unconfirmed: "the vendor did not confirm the reply",
	credential_unavailable: "the channel's credential could not be read",
	message_too_long: `the message was over ${MAX_MESSAGE_TEXT_LENGTH.toLocaleString("en-US")} characters`,
	message_expired: "the message expired before the agent answered",
	session_unavailable: "the session could not take the message",
	agent_archived: "the agent is archived",
	workspace_paused: "the workspace is paused",
	turn_failed: "the agent's turn failed or was stopped before it finished",
	not_in_conversation: "the bot is not in the chat",
}
