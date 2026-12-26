import { version } from "../package.json"
import * as Arr from "effect/Array"
import * as CliError from "effect/cli/CliError"
import * as CliOutput from "effect/cli/CliOutput"
import * as Command from "effect/cli/Command"
import type * as HelpDoc from "effect/cli/HelpDoc"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import type * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Ref from "effect/Ref"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import { ServerInUse, serverHint } from "./Client.ts"
import { agentCommand } from "./Commands/Agent.ts"
import { applyCommand } from "./Commands/Apply.ts"
import { artifactsDownloadCommand } from "./Commands/Artifacts.ts"
import { channelsCommand } from "./Commands/Channels.ts"
import { deployCommand, destroyCommand } from "./Commands/Deploy.ts"
import { doctorCommand } from "./Commands/Doctor.ts"
import { exportCommand } from "./Commands/Export.ts"
import { filesCommands } from "./Commands/Files.ts"
import { mcpCommand } from "./Commands/Mcp.ts"
import { loginCommand, logoutCommand } from "./Commands/Login.ts"
import { runCommand } from "./Commands/Run.ts"
import { runnerCommand } from "./Commands/Runner.ts"
import { sessionsConnectCommand } from "./Commands/SessionsConnect.ts"
import { sessionsWaitCommand } from "./Commands/SessionsWait.ts"
import { workspaceDownloadCommand } from "./Commands/SessionsWorkspace.ts"
import { failure, usageError } from "./Errors.ts"
import type { CliFailure } from "./Errors.ts"
import { buildGeneratedResourceCommands, stdinOnlyFields } from "./generated/Commands.ts"
import { COMMAND } from "./Invocation.ts"
import { EXIT_CODES, RootCommand } from "./RootCommand.ts"
import { escapeTerminalControlCharacters, writeStderrLine } from "./TerminalOutput.ts"

export const CLI_VERSION = version

export const CheckfuCli = RootCommand.pipe(
	Command.withSubcommands([
		{
			group: "START HERE",
			commands: [loginCommand, deployCommand, runCommand, applyCommand, doctorCommand],
		},
		{
			group: "PROJECT AND SERVER",
			commands: [
				agentCommand,
				channelsCommand,
				exportCommand,
				mcpCommand,
				runnerCommand,
				logoutCommand,
				destroyCommand,
			],
		},
		{
			group: "RESOURCES",
			commands: buildGeneratedResourceCommands({
				artifacts: [artifactsDownloadCommand],
				files: filesCommands,
				sessions: [sessionsConnectCommand, sessionsWaitCommand],
				"sessions:workspace": [workspaceDownloadCommand],
			}),
		},
	]),
)

/** The groups that belong to a resource: those under it, as `webhooks:deliveries`, the list of eval runs, which is under the eval set, `agents` for the source files of `agent`, and the workspace that has the files an agent wrote for `files`. */
const nestedGroups = (path: ReadonlyArray<string> = []) =>
	path.length === 2
		? CheckfuCli.subcommands
				.flatMap(({ commands }) => commands)
				.filter(
					({ name }) =>
						name.startsWith(`${path[1]}:`) ||
						(path[1] === "eval-runs" && name === "eval-sets:runs") ||
						(path[1] === "agent" && name === "agents") ||
						(path[1] === "files" && name === "sessions:workspace"),
				)
		: []

/** The first sentence of a description, for lists of commands. The command's own help has all of it. */
const firstSentence = (description: string): string =>
	(description.split(/(?<=\.)\s+(?=[A-Z])/u)[0] ?? description)
		.replace(/ \((?:[^()]*; )?accepts flags and\/or JSON\/YAML on stdin.*\)$/u, "")
		.replace(/\.$/u, "")

