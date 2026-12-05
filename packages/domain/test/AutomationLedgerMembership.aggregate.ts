import * as Domain from "@alchemy.run/domain"
import * as Schema from "effect/Schema"
import {
	canRouteRun,
	claimRunRoute,
	pendingRun,
	settlePendingRun,
} from "../src/Automation/AutomationRunLedger.ts"
import { NonNegativeInt, PositiveInt } from "../src/Automation/AutomationTypes.ts"

const observation = {
	pending: Schema.Boolean,
	canRoute: Schema.Boolean,
	accepted: Schema.Boolean,
	runs: NonNegativeInt,
	reported: NonNegativeInt,
}
const initial = { pending: false, canRoute: false, accepted: false, runs: 0, reported: 0 }
const input = {
	id: Schema.String,
	runs: PositiveInt,
	reported: NonNegativeInt.check(Schema.isLessThan(Number.MAX_SAFE_INTEGER)),
	first: PositiveInt,
	last: PositiveInt,
	inheritedRoute: PositiveInt,
	run: PositiveInt,
	probe: PositiveInt,
	shape: Schema.Literals(["range", "singleton", "implicit"]),
}

export class LedgerMembershipObserved extends Domain.Event(
	"ledger.membership_observed",
	observation,
) {}
export class ObserveLedgerPointSettlement extends Domain.Command("ObserveLedgerPointSettlement", {
	input,
	events: [LedgerMembershipObserved],
}) {}
export class ObserveLedgerPointClaim extends Domain.Command("ObserveLedgerPointClaim", {
	input,
	events: [LedgerMembershipObserved],
}) {}

type Point = ObserveLedgerPointSettlement | ObserveLedgerPointClaim
const represented = (point: Point, probe: number) => {
	if (point.shape === "implicit") {
		return probe > point.reported
	}
	if (point.shape === "singleton") {
		return probe === point.first
	}
	return [point.first <= probe, probe <= point.last].every((ok) => ok)
}

// Probe a singleton, an explicit interval, or the implicit suffix in older snapshots.
const ledgerOf = (point: Point) => {
	const { runs, reported, inheritedRoute, shape, first, last } = point
	return shape === "implicit"
		? { runs, reported, routed: inheritedRoute }
		: {
				runs,
				reported,
				pending_runs: [shape === "singleton" ? first : { first, last }],
				routed_runs: [inheritedRoute],
			}
}

const available = (point: Point, probe: number, reported: number) =>
	[reported < point.runs, probe <= point.runs, represented(point, probe)].every((ok) => ok)

export class AutomationLedgerMembership extends Domain.Aggregate("AutomationLedgerMembership", {
	id: Schema.String,
	state: Schema.Struct(observation),
	initial,
	commands: [ObserveLedgerPointSettlement, ObserveLedgerPointClaim],
	keyOf: (command) => command.id,
	transitions: {
		SettlementPreservesEveryOtherEligibleIdentifier: ({ command, after }) =>
			command._tag !== "ObserveLedgerPointSettlement" ||
			after.pending ===
				[
					available(command, command.probe, command.reported + 1),
					command.probe !== command.run,
				].every((ok) => ok),
		SettlementDoesNotOpenAnotherRoute: ({ command, after }) =>
			command._tag !== "ObserveLedgerPointSettlement" ||
			after.canRoute ===
				[after.pending, command.probe !== command.inheritedRoute].every((ok) => ok),
		OnlyPendingUnclaimedIdentifiersMayBeClaimed: ({ command, after }) =>
			command._tag !== "ObserveLedgerPointClaim" ||
			after.accepted ===
				[
					available(command, command.run, command.reported),
					command.run !== command.inheritedRoute,
				].every((ok) => ok),
		ClaimPreservesPendingMembershipAndSealsItsOwnRoute: ({ command, after }) =>
			command._tag !== "ObserveLedgerPointClaim" ||
			[
				after.pending === available(command, command.probe, command.reported),
				after.canRoute ===
					[
						after.pending,
						command.probe !== command.inheritedRoute,
						[!after.accepted, command.probe !== command.run].some((ok) => ok),
					].every((ok) => ok),
			].every((ok) => ok),
		AccountingAdvancesExactlyOnSettlement: ({ command, after }) =>
			[
				after.runs === command.runs,
				after.reported ===
					command.reported + (command._tag === "ObserveLedgerPointSettlement" ? 1 : 0),
			].every((ok) => ok),
	},
	decide: {
		ObserveLedgerPointSettlement: (_, command) => {
			const after = settlePendingRun(ledgerOf(command), command.run)
			return [
				new LedgerMembershipObserved({
					pending: pendingRun(after, command.probe),
					canRoute: canRouteRun(after, command.probe),
					accepted: true,
					runs: after.runs,
					reported: after.reported,
				}),
			]
		},
		ObserveLedgerPointClaim: (_, command) => {
			const before = ledgerOf(command)
			const accepted = canRouteRun(before, command.run)
			const after = accepted ? claimRunRoute(before, command.run) : before
			return [
				new LedgerMembershipObserved({
					pending: pendingRun(after, command.probe),
					canRoute: canRouteRun(after, command.probe),
					accepted,
					runs: after.runs,
					reported: after.reported,
				}),
			]
		},
	},
	evolve: { "ledger.membership_observed": (_, { _tag, ...fields }) => fields },
}) {}
