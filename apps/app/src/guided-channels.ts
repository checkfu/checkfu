import { catalogByKind } from "@checkfu/integrations/catalog"
import { hrefWith } from "./effect-ui/Navigation.ts"

/** Whether a catalog channel has a guided setup of its own in the Integration catalog. */
export const guidedChannel = (id: string) =>
	id === "custom" ||
	(catalogByKind.channel
		.find((entry) => entry.id === id)
		?.capabilities.some(
			(capability) =>
				capability.surface === "channel" &&
				(capability.formMessageSetup === true || capability.resourceSubscriptionSetup === true),
		) ??
		false)

export const guidedChannelPath = (id: string) =>
	hrefWith("/integrations", { view: "catalog", category: "channel", channel: id })
