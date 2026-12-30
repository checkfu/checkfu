import type { ProjectLockfile } from "@checkfu/authoring/lockfile"
import type { ProjectKind } from "@checkfu/authoring/project"
import { upcomingOccurrences } from "@checkfu/domain/Automation"
import { normalizeAgentModel } from "@checkfu/sdk/AgentInput"
import { isWorkspaceModelAlias } from "@checkfu/sdk/Schemas"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Prompt from "effect/cli/Prompt"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Stdio from "effect/Stdio"
import { channelStatusLines } from "../ChannelSetup.ts"
import type { CheckfuClient } from "../Client.ts"
import { AUTH_EXIT_CODE, CliFailure, isApiErrorEnvelope, usageError } from "../Errors.ts"
import { executePlan } from "../Project/Execute.ts"
import {
	inheritedLockfileNote,
	lockConflict,
	projectTarget,
	locateLockfile,
	projectFolder,
	readLockfile,
	withProjectLock,
} from "../Project/Lockfile.ts"
import { keptChoices, keptOutside } from "../Project/Kept.ts"
import { archiveFirst, detailedPlan, planProject } from "../Project/Plan.ts"
import type { PlanRow, ProjectPlan } from "../Project/Plan.ts"
import { listResources, matchesConfiguration } from "../Project/Resources.ts"
import type { Resource } from "../Project/Resources.ts"
import { directories, loadProject, movedCandidates, probablyResource } from "../Project/Source.ts"
import type { Definition, SkippedSource } from "../Project/Source.ts"
import { COMMAND } from "../Invocation.ts"
import { RootCommand, getClient, renderOutput } from "../RootCommand.ts"
import {
	escapeTerminalControlCharacters,
	writeStderrLine,
	writeStdoutLine,
} from "../TerminalOutput.ts"

const flags = {
	paths: Argument.String("path").pipe(
		Argument.variadic(),
		Argument.withDescription(
			"Resource files or directories. One directory with its own lockfile is applied as that project",
		),
	),
	lockFile: Flag.String("lock-file").pipe(
		Flag.optional,
		Flag.withDescription("Use a specific lockfile and project root"),
	),
	dryRun: Flag.Boolean("dry-run").pipe(
		Flag.withDefault(false),
		Flag.withDescription("Show the plan without writing to the deployment or lockfile"),
	),
	yes: Flag.Boolean("yes").pipe(
		Flag.withAlias("y"),
		Flag.withDefault(false),
		Flag.withDescription("Apply without an interactive confirmation"),
	),
	force: Flag.Boolean("force").pipe(
		Flag.withDefault(false),
		Flag.withDescription(
			"Overwrite remote edits, replace archived or deleted resources, or, without a lock file, create resources beside existing ones of the same name",
		),
	),
	prune: Flag.Boolean("prune").pipe(
		Flag.withDefault(false),
		Flag.withDescription(
			"Archive tracked Agents, Environments, Automations, and Budgets, delete tracked Webhooks, and revoke tracked Channels, whose files are gone",
		),
	),
	rotateSecrets: Flag.Boolean("rotate-secrets").pipe(
		Flag.withDefault(false),
		Flag.withDescription(
			"Read each Channel's token and signing secret from its environment variables again, replacing the Channel",
		),
	),
}

const modelIds = (model: Parameters<typeof normalizeAgentModel>[0]): [string, ...Array<string>] => {
	const { id, fallbacks = [] } = normalizeAgentModel(model)
	return [id, ...fallbacks.map((fallback) => fallback.id)]
}

/**
 * What the deployment says about the Agents' models: a line for each one whose provider named the day
 * it stops serving the model, and the files whose new model it refuses or does not list.
 */