/** Shortens the lists of a help page and names each choice of a global flag once. */
const forReading = (doc: HelpDoc.HelpDoc): HelpDoc.HelpDoc => {
	const related = nestedGroups(doc.commandPath).map((command) => ({
		name: command.name,
		alias: command.alias,
		shortDescription: command.shortDescription,
		description: command.description ?? "",
	}))
	const groups = [
		...(doc.subcommands ?? []),
		...(Arr.isArrayNonEmpty(related) ? [{ group: "RELATED COMMANDS", commands: related }] : []),
	].map((group) => ({
		...group,
		commands: Arr.map(group.commands, (command) => ({
			...command,
			shortDescription: command.shortDescription ?? firstSentence(command.description),
		})),
	}))
	return {
		...doc,
		...(Arr.isArrayNonEmpty(groups) ? { subcommands: groups } : {}),
		...(doc.globalFlags === undefined
			? {}
			: {
					globalFlags: doc.globalFlags.map((flag) =>
						flag.type.includes("|")
							? {
									...flag,
									description: Option.map(flag.description, (text) =>
										text.replace(/ \(choices: [^)]*\)$/u, ""),
									),
								}
							: flag,
					),
				}),
	}
}

const say = (userMessage: string) => new CliError.UserError({ cause: undefined, userMessage })

/** The same error without the value that was typed. It may be a secret, and stderr ends up in logs. */
const withoutValue = (error: CliError.CliError, command: string): CliError.CliError => {
	if (error._tag === "UnexpectedArgument") {
		const { length } = error.arguments
		const words = length === 1 ? "last word that has" : `last ${length} words that have`
		return say(
			`\`${command}\` does not take the ${words} no flag. \`${command} --help\` lists its flags.`,
		)
	}
	if (error._tag !== "InvalidValue" || error.value.length === 0) {
		return error
	}
	const place = error.kind === "flag" ? `flag --${error.option}` : `argument <${error.option}>`
	const expected = error.expected.startsWith("Invalid key=value format")
		? "key=value, with neither part empty"
		: error.expected.replace(`=${error.value}`, "")
	return say(
		`Invalid value for ${place}. ${/^Expected[ :]/u.test(expected) ? "" : "Expected: "}${expected}`,
	)
}

/** The unknown flags by name, or one error without names when a name may be a value that starts with a dash. */
const unknownFlags = (
	errors: ReadonlyArray<CliError.UnrecognizedOption>,
	command: string,
): ReadonlyArray<CliError.CliError> =>
	errors.filter(({ option }) => !option.startsWith("--")).length < 2 &&
	errors.every(({ option }) => /^(?:-[^-]|--[a-z][a-z0-9-]{0,39})$/u.test(option))
		? errors
		: [
				say(
					`\`${command}\` does not know a flag that was given. \`${command} --help\` lists its flags.`,
				),
			]

/** The errors to show. After an unknown command its flags are unknown too; after an unknown flag its value looks like a command. */
const causes = (
	errors: ReadonlyArray<CliError.CliError>,
	commandPath: ReadonlyArray<string>,
): ReadonlyArray<CliError.CliError> => {
	const command = commandPath.join(" ")
	const first = errors.find(
		({ _tag }) => _tag === "UnknownSubcommand" || _tag === "UnrecognizedOption",
	)
	if (first?._tag === "UnknownSubcommand") {
		return errors.flatMap((error) =>
			error._tag !== "UnknownSubcommand"
				? []
				: usualCommand(error) === undefined
					? [error]
					: // The commands spelled alike would stand beside the right one.
						[
							new CliError.UnknownSubcommand({
								subcommand: error.subcommand,
								parent: error.parent,
								suggestions: [],
							}),
						],
		)
	}
	return [
		...unknownFlags(
			errors.filter((error) => error._tag === "UnrecognizedOption"),
			command,
		),
		...errors.flatMap((error) =>
			error._tag === "UnrecognizedOption" || error._tag === "UnknownSubcommand"
				? []
				: [withoutValue(error, command)],
		),
	]
}

const writeToSink = (sink: ReturnType<Stdio.Stdio["stdout"]>, text: string): Effect.Effect<void> =>
	Stream.make(text).pipe(Stream.run(sink), Effect.ignore)

