import { dirname } from "node:path"
import * as Alchemist from "alchemy/Alchemist"
import { runMain } from "alchemy/Util/PlatformServices"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Prompt from "effect/cli/Prompt"
import * as Clock from "effect/Clock"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Stdio from "effect/Stdio"
import {
	DEPLOY_NATIVE_IMAGE,
	DEPLOY_SANDBOX_IMAGE,
	DEPLOY_SOURCE_REVISION,
	MANAGED_DEPLOYMENT,
	beginApply,
	confirmApply,
	markDestroy,
} from "../src/Deployment/Revision.ts"
import { CliFailure, configError, isCliFailure } from "../src/Errors.ts"
import { writeStderrLine } from "../src/TerminalOutput.ts"

interface ApplyJournal {
	readonly before: Effect.Effect<void, CliFailure>
	readonly after: Effect.Effect<void, CliFailure>
}

const journalWrite = (write: () => Promise<void>) =>
	Effect.tryPromise({
		try: write,
		catch: (error) => configError(`Could not record the deployment source: ${String(error)}`),
	})

export const deploymentJournal = (
	operation: { readonly type: "deploy" } | { readonly type: "destroy"; readonly stage: string },
	dataRoot: string,
	source: Parameters<typeof beginApply>[1],
): ApplyJournal => ({
	before: journalWrite(() =>
		operation.type === "deploy"
			? beginApply(dataRoot, source)
			: markDestroy(dataRoot, operation.stage, source, "applying"),
	),
	after: journalWrite(() =>
		operation.type === "deploy"
			? confirmApply(dataRoot, source)
			: markDestroy(dataRoot, operation.stage, source, "confirmed"),
	),
})

/** Plan and apply share one Alchemy lease; a later re-plan cannot slip past the guard. */
export const applyManagedPlan = <A>(
	plan: Alchemist.StackPlan<A>,
	operation: "deploy" | "destroy",
	yes: boolean,
	journal: ApplyJournal,
	approval = Prompt.run(
		Prompt.Confirm({
			message:
				operation === "destroy"
					? `Permanently delete "${plan.stack.stage}" and all its data?`
					: `Deploy Checkfu to "${plan.stack.stage}"?`,
			initial: false,
		}),
	).pipe(
		Effect.mapError(() => new CliFailure({ message: "Deployment cancelled.", exitCode: 130 })),
	),
) =>
	Effect.gen(function* () {
		const summary = plan.summary
		if (operation === "deploy" && summary.replace + summary.delete + summary.orphaned > 0) {
			const affected = plan.resources
				.filter(
					({ action }) => action === "replace" || action === "delete" || action === "orphaned",
				)
				.map(({ action, fqn }) => `${action} ${fqn}`)
			return yield* configError(
				`Update refused: this plan would delete or replace existing infrastructure (${affected.join(", ") || "orphaned resources"}). No application changes were applied. Review the server migration before updating. Use checkfu destroy only when you intend to delete the deployment and its data.`,
			)
		}
		yield* writeStderrLine(
			`Plan: ${summary.create} create, ${summary.update} update, ${summary.replace} replace, ${summary.delete} delete, ${summary.noop} unchanged.`,
		)
		if (!yes && Alchemist.hasChanges(plan) && !(yield* approval)) {
			return yield* new CliFailure({
				message: "Deployment cancelled. Nothing was applied.",
				exitCode: 1,
			})
		}
		const lastBackfillNote = new Map<string, number>()
		const apply = Alchemist.apply(plan).pipe(
			Alchemist.onEvent((event) => {
				if (event.type !== "apply.resource.note" && event.type !== "apply.resource.status") {
					return Effect.void
				}
				const backfill = event.id.endsWith(".DomainBackfillRun")
				if (event.type === "apply.resource.note") {
					if (!backfill || event.kind !== "status" || !event.message.startsWith("Backfilling ")) {
						return Effect.void
					}
					return Effect.gen(function* () {
						const now = yield* Clock.currentTimeMillis
						const last = lastBackfillNote.get(event.fqn)
						if (last === undefined || now - last >= 15_000) {
							lastBackfillNote.set(event.fqn, now)
							yield* writeStderrLine(event.message).pipe(Effect.ignore)
						}
					})
				}
				const status = `${event.status}: ${event.fqn}`
				const preparingIndexes =
					backfill && (event.status === "creating" || event.status === "updating")
				const detail = preparingIndexes ? "Cloudflare is preparing data indexes" : event.message
				return writeStderrLine(
					detail && (preparingIndexes || event.status === "fail")
						? `${status} (${detail})`
						: status,
				).pipe(Effect.ignore)
			}),
		)
		return yield* Effect.uninterruptibleMask((restore) =>
			journal.before.pipe(
				Effect.andThen(restore(apply)),
				Effect.tap(() => journal.after),
			),
		)
	})

