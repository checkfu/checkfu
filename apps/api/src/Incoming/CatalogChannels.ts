import { channels } from "@checkfu/integrations/channels"
import type { ChannelDefinition } from "@checkfu/integrations/channels"
import { webhooks } from "@checkfu/integrations/webhooks"
import type { WebhookDefinition } from "@checkfu/integrations/webhooks"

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

export function signedDirectChannel(source: string): boolean {
	const surface = catalogChannel(source)?.surface
	return (
		surface?.credential_check !== undefined &&
		surface.messages.some(({ kind, admission }) => kind === "direct" && admission !== undefined)
	)
}