const StdioPresenterLive = Layer.effect(
	CliOutput.Presenter,
	Effect.gen(function* () {
		const stdio = yield* Stdio.Stdio
		return {
			present: (event) =>
				Effect.gen(function* () {
					const stdoutIsTty = yield* stdio.stdoutIsTerminal
					switch (event._tag) {
						case "Help": {
							const formatter = CliOutput.defaultFormatter({
								colors: stdoutIsTty,
								globalFlags: "summary",
							})
							const isRoot = event.helpDoc.commandPath?.length === 1
							yield* writeToSink(
								stdio.stdout({ endOnDone: false }),
								`${formatter.formatHelpDoc(forReading(event.helpDoc))}\n${isRoot ? `\n${EXIT_CODES}\n` : ""}`,
							)
							return
						}
						case "Version": {
							const formatter = CliOutput.defaultFormatter({ colors: stdoutIsTty })
							yield* writeToSink(
								stdio.stdout({ endOnDone: false }),
								`${formatter.formatVersion(event.name, event.version)}\n`,
							)
							return
						}
						case "InvalidInvocation": {
							const formatter = CliOutput.defaultFormatter({ colors: false })
							yield* writeToSink(
								stdio.stderr({ endOnDone: false }),
								`${escapeTerminalControlCharacters(formatter.formatErrors(causes(event.errors, event.commandPath)))}\n`,
							)
							return
						}
					}
				}),
		} satisfies CliOutput.Presenter
	}),
)

/** What to type instead when a command got a value without its flag, as in `sessions retrieve sess_1`. */
const bareValueHint = (
	{ commandPath, errors: [only, ...others] }: CliError.ShowHelp,
	args: ReadonlyArray<string>,
): string | undefined => {
	const command = commandPath.slice(1).join(" ")
	// `mcp add` takes a path of its own next to its required flag.
	if (only?._tag !== "MissingOption" || others.length > 0 || command === "mcp add") {
		return undefined
	}
	// The word after a flag may be its value.
	const words = args.filter(
		(arg, at) => !arg.startsWith("-") && !/^-[^=]*$/u.test(args[at - 1] ?? ""),
	)
	return words[commandPath.length - 1] === undefined
		? undefined
		: `A value has no flag before it. Did you mean --${only.option} ${only.option.endsWith("-id") ? "ID" : "VALUE"}?`
}

/** The global flags that take their value as the next argument. */
const GLOBAL_VALUE_FLAGS = new Set([
	"--base-url",
	"--format",
	"--transform",
	"--log-level",
	"--completions",
])

/** The command words up to the first that names no command when help is asked for, or undefined. The parser would answer with the help of the group before it, as if nothing were wrong. */
const unknownCommandWithHelp = (args: ReadonlyArray<string>): ReadonlyArray<string> | undefined => {
	if (!args.some((arg) => arg === "--help" || arg === "-h")) {
		return undefined
	}
	const words = args.filter(
		(arg, at) => !arg.startsWith("-") && !GLOBAL_VALUE_FLAGS.has(args[at - 1] ?? ""),
	)
	let group: Command.Command.Any = CheckfuCli
	for (const [at, word] of words.entries()) {
		const commands = group.subcommands.flatMap((entry) => entry.commands)
		if (commands.length === 0) {
			return undefined
		}
		const next = commands.find(({ name }) => name === word)
		if (next === undefined) {
			// After an unknown flag the word may be that flag's value.
			return /^-(?!-help$|h$)[^=]*$/u.test(args[args.indexOf(word) - 1] ?? "")
				? undefined
				: words.slice(0, at + 1)
		}
		group = next
	}
	return undefined
}

/** Where to look for a group that does not exist under a resource that does, as `sessions:files`. */
const groupHint = ([only]: ReadonlyArray<CliError.CliError>): string | undefined => {
	if (only?._tag !== "UnknownSubcommand" || only.parent?.length !== 1) {
		return undefined
	}
	const [resource] = only.subcommand.split(":")
	return resource !== only.subcommand &&
		CheckfuCli.subcommands.some(({ commands }) => commands.some(({ name }) => name === resource))
		? `${COMMAND} ${resource} --help lists the commands and groups of ${resource}.`
		: undefined
}

/** How to find the ID that an answer of the API misses. */
const missingIdHint = (message: string): string | undefined => {
	if (/\): .*choose an Environment for this node/su.test(message)) {
		return `${COMMAND} environments list shows the IDs of your Environments. Pass one as --environment-id.`
	}
	const agent = /\): Agent (.+) not found\./u.exec(message)?.[1]
	return agent === undefined || agent.startsWith("agent_")
		? undefined
		: `An agent is named by its ID here. ${COMMAND} agents list shows the IDs of your agents.`
}

