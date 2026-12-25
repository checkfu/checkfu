import { forms, fromForm } from "@checkfu/integrations/validate"
import type { ServiceDefinition } from "@checkfu/integrations/validate"
import type { CustomWebhookVerificationKind } from "@checkfu/sdk/InboundSources"

const identity = { id: "custom-webhook", name: "Custom webhook", domain: "checkfu.invalid" }

/** The service definition of a private webhook, or what is wrong with its options. */
export const readCustomWebhook = (
	kind: typeof CustomWebhookVerificationKind.Type,
	options: Readonly<Record<string, string>>,
	event?: string,
): ServiceDefinition | string => {
	const fields = forms.webhook[kind].fields.filter(({ id }) => !Object.hasOwn(identity, id))
	const unknown = Object.keys(options).find((key) => !fields.some(({ id }) => id === key))
	if (unknown !== undefined) {
		return `Unknown option "${unknown}". The options of ${kind} are ${fields.map(({ id }) => id).join(", ")}.`
	}
	if (kind === "shared_token" && Number(options.token_max_length ?? "512") < 16) {
		return "token_max_length: enter 16 or more"
	}
	try {
		const definition = fromForm(kind, { ...options, ...identity })
		if (!options.id_path) {
			return "id_path: enter the path of the delivery ID in the JSON body, such as data.id"
		}
		return event !== undefined && !options.event_path
			? "event_path: enter the path of the event name in the JSON body, because event is set"
			: definition
	} catch (error) {
		const reason = error instanceof Error ? error.message : "enter supported values"
		const values = fields.find(({ id }) => reason.startsWith(`${id}:`))?.options
		return values === undefined
			? reason
			: `${reason}, one of ${values.map(({ value }) => value).join(", ")}`
	}
}

export const customWebhook = (
	...input: Parameters<typeof readCustomWebhook>
): ServiceDefinition | null => {
	const read = readCustomWebhook(...input)
	return typeof read === "string" ? null : read
}
