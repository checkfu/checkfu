import { formMessageTransport } from "@checkfu/integrations/channel-messages"
import type { ChannelDelivery, ChannelMessage } from "@checkfu/integrations/channel-messages"
import type { InboundChannel } from "@checkfu/sdk/Api"
import { channels } from "@checkfu/integrations/channels"
import type { ChannelDefinition } from "@checkfu/integrations/channels"
import { subscriptionSetup } from "@checkfu/integrations/subscriptions"
import { forms, fromForm } from "@checkfu/integrations/validate"
import type { ServiceDefinition } from "@checkfu/integrations/validate"
import { webhookKeysUrl, webhooks } from "@checkfu/integrations/webhooks"
import type { WebhookDefinition } from "@checkfu/integrations/webhooks"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"

const channelsById: Readonly<Record<string, ChannelDefinition | undefined>> = channels
const webhooksById: Readonly<Record<string, WebhookDefinition | undefined>> = webhooks

export function channelRequiresVerificationToken(source: string): boolean {
	return Object.hasOwn(webhooksById, source) && webhooksById[source]?.handshake?.kind === "query"
}

export function catalogChannel(source: string) {
	const entry = Object.hasOwn(channelsById, source) ? channelsById[source] : undefined
	if (entry?.channel.protocol !== "catalog" || entry.surface === undefined) {
		return undefined
	}
	return { channel: entry.channel, surface: entry.surface }
}

export function tokenChannel(source: string) {
	const keys = catalogChannel(source) === undefined ? null : webhookKeysUrl(source)
	return keys === null ? undefined : { keys }
}

const channelSurface = (source: string) =>
	Object.hasOwn(channelsById, source) ? channelsById[source]?.surface : undefined

/**
 * How the server points a channel's vendor at its receiver, when the library describes doing it with
 * the channel's bot credential and no other input: with a secret the server makes (generated), or with
 * the one the channel already verifies deliveries with (held). Null when the developer registers it.
 */
export function channelRegistration(source: string): {
	readonly events: ReadonlyArray<string>
	readonly secret: "generated" | "held"
	readonly removable: boolean
} | null {
	const surface = channelSurface(source)
	const setup = surface === undefined ? null : subscriptionSetup(source)
	if (
		surface === undefined ||
		setup === null ||
		setup.credential !== surface.reply.credential ||
		(setup.secret !== "supplied" && setup.secret !== "held") ||
		// A webhook made with a secret the server keeps must be removable with the channel.
		(setup.secret === "supplied" && !setup.canRemove) ||
		setup.inputs.length > 0 ||
		setup.settings.length > 0 ||
		setup.expires ||
		setup.accountInput !== undefined ||
		setup.canActivate === true ||
		setup.requiresProvisioningAcknowledgement === true
	) {
		return null
	}
	const read = new Set(surface.messages.map(({ event }) => event))
	const events = setup.events.filter((event) => read.has(event))
	return events.length === 0
		? null
		: {
				events,
				secret: setup.secret === "supplied" ? "generated" : "held",
				removable: setup.canRemove,
			}
}

/** Whether a private conversation channel's bot check reads the installation, so none is named. */
export function channelReadsIdentity(source: string): boolean {
	const surface = catalogChannel(source)?.surface
	return (
		surface?.shared_conversation === undefined && surface?.private_conversation_check !== undefined
	)
}

type ChannelInputName =
	| "space"
	| "settings"
	| "application_id"
	| "identity_id"
	| "recipient"
	| "signing_secret"
	| "verification_token"

/**
 * What creating a catalog channel takes beyond its target and bot credential, read from the same
 * rules the create path follows. Null for a channel no create path supports.
 */
export function channelCreation(source: string): {
	readonly inputs: ReadonlyArray<ChannelInputName>
	readonly credential: string
	readonly registration: "automatic" | "manual"
	readonly manifest: boolean
	readonly actions: boolean
	readonly typing: boolean
} | null {
	const surface = channelSurface(source)
	if (surface === undefined || source === "custom") {
		return null
	}
	const registration = channelRegistration(source)
	const discord = channelsById[source]?.channel.protocol === "discord-interactions"
	const named: ReadonlyArray<ChannelInputName> | null = discord
		? []
		: tokenChannel(source) !== undefined
			? ["space"]
			: surface.credential_check !== undefined
				? ["application_id"]
				: channelReadsIdentity(source)
					? []
					: surface.shared_conversation !== undefined
						? ["identity_id", "space"]
						: formMessageTransport(source) !== null
							? ["identity_id", "recipient"]
							: surface.signed_conversation !== undefined
								? ["identity_id"]
								: null
	if (named === null) {
		return null
	}
	const proof: ReadonlyArray<ChannelInputName> =
		discord || tokenChannel(source) !== undefined || registration?.secret === "generated"
			? []
			: channelRequiresVerificationToken(source)
				? ["signing_secret", "verification_token"]
				: ["signing_secret"]
	return {
		inputs: [...named, ...proof],
		credential: surface.reply.credential,
		registration: registration === null ? "manual" : "automatic",
		manifest: surface.manifest !== undefined,
		actions: surface.actions !== undefined,
		typing: surface.typing !== undefined,
	}
}

export function signedDirectChannel(source: string): boolean {
	const surface = catalogChannel(source)?.surface
	return (
		surface?.credential_check !== undefined &&
		surface.messages.some(({ kind, admission }) => kind === "direct" && admission !== undefined)
	)
}

export function sharedChannelDelivery(
	channel: Pick<InboundChannel, "identity_id" | "space" | "bot_user_id">,
	event: ChannelDelivery,
	message: ChannelMessage,
) {
	return channel.identity_id === undefined ||
		event.proof !== "signature" ||
		event.account !== channel.identity_id ||
		message.kind !== "shared" ||
		channel.space === undefined ||
		message.space !== channel.space ||
		message.thread !== null ||
		message.sender === channel.bot_user_id ||
		message.id.length === 0 ||
		message.id.length > 512
		? null
		: { deliveryId: message.id, thread: channel.space }
}

export function customChannel(
	options: Readonly<Record<string, string>>,
): { readonly source: ServiceDefinition; readonly replyUrl: string } | undefined {
	const verifier = options["verifier"]
	const reply_url = options["reply_url"]
	if (
		(verifier !== "standard_webhooks" && verifier !== "hmac_header") ||
		options["kind"] !== "direct" ||
		!options["account"] ||
		options["thread"] !== undefined ||
		reply_url === undefined ||
		parsePublicHttpsWebhookUrl(reply_url) === null
	) {
		return undefined
	}
	const identity = { id: "custom-channel", name: "Custom channel", domain: "channel.invalid" }
	const fields = new Set(
		[...forms.channel.fields, ...forms.channel.verifiers[verifier].fields].flatMap(({ id }) =>
			Object.hasOwn(identity, id) ? [] : [id],
		),
	)
	if (Object.keys(options).some((key) => !fields.has(key))) {
		return undefined
	}
	try {
		return { source: fromForm("channel", { ...options, ...identity }), replyUrl: reply_url }
	} catch {
		return undefined
	}
}