/** What to type instead of `webhooks deliveries` or `webhooks redeliver`. */
const nestedGroupHint = (errors: ReadonlyArray<CliError.CliError>): string | undefined => {
	const [only] = errors
	if (only?._tag !== "UnknownSubcommand") {
		return undefined
	}
	const [root, resource] = only.parent ?? []
	const [match] = nestedGroups(only.parent).flatMap(({ name, subcommands }) =>
		name === `${resource}:${only.subcommand}`
			? [name]
			: subcommands
					.flatMap(({ commands }) => commands)
					.filter((command) => command.name === only.subcommand)
					.map((command) => `${name} ${command.name}`),
	)
	return match === undefined ? undefined : `Did you mean ${root} ${match}?`
}

/** Verbs of other tools, with the commands that do the same here, the closest first. */
const USUAL_VERBS = new Map([
	["add", ["create"]],
	["delete", ["archive"]],
	["describe", ["retrieve"]],
	["edit", ["update"]],
	["get", ["retrieve"]],
	["ls", ["list"]],
	["new", ["create"]],
	["remove", ["delete", "archive"]],
	["rm", ["delete", "archive"]],
	["show", ["retrieve"]],
	["view", ["retrieve"]],
])

/** The command to type instead of `agents get` or `agents delete`. */
const usualCommand = (error: CliError.CliError | undefined): string | undefined => {
	if (error?._tag !== "UnknownSubcommand") {
		return undefined
	}
	const known = CheckfuCli.subcommands
		.flatMap(({ commands }) => commands)
		.find(({ name }) => name === error.parent?.[1])
		?.subcommands.flatMap(({ commands }) => commands.map(({ name }) => name))
	const verb = USUAL_VERBS.get(error.subcommand)?.find((name) => known?.includes(name))
	return verb === undefined ? undefined : `${error.parent?.join(" ")} ${verb}`
}

const usualCommandHint = ([only]: ReadonlyArray<CliError.CliError>): string | undefined => {
	const command = usualCommand(only)
	return command === undefined ? undefined : `Did you mean ${command}?`
}

/** What to type instead of `login https://...`. */
const loginUrlHint = (
	[only]: ReadonlyArray<CliError.CliError>,
	args: ReadonlyArray<string>,
): string | undefined =>
	only?._tag === "UnexpectedArgument" &&
	args[0] === "login" &&
	URL.canParse(only.arguments[0] ?? "")
		? `Did you mean ${COMMAND} --base-url URL login?`
		: undefined

/** How a project starts, for `checkfu init`. */
const initHint = ([only]: ReadonlyArray<CliError.CliError>): string | undefined =>
	only?._tag === "UnknownSubcommand" && only.subcommand === "init" && only.parent?.length === 1
		? `A project needs no init. Write a file such as agents/reviewer.yaml and run ${COMMAND} apply, or write the workspace into files with ${COMMAND} export project. See https://docs.checkfu.com/guides/agents-as-code`
		: undefined

/** How a plan is printed, for `checkfu plan`. */
const planHint = ([only]: ReadonlyArray<CliError.CliError>): string | undefined =>
	only?._tag === "UnknownSubcommand" && only.subcommand === "plan" && only.parent?.length === 1
		? `Did you mean ${COMMAND} apply --dry-run?`
		: undefined

/** Where Skills are, for `checkfu skills`. */
const skillsHint = ([only]: ReadonlyArray<CliError.CliError>): string | undefined =>
	only?._tag === "UnknownSubcommand" &&
	(only.subcommand === "skills" || only.subcommand === "skill") &&
	only.parent?.length === 1
		? `A Skill is an artifact with a SKILL.md file. ${COMMAND} artifacts create makes one, and an agent names it in its skills. See https://docs.checkfu.com/concepts/artifacts#skills`
		: undefined

const TIME_RANGE_COMMANDS = new Set([
	"activity list",
	"audit export",
	"audit list",
	"runs list",
	"usage list",
	"usage series",
])
const TIME_RANGE_FLAGS = new Map([
	["--created-after", "--from"],
	["--after", "--from"],
	["--since", "--from"],
	["--start", "--from"],
	["--created-before", "--to"],
	["--before", "--to"],
	["--until", "--to"],
	["--end", "--to"],
])

