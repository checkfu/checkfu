import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { RewindAnswer, RewindRequest } from "./RewindCall.ts"

/**
 * The deployer's step of KIR-287: takes every object of a deployment back to one moment, and the
 * same way forward again. The objects are listed by Cloudflare (by id), asked through the rewind
 * worker, and the order is kept here so that nothing is set back until the way back is written
 * outside every object:
 *
 *   1. every object says where it stands and where the moment was; one that cannot ends the step,
 *      and nothing has been touched (`rewindCheck` is this step alone);
 *   2. all of those are written to the bucket, under the run's own key;
 *   3. each object is set back, and the bookmarks that undo that are written beside the first.
 *
 * Objects are set back without a restart unless asked: the restore is made as an object next
 * starts, and the code that opens it then migrates it. To go back to older code, deploy the older
 * code next, which ends every object; it starts on the restored data.
 */
export const REWIND_BATCH = 50

/** Every class that takes the rewind calls. */
export const COVERED = [
	"TenantDO",
	"RepoLineageDO",
	"SessionDO",
	"ArtifactObjects",
	"FileObjects",
	"WorkflowOutputObjects",
	"AutomationDO",
	"AutomationRunDO",
	"PiSession",
	"SessionWorkspace",
	"Connection",
] as const

/**
 * Classes that are not set back, and why that is safe: each is said on every run. Anything else
 * that holds objects and is not covered stops the step, or is named by the caller in `leave`.
 */
export const NOT_REWOUND: Readonly<Record<string, string>> = {
	SessionSandbox:
		"keeps only the machine record of its container (Sandbox/CloudflareSandboxes.do.ts:344,368), " +
		"which must match the real container, and its shape only gained a field the older code ignores (:50-53, :276)",
	EnvironmentWork: "holds nothing durable: no storage in SelfHosted/EnvironmentWork.do.ts",
	CodemodeSandbox: "holds nothing durable: no storage in Pi/PiCodemode.ts",
}

export interface RewindTarget {
	readonly class: string
	readonly id: string
}

export interface RewindPorts<E> {
	/** Every object of the deployment, by class and id. */
	readonly list: () => Effect.Effect<ReadonlyArray<RewindTarget>, E>
	/** One call to the rewind worker. */
	readonly ask: (
		request: typeof RewindRequest.Type,
	) => Effect.Effect<ReadonlyArray<RewindAnswer>, E>
	readonly note: (key: string, text: string) => Effect.Effect<void, E>
	readonly read: (key: string) => Effect.Effect<string, E>
	readonly say: (line: string) => Effect.Effect<void>
}

export class RewindNotDone extends Schema.TaggedError<
	RewindNotDone,
	{ readonly brand: unique symbol }
>()("RewindNotDone", { message: Schema.String }) {}

export interface RewindOptions {
	/** Classes whose objects are left as they are, named by the caller: they are counted and said. */
	readonly leave?: ReadonlyArray<string>
	/** End each object after it is set back so that it starts again at once. */
	readonly restart?: boolean
}

export interface RewindReport {
	readonly run: string
	readonly done: number
	readonly failed: ReadonlyArray<{
		readonly class: string
		readonly id: string
		readonly message: string
	}>
}

const key = (run: string, name: string) => `rewind/${run}/${name}.json`

const batches = <A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
	Array.from({ length: Math.ceil(items.length / REWIND_BATCH) }, (_, i) =>
		items.slice(i * REWIND_BATCH, (i + 1) * REWIND_BATCH),
	)

const counts = (targets: ReadonlyArray<RewindTarget>) => {
	const by = new Map<string, number>()
	for (const target of targets) {
		by.set(target.class, (by.get(target.class) ?? 0) + 1)
	}
	return by
}

const sorted = (
	targets: ReadonlyArray<RewindTarget>,
	leave: ReadonlyArray<string>,
	say: (line: string) => Effect.Effect<void>,
) =>
	Effect.gen(function* () {
		yield* Effect.forEach(Object.entries(NOT_REWOUND), ([name, why]) =>
			say(`not set back: ${name} (${counts(targets).get(name) ?? 0} objects): ${why}`),
		)
		const named = new Set([...Object.keys(NOT_REWOUND), ...leave])
		const covered = new Set<string>(COVERED)
		const unknown = [...counts(targets)].filter(([name]) => !covered.has(name) && !named.has(name))
		if (unknown.length > 0) {
			return yield* new RewindNotDone({
				message: `No rewind for ${unknown.map(([name, count]) => `${name} (${count})`).join(", ")}. Nothing was changed.`,
			})
		}
		yield* Effect.forEach(leave, (name) =>
			say(`left as it is, as asked: ${name} (${counts(targets).get(name) ?? 0} objects)`),
		)
		return targets.filter((target) => covered.has(target.class) && !leave.includes(target.class))
	})

