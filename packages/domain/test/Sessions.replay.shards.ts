import * as Explore from "@alchemy.run/domain/Explore"
import type * as Verify from "@alchemy.run/domain/Verify"
import { REQUIRED_REPLAY_OUTCOMES, REQUIRED_REPLAY_RULES } from "./Sessions.verify.standing.ts"

interface Shard {
	readonly index: number
	readonly count: number
}

/** `CHECKFU_REPLAY_SHARD=k/N` runs part k of N of the search; unset, it runs all of it. */
export const shardOf = (text: string | undefined): Shard | undefined => {
	if (text === undefined || text === "") {
		return undefined
	}
	const parts = text.split("/").map(Number)
	const [index = Number.NaN, count = Number.NaN] = parts
	if (
		parts.length !== 2 ||
		!Number.isInteger(index) ||
		!Number.isInteger(count) ||
		count < 1 ||
		index < 0 ||
		index >= count
	) {
		throw new Error(`CHECKFU_REPLAY_SHARD must be k/N with 0 <= k < N, not ${text}`)
	}
	return { index, count }
}

/**
 * What one part of the search found, as far as the replay test reads it: the
 * fields `Explore.undone` reads, the rules' standings and the witnesses that ran.
 */
export interface Summary {
	readonly shard?: Shard & { readonly moves: number; readonly ran: number }
	readonly explored: {
		readonly model: string
		readonly depth: number
		readonly walks: { readonly count: number }
		readonly sequences: number
		readonly states: number
		readonly truncated: boolean
		readonly complete: number
		readonly unsettled: number
		readonly unread: ReadonlyArray<{ readonly file: string; readonly line: number }>
		readonly disagreements: ReadonlyArray<string>
		readonly undecided: ReadonlyArray<{ readonly reason: string; readonly times: number }>
		readonly dead: ReadonlyArray<string>
		readonly skipped: ReadonlyArray<{ readonly policy: string }>
		readonly aside: ReadonlyArray<string>
		readonly invariants: ReadonlyArray<{
			readonly aggregate: string
			readonly name: string
			readonly kind: string
			readonly proved: boolean
			readonly broken: boolean
			readonly states: number
		}>
		readonly rules: ReadonlyArray<{
			readonly name: string
			readonly proved: boolean
			readonly broken: boolean
			readonly states: number
		}>
		readonly eventually: ReadonlyArray<{
			readonly name: string
			readonly broken: boolean
			readonly states: number
		}>
		readonly sometimes: ReadonlyArray<{
			readonly name: string
			readonly reached: boolean
			readonly states: number
		}>
		readonly followed: ReadonlyArray<string>
		readonly idle: ReadonlyArray<string>
		readonly sagas: ReadonlyArray<string>
		readonly unstarted: ReadonlyArray<string>
		readonly compared: number
	}
	readonly failures: ReadonlyArray<string>
	readonly unrun: number
	readonly replayedRules: ReadonlyArray<string>
	readonly replayedOutcomes: ReadonlyArray<string>
}

