import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import {
	canRouteRun,
	claimRunRoute,
	settlePendingRun,
} from "../src/Automation/AutomationRunLedger.ts"
import { PositiveInt } from "../src/Automation/AutomationTypes.ts"

const observation = {
	admitted: Schema.Boolean,
	can_route_after_claim: Schema.Boolean,
	can_route_after_settlement: Schema.Boolean,
}

export class LedgerRoutingObserved extends Domain.Event("ledger.routing_observed", observation) {}

export class ObserveLedgerRouting extends Domain.Command("ObserveLedgerRouting", {
	input: {
		id: Schema.String,
		first: PositiveInt,
		last: PositiveInt,
		prior: PositiveInt,
		claim: PositiveInt,
		probe: PositiveInt,
	},
	events: [LedgerRoutingObserved],
}) {}

// An inherited ledger may already carry one route claim. The command probes the
// production conversion to explicit claims, then settles the newly claimed run.
export class AutomationLedgerRouting extends Domain.Aggregate("AutomationLedgerRouting", {
	id: Schema.String,
	state: Schema.Struct(observation),
	initial: { admitted: false, can_route_after_claim: false, can_route_after_settlement: false },
	commands: [ObserveLedgerRouting],
	keyOf: (command) => command.id,
	transitions: {
		OnlyAnOutstandingUnclaimedRunCanBeRouted: ({ command, after }) =>
			command.first > command.last ||
			after.admitted ===
				(command.first <= command.claim &&
					command.claim <= command.last &&
					command.claim !== command.prior),
		ClaimingARouteLeavesEveryOtherRunAlone: ({ command, after }) =>
			command.first > command.last ||
			after.can_route_after_claim ===
				(command.first <= command.probe &&
					command.probe <= command.last &&
					command.probe !== command.prior &&
					command.probe !== command.claim),
		SettlementDoesNotReleaseThePreviousClaim: ({ command, after }) =>
			command.first > command.last ||
			after.can_route_after_settlement ===
				(command.first <= command.probe &&
					command.probe <= command.last &&
					command.probe !== command.prior &&
					command.probe !== command.claim),
	},
	decide: {
		ObserveLedgerRouting: (_state, { first, last, prior, claim, probe }) => {
			if (first > last) {
				return []
			}
			const before = { runs: last, reported: first - 1, routed: prior }
			const admitted = canRouteRun(before, claim)
			const claimed = admitted ? claimRunRoute(before, claim) : before
			const settled = admitted ? settlePendingRun(claimed, claim) : claimed
			return [
				new LedgerRoutingObserved({
					admitted,
					can_route_after_claim: canRouteRun(claimed, probe),
					can_route_after_settlement: canRouteRun(settled, probe),
				}),
			]
		},
	},
	evolve: {
		"ledger.routing_observed": (
			_state,
			{ admitted, can_route_after_claim, can_route_after_settlement },
		) => ({
			admitted,
			can_route_after_claim,
			can_route_after_settlement,
		}),
	},
}) {}