const marksOf = <E>(at: number, targets: ReadonlyArray<RewindTarget>, ports: RewindPorts<E>) =>
	Effect.gen(function* () {
		const answers = yield* Effect.forEach(batches(targets), (batch) =>
			ports.ask({ phase: "marks", at, targets: batch }),
		)
		const all = answers.flat()
		const bad = all.filter(
			(answer) => !answer.ok || answer.before === undefined || answer.to === undefined,
		)
		if (bad.length > 0 || all.length !== targets.length) {
			const why =
				bad.length > 0
					? bad
							.slice(0, 5)
							.map((one) => `${one.class} ${one.id}: ${one.message ?? "no answer"}`)
							.join("; ")
					: "an object did not answer"
			return yield* new RewindNotDone({ message: `${why}. Nothing was changed.` })
		}
		return all.flatMap((answer) =>
			answer.before === undefined || answer.to === undefined
				? []
				: [{ class: answer.class, id: answer.id, before: answer.before, to: answer.to }],
		)
	})

const setBack = <E>(
	run: string,
	to: ReadonlyArray<{ readonly class: string; readonly id: string; readonly to: string }>,
	restart: boolean,
	ports: RewindPorts<E>,
) =>
	Effect.gen(function* () {
		const answers = yield* Effect.forEach(batches(to), (batch) =>
			ports.ask({ phase: "to", restart, targets: batch }),
		)
		const all = answers.flat()
		const undone = all.flatMap((answer) =>
			answer.ok && answer.undo !== undefined
				? [{ class: answer.class, id: answer.id, undo: answer.undo }]
				: [],
		)
		// written even when some failed: those that went can be taken forward again
		yield* ports.note(key(run, "undo"), JSON.stringify({ objects: undone }))
		const report: RewindReport = {
			run,
			done: undone.length,
			failed: all.flatMap((answer) =>
				answer.ok
					? []
					: [{ class: answer.class, id: answer.id, message: answer.message ?? "failed" }],
			),
		}
		return report
	})

/** Reads only: where every object stands, and whether each can be set back to the moment. */
export const rewindCheck = <E>(at: number, ports: RewindPorts<E>, options: RewindOptions = {}) =>
	Effect.gen(function* () {
		const targets = yield* sorted(yield* ports.list(), options.leave ?? [], ports.say)
		const marks = yield* marksOf(at, targets, ports)
		yield* ports.say(
			`can be set back: ${[...counts(targets)].map(([name, count]) => `${name} ${count}`).join(", ")}`,
		)
		return { ok: marks.length }
	})

/** Takes every object back to `at`, the way back written first. */
export const rewindBack = <E>(
	run: string,
	at: number,
	ports: RewindPorts<E>,
	options: RewindOptions = {},
): Effect.Effect<RewindReport, RewindNotDone | E> =>
	Effect.gen(function* () {
		const targets = yield* sorted(yield* ports.list(), options.leave ?? [], ports.say)
		const marks = yield* marksOf(at, targets, ports)
		yield* ports.note(key(run, "before"), JSON.stringify({ at, objects: marks }))
		return yield* setBack(
			run,
			marks.map(({ class: name, id, to }) => ({ class: name, id, to })),
			options.restart ?? false,
			ports,
		)
	})

/** Takes the objects of an earlier run forward again, by the bookmarks that undo it. */
export const rewindForward = <E>(
	run: string,
	ports: RewindPorts<E>,
	options: Pick<RewindOptions, "restart"> = {},
): Effect.Effect<RewindReport, RewindNotDone | E> =>
	Effect.gen(function* () {
		const text = yield* ports.read(key(run, "undo"))
		const written = JSON.parse(text) as {
			readonly objects: ReadonlyArray<{
				readonly class: string
				readonly id: string
				readonly undo: string
			}>
		}
		return yield* setBack(
			`${run}-forward`,
			written.objects.map(({ class: name, id, undo }) => ({ class: name, id, to: undo })),
			options.restart ?? false,
			ports,
		)
	})
