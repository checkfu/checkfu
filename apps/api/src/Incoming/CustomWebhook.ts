import { forms, fromForm } from "@checkfu/integrations/validate"
import type { ServiceDefinition } from "@checkfu/integrations/validate"

const identity = { id: "custom-webhook", name: "Custom webhook", domain: "checkfu.invalid" }
const fields = new Set(
	forms.webhook.hmac_header.fields.map(({ id }) => id).filter((id) => !Object.hasOwn(identity, id)),
)

export const customWebhook = (
	options: Readonly<Record<string, string>>,
	event?: string,
): ServiceDefinition | null => {
	if (
		!options.id_path ||
		(event !== undefined && !options.event_path) ||
		Object.keys(options).some((key) => !fields.has(key))
	) {
		return null
	}
	try {
		return fromForm("hmac_header", { ...options, ...identity })
	} catch {
		return null
	}
}