const flags = {
	stage: Flag.String("stage"),
	profile: Flag.String("profile").pipe(Flag.withDefault("default")),
	envFile: Flag.String("env-file").pipe(Flag.optional),
	yes: Flag.Boolean("yes").pipe(Flag.withDefault(false)),
}

export const requirePlannedSandbox = (
	plan: Alchemist.StackPlan,
	image: string,
	nativeImage: string,
) =>
	Effect.gen(function* () {
		const managed = yield* Config.Boolean(MANAGED_DEPLOYMENT).pipe(Config.withDefault(false))
		const plannedImage = yield* Config.option(Config.String(DEPLOY_SANDBOX_IMAGE))
		const plannedNative = yield* Config.option(Config.String(DEPLOY_NATIVE_IMAGE))
		if (
			!managed ||
			!Option.contains(plannedImage, image) ||
			!Option.contains(plannedNative, nativeImage)
		) {
			return yield* configError(
				`The deployment plan changed the managed sandbox settings. Remove ${MANAGED_DEPLOYMENT} and the image overrides (${DEPLOY_SANDBOX_IMAGE}, ${DEPLOY_NATIVE_IMAGE}) from the stage .env and retry.`,
			)
		}
	}).pipe(Effect.provide(plan.context))

const operation = (name: "deploy" | "destroy") =>
	Command.make(name, flags, (input) =>
		Effect.gen(function* () {
			const stdio = yield* Stdio.Stdio
			if (!input.yes && !(yield* stdio.stdinIsTerminal)) {
				return yield* configError(
					`Run checkfu ${name} --stage ${input.stage} --yes to approve a non-interactive deployment operation.`,
				)
			}
			const revision = yield* Config.option(Config.String(DEPLOY_SOURCE_REVISION))
			const image = yield* Config.option(Config.String(DEPLOY_SANDBOX_IMAGE))
			const nativeImage = yield* Config.option(Config.String(DEPLOY_NATIVE_IMAGE))
			if (
				Option.isNone(revision) ||
				Option.isNone(image) ||
				Option.isNone(nativeImage) ||
				Option.isNone(input.envFile)
			) {
				return yield* configError(
					"The managed deployment requires a source revision, both sandbox images, and stage settings.",
				)
			}
			const envFile = input.envFile.value
			const journal = deploymentJournal(
				name === "deploy" ? { type: "deploy" } : { type: "destroy", stage: input.stage },
				dirname(envFile),
				{
					revision: revision.value,
					image: image.value,
					nativeImage: nativeImage.value,
				},
			)
			yield* writeStderrLine(`Planning ${name} for "${input.stage}"…`)
			const stack = yield* Alchemist.importStack("alchemy.run.ts")
			const plan = yield* Alchemist.plan({
				stack,
				operation: name,
				stage: input.stage,
				profile: input.profile,
				envFile,
				updateStateStore: true,
			})
			yield* requirePlannedSandbox(plan, image.value, nativeImage.value)
			return yield* applyManagedPlan(plan, name, input.yes, journal)
		}),
	)

if (import.meta.main) {
	runMain(
		Command.run(
			Command.make("checkfu-server").pipe(
				Command.withSubcommands([operation("deploy"), operation("destroy")]),
			),
			{ version: "1" },
		).pipe(
			Effect.tapError((error) =>
				isCliFailure(error) ? writeStderrLine(`Error: ${error.message}`) : Effect.void,
			),
			Effect.scoped,
			Effect.provide(Alchemist.layer()),
		),
	)
}
