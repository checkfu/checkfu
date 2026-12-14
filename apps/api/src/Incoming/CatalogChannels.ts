import type { ChannelDelivery, ChannelMessage } from "@checkfu/integrations/channel-messages"
import type { InboundChannel } from "@checkfu/sdk/Api"
import { channels } from "@checkfu/integrations/channels"
import type { ChannelDefinition } from "@checkfu/integrations/channels"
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