const checkModels = (api: CheckfuClient["api"], { resources }: ProjectPlan) =>
	Effect.gen(function* () {
		const files = new Map<string, Array<string>>()
		const chosen = new Map<string, Array<string>>()
		for (const { row, desired, current, pending } of resources) {
			if (desired.kind !== "agent") {
				continue
			}
			const models = modelIds(desired.body.model)
			const [id] = models
			if (
				pending === undefined &&
				(row.action === "create" || row.action === "update") &&
				!isWorkspaceModelAlias(id) &&
				!(current?.type === "agent" && modelIds(current.model).includes(id))
			) {
				chosen.set(id, [...(chosen.get(id) ?? []), row.file])
			}
			for (const model of new Set(models)) {
				files.set(model, [...(files.get(model) ?? []), row.file])
			}
		}
		const refused = new Map<string, string>()
		const unlisted = new Map<string, string>()
		const lines = yield* Effect.forEach(
			files,
			([id, users]) =>
				// A failed read must not stop the apply. The API can accept a model it does not list, one of a
				// provider without a key, so a missing model is only a warning.
				Effect.map(Effect.result(api.models.get({ params: { model_id: id } })), (found) => {
					if (found._tag === "Failure") {
						if (
							isApiErrorEnvelope(found.failure) &&
							found.failure.error.type === "not_found_error"
						) {
							for (const file of chosen.get(id) ?? []) {
								unlisted.set(
									file,
									`The deployment does not list the model "${id}", so it may refuse it. \`${COMMAND} models list\` shows the models you can use.`,
								)
							}
						}
						return []
					}
					const model = found.success
					if (model.retires_on === undefined) {
						return []
					}
					const when =
						model.unusable_reason === "model_retired"
							? `retired on ${model.retires_on} and is refused now`
							: `retires on ${model.retires_on}`
					const instead =
						model.replaced_by === undefined ? "" : ` Use ${model.replaced_by} instead.`
					if (model.unusable_reason === "model_retired") {
						for (const file of chosen.get(id) ?? []) {
							refused.set(file, `${id} ${when}.${instead}`)
						}
					}
					return users.flatMap((file) =>
						refused.has(file) ? [] : [`${file}: ${id} ${when}.${instead}`],
					)
				}),
			{ concurrency: 4 },
		)
		return { lines: lines.flat(), refused, unlisted }
	})

/** A webhook goes by its URL: its description is optional, and a second one for the same URL delivers every event twice. */
const labelOf = (resource: Resource | Definition["body"]): string =>
	"url" in resource ? resource.url : "name" in resource ? resource.name : resource.display_name

/**
 * Why each resource that would be the second of its name should not be created, by its file, and what
 * could not be checked. A lock file would say which existing resource a file stands for.
 */
const sameNames = (
	api: CheckfuClient["api"],
	{ resources }: ProjectPlan,
	tracked: ReadonlySet<string>,
) =>
	Effect.gen(function* () {
		const creates = Map.groupBy(
			resources.filter(({ row, pending }) => row.action === "create" && pending === undefined),
			({ desired }) => desired.kind,
		)
		const checks = yield* Effect.forEach(
			creates,
			([kind, planned]) =>
				listResources(api, kind).pipe(
					Effect.map((listed) => {
						const live = listed.filter(
							({ id, archived_at }) => archived_at === null && !tracked.has(id),
						)
						return {
							reasons: planned.flatMap(({ row, desired }) => {
								const label = labelOf(desired.body)
								const ids = live.filter((other) => labelOf(other) === label).map(({ id }) => id)
								return ids.length === 0
									? []
									: [[row.file, `"${label}" already exists as ${ids.join(", ")}.`] as const]
							}),
							unread: [],
						}
					}),
					Effect.catch((error) =>
						error.exitCode === AUTH_EXIT_CODE
							? Effect.succeed({
									reasons: [],
									unread: [
										`Could not check ${directories[kind]} for the same names: ${error.message}`,
									],
								})
							: Effect.fail(
									new CliFailure({
										message: `Nothing was applied, because apply could not check ${directories[kind]} for the same names, which it does when there is no lock file: ${error.message}`,
										exitCode: error.exitCode,
										...(error.server === undefined ? {} : { server: error.server }),
									}),
								),
					),
				),
			{ concurrency: 4 },
		)
		return {
			reasons: new Map(checks.flatMap(({ reasons }) => reasons)),
			unread: checks.flatMap(({ unread }) => unread),
		}
	})

