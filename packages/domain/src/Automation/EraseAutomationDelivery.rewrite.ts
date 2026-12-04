import * as Domain from "@alchemy.run/domain"
import { PositiveInt } from "@checkfu/sdk/Schemas"
import { Automation } from "./Automation.aggregate.ts"
import { AutomationFired } from "./RunAutomation.command.ts"

export class EraseAutomationDelivery extends Domain.Rewrite("EraseAutomationDelivery", {
	of: Automation,
	input: { run: PositiveInt },
	events: {
		"automation.fired": (event, { run }) => {
			if (
				event.run !== run ||
				(event.delivery === undefined && event.incoming_event === undefined)
			) {
				return event
			}
			const { _tag, delivery: _delivery, incoming_event: _incoming, ...firing } = event
			return new AutomationFired({
				...firing,
				delivery_erased: true,
				// Erasures recorded before the replay fence leave the revision unchanged.
				delivery_replay_fenced: true,
			})
		},
	},
}) {}
