import { setupSteps, webhookPollEvent } from "@checkfu/integrations/webhooks"
import { CustomWebhookVerificationKind } from "@checkfu/sdk/InboundSources"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { InboundSource } from "../effect-ui/InboundData.ts"

const styles = stylex.create({ contents: { display: "contents" } })
const finishSetup = (
	source: typeof InboundSource.Type,
	url: string,
	catalogSource?: string,
	verification?: typeof CustomWebhookVerificationKind.Type,
): ReadonlyArray<string> => {
	if (catalogSource !== undefined) {
		return webhookPollEvent(catalogSource) === null
			? setupSteps(catalogSource, { url })
			: ["Choose Set up with Vault to register this change feed."]
	}
	if (source === "webhook") {
		if (verification === "shared_token") {
			return [
				"Set the sender’s callback URL to this endpoint. Add its shared token, then send a test event using the configured token header.",
			]
		}
		if (verification === "hmac_header") {
			return [
				"Set the sender’s callback URL to this endpoint. Add its signing secret, then send a test event using the configured HMAC header.",
			]
		}
		return [
			"Configure the sender with the endpoint URL and signing secret. Send a test event signed with Standard Webhooks.",
		]
	}
	if (source === "discord") {
		return [
			"Set the application's Interactions Endpoint URL. Register the /checkfu command and test it in the selected channel.",
		]
	}
	return setupSteps(source, { url })
}

export const InboundReceiptSteps = Html.component({
	name: "InboundReceiptSteps",
	props: Schema.Struct({
		source: InboundSource,
		url: Schema.String,
		catalogSource: Schema.optionalKey(Schema.String),
		verification: Schema.optionalKey(CustomWebhookVerificationKind),
	}),
	model: Schema.Void,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => undefined,
	update: ($) => $.model,
	view: (h) =>
		h.div
			.attrs(sx(styles.contents))
			.children(
				finishSetup(h.props.source, h.props.url, h.props.catalogSource, h.props.verification).map(
					(step) => h.p.key(step).attrs(sx(ui.hint)).children(step),
				),
			),
})
