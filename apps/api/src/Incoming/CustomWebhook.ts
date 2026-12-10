import { forms, fromForm } from "@checkfu/integrations/validate"
import type { ServiceDefinition } from "@checkfu/integrations/validate"
import type { CustomWebhookVerificationKind } from "@checkfu/sdk/InboundSources"

const identity = { id: "custom-webhook", name: "Custom webhook", domain: "checkfu.invalid" }

export const customWebhook = (
	kind: typeof CustomWebhookVerificationKind.Type,
	options: Readonly<Record<string, string>>,
	event?: string,
): ServiceDefinition | null => {
	const fields = forms.webhook[kind].fields
	if (
		!options.id_path ||
		(event !== undefined && !options.event_path) ||
		(kind === "shared_token" && Number(options.token_max_length ?? "512") < 16) ||
		Object.keys(options).some(
			(key) => Object.hasOwn(identity, key) || !fields.some(({ id }) => id === key),
		)
	) {
		return null
	}
	try {
		return fromForm(kind, { ...options, ...identity })
	} catch {
		return null
	}
}
