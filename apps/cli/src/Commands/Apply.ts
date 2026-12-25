import type { ProjectLockfile } from "@checkfu/authoring/lockfile"
import type { ProjectKind } from "@checkfu/authoring/project"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Prompt from "effect/cli/Prompt"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Stdio from "effect/Stdio"
import { channelStatusLines } from "../ChannelSetup.ts"
import { usageError } from "../Errors.ts"
import { executePlan } from "../Project/Execute.ts"
import {
	inheritedLockfileNote,
	locateLockfile,
	projectFolder,
	readLockfile,
	withProjectLock,
} from "../Project/Lockfile.ts"
import { detailedPlan, planProject } from "../Project/Plan.ts"
import { loadProject } from "../Project/Source.ts"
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
		Flag.withDescription("Overwrite remote edits or replace archived or deleted resources"),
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
		if (
			options.paths.length > 0 &&
			project.resources.length === 0 &&
			project.channels.length === 0 &&
			project.missing.size === 0
		) {
			return yield* usageError(
				`No resource definitions found in ${options.paths.join(", ")}. Add a file such as agents/assistant.md, or run \`checkfu export <folder>\` to write this workspace's resources as files.`,
			)
		}
		const client = yield* getClient
		const state: ProjectLockfile = locked ?? { version: 1, base_url: client.baseUrl, resources: {} }
		if (state.base_url !== client.baseUrl) {
			return yield* usageError(
				`${lockFile} belongs to ${state.base_url}. Use that API URL or a different --lock-file.`,
			)
		}
		const plan = yield* planProject(client, project, state, options)
		if (options.dryRun) {
			return yield* renderOutput(detailedPlan(plan))
		}
		const blocked = plan.rows.filter(({ action }) => action === "blocked")
		if (blocked.length > 0) {
			return yield* usageError(blocked.map(({ file, reason }) => `${file}: ${reason}`).join("\n"))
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
				yield* writeStderrLine(`${row.action} ${row.file}${fields ? ` (${fields})` : ""}`)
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
)