export const summarize = (report: Verify.Report): Summary => {
	const explored = report.explored
	const replayed = new Set(
		report.runs.filter((run) => run.failure === undefined).map((run) => Explore.script(run.story)),
	)
	const ruleWitnesses = new Map(report.rules.map((rule) => [rule.name, rule.story]))
	const outcomeWitnesses = new Map(
		explored.outcomes.map((outcome) => [
			`${outcome.aggregate === undefined ? "" : `${outcome.aggregate}.`}${outcome.command} ${outcome.kind === "records" ? "→" : "✗"} ${outcome.tag}`,
			outcome.story,
		]),
	)
	const ran = (witness: Parameters<typeof Explore.script>[0] | undefined) =>
		witness !== undefined && replayed.has(Explore.script(witness))
	return {
		...(explored.shard === undefined ? {} : { shard: explored.shard }),
		explored: {
			model: explored.model,
			depth: explored.depth,
			walks: { count: explored.walks.count },
			sequences: explored.sequences,
			states: explored.states,
			truncated: explored.truncated,
			complete: explored.complete,
			unsettled: explored.unsettled,
			unread: explored.unread.map((error) => ({ file: error.file, line: error.line })),
			disagreements: explored.disagreements,
			undecided: explored.undecided,
			dead: explored.dead,
			skipped: explored.skipped.map((skipped) => ({ policy: skipped.policy })),
			aside: explored.aside.map((aside) => JSON.stringify(aside)),
			invariants: explored.invariants.map((rule) => ({
				aggregate: rule.aggregate,
				name: rule.name,
				kind: rule.kind,
				proved: rule.proved,
				broken: rule.broken !== undefined,
				states: rule.states,
			})),
			rules: explored.rules.map((rule) => ({
				name: rule.name,
				proved: rule.proved,
				broken: rule.broken !== undefined,
				states: rule.states,
			})),
			eventually: explored.eventually.map((rule) => ({
				name: rule.name,
				broken: rule.broken !== undefined,
				states: rule.states,
			})),
			sometimes: explored.sometimes.map((rule) => ({
				name: rule.name,
				reached: rule.reached !== undefined,
				states: rule.states,
			})),
			followed: explored.followed,
			idle: explored.idle,
			sagas: explored.sagas,
			unstarted: explored.unstarted,
			compared: explored.agreement.compared,
		},
		failures: report.runs.flatMap((run) =>
			run.failure === undefined ? [] : [`${run.of}: ${run.failure}`],
		),
		unrun: report.unrun,
		replayedRules: REQUIRED_REPLAY_RULES.filter((name) => ran(ruleWitnesses.get(name))),
		replayedOutcomes: REQUIRED_REPLAY_OUTCOMES.filter((name) => ran(outcomeWitnesses.get(name))),
	}
}

interface Held {
	readonly proved: boolean
	readonly broken: boolean
	readonly states: number
}

const held = (rule: Held): string =>
	rule.broken ? "broken" : rule.proved ? "proved" : rule.states > 0 ? "checked" : "unseen"

/** Each rule's standing, as `Verify.report` gives it from what the search found. */
export const standingOf = (summary: Summary): Record<string, string> => {
	const { explored } = summary
	const entries: Array<readonly [string, string]> = [
		...explored.invariants.map((rule) => [`${rule.aggregate}.${rule.name}`, held(rule)] as const),
		...explored.rules.map((rule) => [`${explored.model}.${rule.name}`, held(rule)] as const),
		...explored.eventually.map(
			(rule) => [`${explored.model}.${rule.name}`, held({ ...rule, proved: false })] as const,
		),
		...explored.sometimes.map(
			(rule) => [`${explored.model}.${rule.name}`, rule.reached ? "reached" : "unreached"] as const,
		),
	]
	return Object.fromEntries(entries)
}

/** What the search left undone, as `Explore.undone` says it. */
export const undoneOf = (summary: Summary): ReadonlyArray<string> =>
	Explore.undone(summary.explored as unknown as Explore.ModelReport, {})

const union = (lists: ReadonlyArray<ReadonlyArray<string>>) => [...new Set(lists.flat())]
const everywhere = (lists: ReadonlyArray<ReadonlyArray<string>>) =>
	(lists[0] ?? []).filter((item) => lists.every((list) => list.includes(item)))
const sum = (values: ReadonlyArray<number>) => values.reduce((total, value) => total + value, 0)

/** One list of rules, one entry per key: proved only where every part proved it, seen where any saw it. */
const byKey = <A extends { readonly states: number }>(
	lists: ReadonlyArray<ReadonlyArray<A>>,
	key: (rule: A) => string,
	join: (left: A, right: A) => A,
): ReadonlyArray<A> => {
	const joined = new Map<string, A>()
	for (const rule of lists.flat()) {
		const seen = joined.get(key(rule))
		joined.set(key(rule), seen === undefined ? rule : join(seen, rule))
	}
	if (lists.some((list) => list.length !== joined.size)) {
		throw new Error("the parts of the search name different rules")
	}
	return [...joined.values()]
}