const blockRows = (plan: ProjectPlan, reasons: ReadonlyMap<string, string>): ProjectPlan => {
	const block = (row: PlanRow): PlanRow => {
		const reason = reasons.get(row.file)
		return reason === undefined ? row : { ...row, action: "blocked", reason }
	}
	const blockAll = <A extends { readonly row: PlanRow }>(items: ReadonlyArray<A>) =>
		items.map((item) => ({ ...item, row: block(item.row) }))
	return {
		resources: blockAll(plan.resources),
		removed: blockAll(plan.removed),
		channels: {
			channels: blockAll(plan.channels.channels),
			removed: blockAll(plan.channels.removed),
		},
		rows: plan.rows.map(block),
	}
}

/** Adds what a person should know to the rows it concerns, and leaves their action as it is. */
const warnRows = (plan: ProjectPlan, warnings: ReadonlyMap<string, string>): ProjectPlan => {
	const warn = (row: PlanRow): PlanRow => {
		const warning = row.action === "blocked" ? undefined : warnings.get(row.file)
		return warning === undefined
			? row
			: { ...row, reason: row.reason === undefined ? warning : `${row.reason} ${warning}` }
	}
	return {
		...plan,
		resources: plan.resources.map((resource) => ({ ...resource, row: warn(resource.row) })),
		rows: plan.rows.map(warn),
	}
}

/** What starts an automation without a person, as the end of "It is active at once: …". */
const ownStarts = (
	{ schedule, platform_triggers, polling }: Extract<Definition, { kind: "automation" }>["body"],
	now: number,
): ReadonlyArray<string> => {
	const scheduled = () => {
		if (schedule === undefined || schedule === null) {
			return []
		}
		if (schedule.type === "once") {
			return [`it runs at ${schedule.at}`]
		}
		const { expression, timezone } = schedule
		return upcomingOccurrences(expression, timezone, now, 1).map((at) => {
			const local = DateTime.formatIsoZoned(DateTime.makeZonedUnsafe(at, { timeZone: timezone }))
			return `its next run is ${local.slice(0, 16).replace("T", " ")} (${timezone})`
		})
	}
	const events = (platform_triggers ?? []).map(({ event }) => event)
	return [
		...scheduled(),
		...(events.length === 0 ? [] : [`it runs on ${events.join(", ")}`]),
		...(polling === undefined || polling === null
			? []
			: [`it polls every ${polling.every_seconds} seconds`]),
	]
}

/** A new automation starts by itself even when its workspace is not ready, so its row says so. */
const startWarnings = ({ resources }: ProjectPlan, now: number): ReadonlyMap<string, string> =>
	new Map(
		resources.flatMap(({ row, desired, pending }) => {
			const starts =
				row.action === "create" && pending === undefined && desired.kind === "automation"
					? ownStarts(desired.body, now)
					: []
			return starts.length === 0
				? []
				: [
						[
							row.file,
							`It is active at once: ${starts.join(", and ")}. To hold it, run \`${COMMAND} automations pause --automation-id ID\` after it is created.`,
						] as const,
					]
		}),
	)

const removals: ReadonlySet<PlanRow["action"]> = new Set(["archive", "delete", "revoke"])

/**
 * The new files that may be the missing file of a resource: those that say the same as the resource,
 * or else those of its name. A channel has no name, so its service and token variable stand for it.
 */
