import { apiRequest } from "@checkfu/integrations/api"
import {
	channelActionRequest,
	channelActionUpdateRequest,
} from "@checkfu/integrations/channel-messages"
import type { ChannelActionMessage } from "@checkfu/integrations/channel-messages"
import {
	channels,
	discordInteractionResponses,
	discordPrivateResponse,
	interactionVerificationHeaders,
	verifyDiscordInteraction,
} from "@checkfu/integrations/channels"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

const Snowflake = Schema.String.check(Schema.isPattern(/^[0-9]{1,20}$/u))
const Token = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._~-]{3,512}$/u))
const User = Schema.Struct({ id: Snowflake })
const decodeInteraction = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			type: Schema.Finite,
			id: Schema.optionalKey(Snowflake),
			application_id: Schema.optionalKey(Snowflake),
			channel_id: Schema.optionalKey(Snowflake),
			guild_id: Schema.optionalKey(Snowflake),
			context: Schema.optionalKey(Schema.Finite),
			token: Schema.optionalKey(Token),
			member: Schema.optionalKey(Schema.Struct({ user: Schema.optionalKey(User) })),
			user: Schema.optionalKey(User),
			data: Schema.optionalKey(
				Schema.Struct({
					name: Schema.optionalKey(Schema.String),
					custom_id: Schema.optionalKey(Schema.String),
					values: Schema.optionalKey(Schema.Array(Schema.String)),
					options: Schema.optionalKey(
						Schema.Array(
							Schema.Struct({
								type: Schema.optionalKey(Schema.Finite),
								value: Schema.optionalKey(Schema.Unknown),
							}),
						),
					),
				}),
			),
		}),
	),
)
const decodeApplication = Schema.decodeUnknownOption(
	Schema.Struct({
		id: Snowflake,
		verify_key: Schema.String,
		bot: Schema.optionalKey(Schema.Struct({ id: Snowflake })),
	}),
)

// The library lists the signed timestamp first, then the signature.
const [timestampHeader = ""] = interactionVerificationHeaders
/** A command option the person types. A file, person, channel or role option holds an id as text. */
const TEXT_OPTION = 3
const TOKEN_MS = 15 * 60 * 1000
const TOKEN_MARGIN_MS = 60 * 1000
const userAgent = { host_url: "https://github.com/checkfu/checkfu", host_version: "1" }
const decoder = new TextDecoder("utf-8", { fatal: true })

export const discordMaxReplyCharacters = channels.discord.channel.maxReplyCharacters

export type DiscordInteraction =
	| { readonly kind: "ping" }
	| { readonly kind: "unsupported" }
	| {
			readonly kind: "message"
			readonly id: string
			readonly applicationId: string
			readonly channelId: string
			readonly sender: string | undefined
			readonly token: string
			readonly text: string
			readonly conversation: "direct" | "shared"
			readonly signedAt: number
			/** A component use, which may be a press of a button the agent sent. */
			readonly pressed: boolean
	  }

const json = (body: unknown) => ({
	status: 200,
	text: JSON.stringify(body),
	headers: { "content-type": "application/json" },
})
export const discordPong = json(discordInteractionResponses.pong)
export const discordDeferred = json({ type: 5 })
export const discordRefusal = (text: string) => json(discordPrivateResponse(text))

/** Verifies the signed bytes, then reads a command or component use. Null when the signature fails. */
export async function readDiscordInteraction(
	body: Uint8Array,
	headers: Headers,
	publicKey: string,
	nowMs: number,
): Promise<DiscordInteraction | null> {
	if (!(await verifyDiscordInteraction(body, headers, publicKey, nowMs))) {
		return null
	}
	let text: string
	try {
		text = decoder.decode(body)
	} catch {
		return { kind: "unsupported" }
	}
	const decoded = Option.getOrNull(decodeInteraction(text))
	if (decoded?.type === 1) {
		return { kind: "ping" }
	}
	const { id, application_id, channel_id, token, data, context, guild_id, member, user } =
		decoded ?? {}
	const said =
		decoded?.type === 2
			? (data?.options?.find(({ type }) => type === TEXT_OPTION)?.value ??
				(data?.name === undefined ? undefined : `/${data.name}`))
			: decoded?.type === 3
				? data?.values !== undefined && data.values.length > 0
					? data.values.join("\n")
					: data?.custom_id
				: undefined
	if (
		id === undefined ||
		application_id === undefined ||
		channel_id === undefined ||
		token === undefined ||
		typeof said !== "string" ||
		said.trim() === ""
	) {
		return { kind: "unsupported" }
	}
	return {
		kind: "message",
		id,
		applicationId: application_id,
		channelId: channel_id,
		sender: (member?.user ?? user)?.id,
		token,
		text: said,
		conversation:
			context === 1 || (context === undefined && guild_id === undefined) ? "direct" : "shared",
		signedAt: Number(headers.get(timestampHeader)) * 1000,
		pressed: decoded?.type === 3,
	}
}

/** Whether an interaction token received at `receivedAt` can still edit its deferred response. */
export const discordTokenUsable = (receivedAt: number, nowMs: number) =>
	nowMs - receivedAt < TOKEN_MS - TOKEN_MARGIN_MS

export const discordApplicationRequest = () =>
	apiRequest("discord", { method: "GET", path: "/api/v10/applications/@me" }, userAgent)

export const discordMessageRequest = (channelId: string, text: string) =>
	apiRequest(
		"discord",
		{
			method: "POST",
			path: `/api/v10/channels/${channelId}/messages`,
			body: { content: text, allowed_mentions: { parse: [] } },
		},
		userAgent,
	)

/** A follow-up with buttons to the interaction whose token is given. */
export const discordActionRequest = (
	applicationId: string,
	channelId: string,
	token: string,
	message: ChannelActionMessage,
) =>
	channelActionRequest(
		"discord",
		{ space: channelId, thread: token, route: applicationId },
		message,
		undefined,
		{ settings: userAgent },
	).request

/** Replaces the buttons of the message a press came from, with the press's own token. */
export const discordActionUpdateRequest = (
	applicationId: string,
	channelId: string,
	token: string,
	messageId: string,
	text: string,
) =>
	channelActionUpdateRequest(
		"discord",
		{ space: channelId, thread: token, route: applicationId },
		messageId,
		text,
		{ settings: userAgent },
	)?.request ?? null

/**
 * The application a bot token belongs to, with its public key and bot user. Null when it is not the
 * application or key the caller named.
 */
export async function readDiscordApplication(
	response: Response,
	applicationId: string | undefined,
	publicKey: string | undefined,
): Promise<{ readonly id: string; readonly publicKey: string; readonly botUser: string } | null> {
	const body: unknown = await response.json().catch(() => null)
	const application = Option.getOrNull(decodeApplication(body))
	return application !== null &&
		(applicationId === undefined || application.id === applicationId) &&
		(publicKey === undefined || application.verify_key.toLowerCase() === publicKey.toLowerCase())
		? {
				id: application.id,
				publicKey: application.verify_key,
				botUser: application.bot?.id ?? application.id,
			}
		: null
}