const joinHeld = <A extends Held>(a: A, b: A): A => ({
	...a,
	proved: a.proved && b.proved,
	broken: a.broken || b.broken,
	states: a.states + b.states,
})

/**
 * The parts of a sharded search as one: each part runs every sequence shorter
 * than the depth and a share of the deepest moves, so a rule is seen or reached
 * where any part saw it, proved where every part proved it, and a policy or saga
 * is idle only where no part ran it.
 */
export const merge = (parts: ReadonlyArray<Summary>): Summary => {
	const shards = parts.flatMap((part) => (part.shard === undefined ? [] : [part.shard]))
	const [first] = parts
	const [shard] = shards
	if (first === undefined || shard === undefined || shards.length !== parts.length) {
		throw new Error("every part must be a shard")
	}
	const { count, moves } = shard
	const indexes = shards.map((one) => one.index).toSorted((a, b) => a - b)
	if (
		parts.length !== count ||
		shards.some((one) => one.count !== count) ||
		indexes.some((index, at) => index !== at)
	) {
		throw new Error(`expected shards 0 to ${count - 1} once each, got ${indexes.join(", ")}`)
	}
	if (shards.some((one) => one.moves !== moves)) {
		throw new Error("the shards found different deepest moves to share out")
	}
	if (sum(shards.map((one) => one.ran)) !== moves) {
		throw new Error("the shards did not run each deepest move once between them")
	}
	const all = parts.map((part) => part.explored)
	return {
		shard: { index: 0, count, moves, ran: moves },
		explored: {
			model: first.explored.model,
			depth: first.explored.depth,
			walks: { count: Math.max(...all.map((part) => part.walks.count)) },
			sequences: sum(all.map((part) => part.sequences)),
			states: sum(all.map((part) => part.states)),
			truncated: all.some((part) => part.truncated),
			complete: Math.min(...all.map((part) => part.complete)),
			unsettled: sum(all.map((part) => part.unsettled)),
			unread: all.flatMap((part) => part.unread),
			disagreements: all.flatMap((part) => part.disagreements),
			undecided: all.flatMap((part) => part.undecided),
			dead: union(all.map((part) => part.dead)),
			skipped: union(all.map((part) => part.skipped.map((skipped) => skipped.policy))).map(
				(policy) => ({ policy }),
			),
			aside: union(all.map((part) => part.aside)),
			invariants: byKey(
				all.map((part) => part.invariants),
				(rule) => `${rule.aggregate}.${rule.name}`,
				joinHeld,
			),
			rules: byKey(
				all.map((part) => part.rules),
				(rule) => rule.name,
				joinHeld,
			),
			eventually: byKey(
				all.map((part) => part.eventually),
				(rule) => rule.name,
				(a, b) => ({ ...a, broken: a.broken || b.broken, states: a.states + b.states }),
			),
			sometimes: byKey(
				all.map((part) => part.sometimes),
				(rule) => rule.name,
				(a, b) => ({ ...a, reached: a.reached || b.reached, states: a.states + b.states }),
			),
			followed: union(all.map((part) => part.followed)),
			idle: everywhere(all.map((part) => part.idle)),
			sagas: union(all.map((part) => part.sagas)),
			unstarted: everywhere(all.map((part) => part.unstarted)),
			compared: sum(all.map((part) => part.compared)),
		},
		failures: parts.flatMap((part) => part.failures),
		unrun: sum(parts.map((part) => part.unrun)),
		replayedRules: union(parts.map((part) => part.replayedRules)),
		replayedOutcomes: union(parts.map((part) => part.replayedOutcomes)),
	}
}