const newFilesFor = (
	plan: ProjectPlan,
	missing: string,
	tracked: ReadonlyMap<string, ProjectKind>,
): ReadonlyArray<string> => {
	const channel = plan.channels.removed.find(({ row }) => row.file === missing)
	if (channel !== undefined) {
		return plan.channels.channels.flatMap(({ row, source: { definition } }) =>
			!tracked.has(row.file) &&
			definition.channel === channel.remote?.type &&
			definition.token_env === channel.lock.token_env
				? [row.file]
				: [],
		)
	}
	const remote = plan.removed.find(({ row }) => row.file === missing)?.remote
	if (remote === undefined || remote === null) {
		return []
	}
	const named = plan.resources.filter(
		({ row, desired }) =>
			!tracked.has(row.file) &&
			desired.kind === remote.type &&
			labelOf(desired.body) === labelOf(remote),
	)
	const same = named.filter(({ desired }) => matchesConfiguration(remote, desired))
	return (same.length > 0 ? same : named).map(({ row }) => row.file)
}

/** Why --prune must not remove a resource: a new file, or one that apply skipped, may be its file, moved. */
const movedSources = (
	plan: ProjectPlan,
	skipped: ReadonlyArray<SkippedSource>,
	tracked: ReadonlyMap<string, ProjectKind>,
	lockFileName: string,
) =>
	new Map(
		plan.rows.flatMap(({ file, action, id }) => {
			const kind = tracked.get(file)
			const byHand =
				action === "blocked" && id !== undefined && (kind === "memory_store" || kind === "vault")
					? archiveFirst(kind, id)
					: undefined
			if (kind === undefined || (byHand === undefined && !removals.has(action))) {
				return []
			}
			const created = newFilesFor(plan, file, tracked)
			const found =
				created.length > 0 ? created : movedCandidates(skipped, file, kind).map(({ key }) => key)
			const [only, ...others] = found
			if (only === undefined) {
				return []
			}
			const otherwise =
				byHand === undefined
					? created.length === 0
						? `If not, remove this one alone with \`${COMMAND} apply ${file} --prune\`.`
						: `If it is another resource, run \`${COMMAND} apply .\` without --prune first, then with it.`
					: `If it is another resource: ${byHand}`
			const newKey = others.length === 0 ? JSON.stringify(only) : "the path it has now"
			return [
				[
					file,
					`The file is missing, but ${
						created.length === 0
							? `apply skipped ${found.join(", ")}, which`
							: `${found.join(", ")} ${others.length === 0 ? "is" : "are"} new and`
					} may be the same resource. If you moved it, rename the key ${JSON.stringify(file)} to ${newKey} in ${lockFileName}. ${otherwise}`,
				] as const,
			]
		}),
	)

