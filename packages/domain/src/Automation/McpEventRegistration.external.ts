import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import { McpEventSubscriptionConfiguration } from "./McpEventSubscription.aggregate.ts"
import { NonNegativeInt } from "./AutomationTypes.ts"

const request = {
	subscription_id: Schema.String,
	configuration: McpEventSubscriptionConfiguration,
}

export class McpEventRegistration extends Domain.ExternalSystem("McpEventRegistration", {
	lease: {
		args: {
			...request,
			attempt: NonNegativeInt,
			expected_remote_id: Schema.NullOr(Schema.String),
		},
		success: {
			lease: Schema.NullOr(
				Schema.Struct({ remote_id: Schema.String, refresh_before: NonNegativeInt }),
			),
		},
		error: [],
	},
	remove: {
		args: { ...request, remote_id: Schema.String },
		success: { removed: Schema.Boolean },
		error: [],
	},
}) {}
