import type { ProjectLockfile } from "@checkfu/authoring/lockfile"
import type { ProjectKind } from "@checkfu/authoring/project"
import { normalizeAgentModel } from "@checkfu/sdk/AgentInput"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Prompt from "effect/cli/Prompt"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Stdio from "effect/Stdio"
import { channelStatusLines } from "../ChannelSetup.ts"
import type { CheckfuClient } from "../Client.ts"
import { AUTH_EXIT_CODE, CliFailure, usageError } from "../Errors.ts"
import { executePlan } from "../Project/Execute.ts"
import {
	inheritedLockfileNote,
	locateLockfile,
	projectFolder,
	readLockfile,
	withProjectLock,
} from "../Project/Lockfile.ts"
import { detailedPlan, planProject } from "../Project/Plan.ts"
import type { PlanRow, ProjectPlan } from "../Project/Plan.ts"
import { listResources } from "../Project/Resources.ts"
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

/** One line for each Agent and model whose provider named the day it stops serving the model. */
const retirementLines = (api: CheckfuClient["api"], { resources }: ProjectPlan) =>
	Effect.gen(function* () {
		const files = new Map<string, Array<string>>()
		for (const { row, desired } of resources) {
			if (desired.kind !== "agent") {
				continue
			}
			const { id, fallbacks = [] } = normalizeAgentModel(desired.body.model)
			for (const model of new Set([id, ...fallbacks.map((fallback) => fallback.id)])) {
				files.set(model, [...(files.get(model) ?? []), row.file])
			}
		}
		const lines = yield* Effect.forEach(
			files,
			([id, users]) =>
				// A model the deployment does not list has no known day, and a failed read must not stop the apply.
				Effect.map(Effect.option(api.models.get({ params: { model_id: id } })), (found) => {
					const model = Option.getOrUndefined(found)
					if (model?.retires_on === undefined) {
						return []
					}
					const when =
						model.unusable_reason === "model_retired"
							? `retired on ${model.retires_on} and is refused now`
							: `retires on ${model.retires_on}`
					const instead =
						model.replaced_by === undefined ? "" : ` Use ${model.replaced_by} instead.`
					return users.map((file) => `${file}: ${id} ${when}.${instead}`)
				}),
			{ concurrency: 4 },
		)
		return lines.flat()
	})

/** A webhook goes by its URL: its description is optional, and a second one for the same URL delivers every event twice. */
const labelOf = (resource: Resource | Definition["body"]): string =>
	"url" in resource ? resource.url : "name" in resource ? resource.name : resource.display_name

/**
 * Why each resource that would be the second of its name should not be created, by its file, and what
 * could not be checked. A lock file would say which existing resource a file stands for.
 */
const sameNames = (api: CheckfuClient["api"], { resources }: ProjectPlan) =>
	Effect.gen(function* () {
		const creates = Map.groupBy(
			resources.filter(({ row }) => row.action === "create"),
			({ desired }) => desired.kind,
		)
		const checks = yield* Effect.forEach(
			creates,
			([kind, planned]) =>
				listResources(api, kind).pipe(
					Effect.map((listed) => {
						const live = listed.filter(({ archived_at }) => archived_at === null)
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

const removals: ReadonlySet<PlanRow["action"]> = new Set(["archive", "delete", "revoke"])

/** Why --prune must not remove a resource: a file that apply skipped may be its file, moved. */
const movedSources = (
	plan: ProjectPlan,
	skipped: ReadonlyArray<SkippedSource>,
	tracked: ReadonlyMap<string, ProjectKind>,
	lockFileName: string,
) =>
	new Map(
		plan.rows.flatMap(({ file, action }) => {
			const kind = tracked.get(file)
			const found =
				kind === undefined || !removals.has(action)
					? []
					: movedCandidates(skipped, file, kind).map(({ key }) => key)
			const [only, ...others] = found
			if (only === undefined) {
				return []
			}
			const newKey = others.length === 0 ? JSON.stringify(only) : "the path it has now"
			return [
				[
					file,
					`The file is missing, but apply skipped ${found.join(", ")}, which may be the same resource. If you moved it, rename the key ${JSON.stringify(file)} to ${newKey} in ${lockFileName}. If not, remove this one alone with \`${COMMAND} apply ${file} --prune\`.`,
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
		const state: ProjectLockfile = locked ?? { version: 1, base_url: client.baseUrl, resources: {} }
		if (state.base_url !== client.baseUrl) {
			return yield* usageError(
				`${lockFile} belongs to ${state.base_url}, and this command uses ${client.baseUrl}. To apply there, add --base-url ${state.base_url}. If that deployment now answers at ${client.baseUrl}, change base_url in the file. To apply to another deployment, pass --lock-file with a new name.`,
			)
		}
		const planned = yield* planProject(
			client,
			project,
			state,
			options,
			path.join(path.relative(path.resolve(), root), "checkfu-lock.second.json"),
		)
		for (const line of yield* retirementLines(client.api, planned)) {
			yield* writeStderrLine(line)
		}
		const { reasons, unread } =
			locked === undefined
				? yield* sameNames(client.api, planned)
				: { reasons: new Map<string, string>(), unread: [] }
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
		const plan = blockRows(
			planned,
			new Map([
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