const runApply = (lockFile: string, options: Command.Command.Config.Infer<typeof flags>) =>
	Effect.gen(function* () {
		const path = yield* Path.Path
		const root = path.dirname(lockFile)
		const locked = yield* readLockfile(lockFile)
		if (locked === undefined && options.paths.length === 0) {
			return yield* usageError(
				"Name the files or directories to apply, for example `checkfu apply .`.",
			)
		}
		const tracked = new Map<string, ProjectKind>(
			Object.entries(locked?.pending_creates ?? {}).map(
				([key, pending]) => [key, pending.kind] as const,
			),
		)
		for (const [key, entry] of Object.entries(locked?.resources ?? {})) {
			tracked.set(key, entry.kind)
		}
		const project = yield* loadProject(root, lockFile, options.paths, tracked, options.prune)
		const likely = project.skipped.filter(probablyResource)
		if (likely.length > 0) {
			yield* writeStderrLine(
				`Skipped ${likely.map(({ key }) => key).join(", ")}: apply reads a file in a folder such as agents/ or automations/, or with a type field such as type: agent.`,
			)
		}
		if (
			options.paths.length > 0 &&
			project.resources.length === 0 &&
			project.channels.length === 0 &&
			project.missing.size === 0
		) {
			return yield* usageError(
				`No resource definitions found in ${options.paths.map((name) => JSON.stringify(name)).join(", ")}. Add a file such as agents/assistant.md, or run \`checkfu export <folder>\` to write this workspace's resources as files.`,
			)
		}
		const client = yield* getClient
		if (locked !== undefined && locked.base_url !== client.baseUrl) {
			return yield* usageError(
				`${lockFile} belongs to ${locked.base_url}, and this command uses ${client.baseUrl}. To apply there, add --base-url ${locked.base_url}. If that deployment now answers at ${client.baseUrl}, change base_url in the file. To apply to another deployment, pass --lock-file with a new name.`,
			)
		}
		const secondLock = path.join(path.relative(path.resolve(), root), "checkfu-lock.second.json")
		const target = yield* projectTarget(client)
		const conflict = yield* lockConflict(client, locked, target, lockFile, secondLock)
		if (conflict !== undefined) {
			if (options.dryRun) {
				const keys = [...project.resources, ...project.channels].map(({ key }) => key)
				return yield* renderOutput(
					[...keys, ...project.missing].map((file) => ({
						file,
						action: "blocked",
						id: locked?.resources[file]?.id,
						reason: conflict,
					})),
				)
			}
			return yield* usageError(conflict)
		}
		const state: ProjectLockfile = { resources: {}, ...locked, ...target }
		const planned = yield* planProject(client, project, state, options, secondLock)
		const models = yield* checkModels(client.api, planned)
		for (const line of models.lines) {
			yield* writeStderrLine(line)
		}
		const none = { reasons: new Map<string, string>(), unread: [] }
		const names = sameNames(
			client.api,
			planned,
			new Set(Object.values(state.resources).map(({ id }) => id)),
		)
		const { reasons, unread } = locked === undefined ? yield* names : none
		// With a lock file a second resource of one name can be meant, so it only gets a warning, and a
		// list that cannot be read does not stop the apply.
		const beside = locked === undefined ? none : yield* names.pipe(Effect.orElseSucceed(() => none))
		for (const line of unread) {
			yield* writeStderrLine(line)
		}
		const lockFileName = path.basename(lockFile)
		const waysOut = `There is no ${lockFileName}, so apply cannot tell whether these files stand for the existing resources. Restore it from version control, or run \`${COMMAND} export <new folder>\` to write those resources as files with a lock file. To create new resources beside the existing ones, use --force.`
		if (reasons.size > 0) {
			if (options.force) {
				yield* writeStderrLine(
					`With --force and no ${lockFileName}, apply creates ${reasons.size} ${reasons.size === 1 ? "resource" : "resources"} beside existing ones of the same name.`,
				)
			} else if (options.dryRun) {
				yield* writeStderrLine(waysOut)
			}
		}
		const notes = [
			models.unlisted,
			startWarnings(planned, yield* Clock.currentTimeMillis),
			yield* keptChoices(client.api, planned),
			yield* keptOutside(
				root,
				lockFile,
				state,
				new Set(project.resources.map(({ key }) => key)),
				planned,
			),
		]
		const plan = blockRows(
			warnRows(
				notes.reduce(warnRows, planned),
				new Map(
					Array.from(beside.reasons, ([file, reason]) => [
						file,
						`${reason} ${lockFileName} does not list it, so this makes a second one. If the file stands for the existing one, first copy its entry under the key ${JSON.stringify(file)} from the lock file it was applied with, or from \`${COMMAND} export <new folder>\`.`,
					]),
				),
			),
			new Map([
				...models.refused,
				...(options.force ? [] : reasons),
				...movedSources(planned, project.skipped, tracked, lockFileName),
			]),
		)
		if (options.dryRun) {
			return yield* renderOutput(detailedPlan(plan))
		}
		const blocked = plan.rows.filter(({ action }) => action === "blocked")
		if (blocked.length > 0) {
			return yield* usageError(
				[
					...Array.from(
						Map.groupBy(blocked, ({ reason }) => reason),
						([reason, rows]) => `${rows.map(({ file }) => file).join(", ")}: ${reason}`,
					),
					...(reasons.size > 0 && !options.force ? [waysOut] : []),
				].join("\n"),
			)
		}
		if (
			!options.yes &&
			plan.rows.some(({ action }) => action !== "unchanged" && action !== "skipped")
		) {
			const stdio = yield* Stdio.Stdio
			if (!(yield* stdio.stdinIsTerminal) || !(yield* stdio.stdoutIsTerminal)) {
				yield* renderOutput(plan.rows)
				return yield* usageError(
					"Use --yes to apply without a terminal or --dry-run to see the plan.",
				)
			}
			for (const row of plan.rows) {
				const fields = row.fields?.join(", ")
				yield* writeStderrLine(
					`${row.action} ${row.file}${fields ? ` (${fields})` : ""}${row.reason === undefined ? "" : `: ${row.reason}`}`,
				)
			}
			for (;;) {
				const decision = yield* Prompt.Select({
					message: "Apply these changes?",
					choices: [
						{ title: "Cancel", value: "cancel" },
						{ title: "Show details", value: "details" },
						{ title: "Apply changes", value: "apply" },
					],
				}).pipe(
					Effect.mapError(() =>
						usageError(
							"The confirmation prompt was interrupted. Nothing was applied. Use --yes to apply without a prompt.",
						),
					),
				)
				if (decision === "cancel") {
					yield* writeStderrLine("Cancelled. Nothing was applied.")
					return
				}
				if (decision === "apply") {
					break
				}
				yield* renderOutput(detailedPlan(plan))
			}
		}
		const applied = yield* executePlan(client, lockFile, state, plan)
		yield* renderOutput(applied.rows)
		const command = yield* RootCommand
		const stdio = yield* Stdio.Stdio
		const human =
			Option.isNone(command.transform) &&
			(command.format === "pretty" ||
				(command.format === "auto" && (yield* stdio.stdoutIsTerminal)))
		const webhooks = new Set(
			plan.resources.flatMap(({ row, source }) =>
				source.definition.kind === "webhook" && row.action === "create" ? [row.file] : [],
			),
		)
		for (const line of [
			...applied.rows.flatMap(({ file, id }) =>
				webhooks.has(file)
					? [
							`${file}: created without showing its signing secret. Get one with: checkfu webhooks rotate-secret --webhook-id ${id}`,
						]
					: [],
			),
			...applied.setups.flatMap(({ file, name, channel }) => [
				`${file}: ${name} channel ${channel.id}`,
				...channelStatusLines(name, channel),
			]),
		]) {
			yield* human ? writeStdoutLine(escapeTerminalControlCharacters(line)) : writeStderrLine(line)
		}
	})

export const applyCommand = Command.make("apply", flags, (options) =>
	Effect.gen(function* () {
		const path = yield* Path.Path
		const from = yield* projectFolder(options.paths)
		const lockFile = yield* locateLockfile(options.lockFile, from)
		const note = Option.isSome(options.lockFile)
			? undefined
			: inheritedLockfileNote(lockFile, from, path.dirname)
		if (note !== undefined) {
			yield* writeStderrLine(note)
		}
		yield* options.dryRun
			? runApply(lockFile, options)
			: withProjectLock(lockFile, (physicalFile) => runApply(physicalFile, options))
	}),
).pipe(
	Command.withDescription(
		"Preview and apply Agent, Environment, Automation, Memory Store, Vault, Webhook, Budget, and Channel definitions from YAML, JSON, or Markdown files. Start with checkfu apply . --dry-run.",
	),
	Command.withExamples([
		{
			command: `${COMMAND} apply . --dry-run`,
			description:
				"agents/assistant.md holds an agent: name and model between two --- lines, then its instructions",
		},
		{ command: `${COMMAND} apply .`, description: "Create or change what the plan showed" },
	]),
)