/** What to type instead of `runs list --created-after`. */
const timeRangeHint = (errors: ReadonlyArray<CliError.CliError>): string | undefined => {
	const flags = new Set(
		errors.flatMap((error) =>
			error._tag === "UnrecognizedOption" &&
			TIME_RANGE_COMMANDS.has(error.command?.slice(1).join(" ") ?? "")
				? (TIME_RANGE_FLAGS.get(error.option) ?? [])
				: [],
		),
	)
	return flags.size === 0 ? undefined : `Did you mean ${[...flags].join(" and ")}?`
}

/** Where a secret goes when it was given as a flag, which would leave it in the shell's history. */
const secretFlagHint = (errors: ReadonlyArray<CliError.CliError>): string | undefined => {
	for (const error of errors) {
		if (error._tag === "UnrecognizedOption") {
			const field = error.option.replace(/^-+/u, "").replaceAll("-", "_")
			const command = error.command?.slice(1).join(" ")
			if (
				Object.entries(stdinOnlyFields).some(
					([name, fields]) => name === command && fields.includes(field),
				)
			) {
				return `${field} can carry a secret: send it on stdin as JSON or YAML, such as checkfu ${command} < body.yaml, so it stays out of your shell history.`
			}
		}
	}
	return undefined
}

/** Whether a command got `--version 3`, which would print the version of checkfu and do nothing else. */
const givesVersionValue = (args: ReadonlyArray<string>): boolean =>
	args.some(
		(arg, at) =>
			at > 0 &&
			(arg.startsWith("--version=") ||
				(arg === "--version" && args[at + 1]?.startsWith("-") === false)),
	)

export const runCli = (
	args?: ReadonlyArray<string>,
): Effect.Effect<
	void,
	CliFailure,
	Command.Environment | HttpClient.HttpClient | SecureRandom.SecureRandom
> => {
	return Effect.gen(function* () {
		const given = args ?? (yield* (yield* Stdio.Stdio).args)
		if (givesVersionValue(given)) {
			return yield* usageError(
				"--version prints the version of checkfu and takes no value. The command's --help lists the flag for a version, such as --current-version.",
			)
		}
		return yield* Command.runWith(CheckfuCli, { version: CLI_VERSION })(
			unknownCommandWithHelp(given) ?? given,
		)
	}).pipe(
		Effect.provide(StdioPresenterLive),
		Effect.catch((error) =>
			Effect.gen(function* () {
				if (CliError.isCliError(error)) {
					if (error._tag === "ShowHelp") {
						if (error.errors.length === 0) {
							return
						}
						const given = args ?? (yield* (yield* Stdio.Stdio).args)
						const hint =
							initHint(error.errors) ??
							planHint(error.errors) ??
							skillsHint(error.errors) ??
							nestedGroupHint(error.errors) ??
							groupHint(error.errors) ??
							usualCommandHint(error.errors) ??
							loginUrlHint(error.errors, given) ??
							secretFlagHint(error.errors) ??
							timeRangeHint(error.errors) ??
							bareValueHint(error, given)
						if (hint !== undefined) {
							yield* writeStderrLine(hint)
						}
						return yield* usageError(
							causes(error.errors, error.commandPath)
								.map((e) => e.message)
								.join("; "),
						)
					}
					yield* writeStderrLine(`Error: ${error.message}`)
					return yield* usageError(error.message)
				}
				yield* writeStderrLine(`Error: ${error.message}`)
				const missingId = missingIdHint(error.message)
				if (missingId !== undefined) {
					yield* writeStderrLine(missingId)
				}
				const hint = Option.map(yield* Ref.get(yield* ServerInUse), (server) =>
					serverHint(error, server),
				)
				if (Option.isSome(hint) && hint.value !== undefined) {
					yield* writeStderrLine(hint.value)
				}
				return yield* error
			}),
		),
		Effect.catchDefect((defect) =>
			Effect.gen(function* () {
				const detail =
					defect instanceof Error
						? defect.message
						: typeof defect === "string"
							? defect
							: String(defect)
				const unexpected = failure(`Unexpected error: ${detail}`)
				yield* writeStderrLine(`Error: ${unexpected.message}`)
				return yield* unexpected
			}),
		),
		Effect.provideServiceEffect(ServerInUse, Ref.make(Option.none())),
	)
}
