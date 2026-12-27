import { joinBytes } from "@checkfu/sdk/JoinBytes"
import { InboundChannelId } from "@checkfu/sdk/Api"
import type { ChannelConversation, InboundChannel } from "@checkfu/sdk/Api"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Prompt from "effect/cli/Prompt"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import {
	CHANNEL_VAULT_NAME,
	catalogChannels,
	channelCredential,
	channelStatusLines,
	finishCommand,
	finishPendingChannel,
	attachChannelToken,
	listAll,
	nextStep,
	resolveVault,
	secretFromEnv,
	storeChannelToken,
} from "../ChannelSetup.ts"
import type { CheckfuClient } from "../Client.ts"
import {
	actionRequired,
	CliFailure,
	CONFLICT_EXIT_CODE,
	failure,
	formatClientError,
	interrupted,
	usageError,
} from "../Errors.ts"
import { decodePayload, optionalTrimmed } from "../Input.ts"
import { COMMAND } from "../Invocation.ts"
import { RootCommand, getClient, renderOutput } from "../RootCommand.ts"
import {
	escapeTerminalControlCharacters,
	writeStderrLine,
	writeStdoutLine,
} from "../TerminalOutput.ts"

const DEFAULT_WAIT_SECONDS = 300
const POLL_INTERVAL_MS = 2000
const MAX_SECRET_BYTES = 8 * 1024

/** The create fields this command asks for; a channel needing any other is created by hand. */
const ASKED_INPUTS = new Set(["application_id", "signing_secret", "settings"])

const tokenEnvFlag = Flag.String("token-env").pipe(
	Flag.withMetavar("NAME"),
	Flag.withDescription("Environment variable holding the bot token"),
	Flag.optional,
)
const signingSecretEnvFlag = Flag.String("signing-secret-env").pipe(
	Flag.withMetavar("NAME"),
	Flag.withDescription("Environment variable holding the vendor's signing secret"),
	Flag.optional,
)
const vaultFlag = Flag.String("vault").pipe(
	Flag.withMetavar("ID"),
	Flag.withDescription(
		`Vault to store the bot token in (defaults to the "${CHANNEL_VAULT_NAME}" vault, created when missing)`,
	),
	Flag.optional,
)

const flags = {
	type: Argument.String("type").pipe(
		Argument.withDescription("Catalog channel ID, such as telegram or slack. Omit to list them."),
		Argument.optional,
	),
	agent: Flag.String("agent").pipe(
		Flag.withMetavar("ID|NAME"),
		Flag.withDescription("Agent that answers on the channel (asked for when there are several)"),
		Flag.optional,
	),
	environment: Flag.String("environment").pipe(
		Flag.withMetavar("ID|NAME"),
		Flag.withDescription(
			"Environment the channel's sessions run in (asked for when there are several)",
		),
		Flag.optional,
	),
	tokenEnv: Flag.String("token-env").pipe(
		Flag.withMetavar("NAME"),
		Flag.withDescription(
			"Environment variable holding the bot token. Without a terminal and without this flag, the token is read from stdin. For a channel whose app is created first (Slack), give it with --signing-secret-env to connect an app that already exists.",
		),
		Flag.optional,
	),
	vault: vaultFlag,
	applicationId: Flag.String("application-id").pipe(
		Flag.withMetavar("ID"),
		Flag.withDescription(
			"The vendor's application ID, for a channel that needs one (Slack, when its app already exists)",
		),
		Flag.optional,
	),
	signingSecretEnv: Flag.String("signing-secret-env").pipe(
		Flag.withMetavar("NAME"),
		Flag.withDescription(
			"Environment variable holding the vendor's signing secret, for a channel that needs one (Slack, when its app already exists)",
		),
		Flag.optional,
	),
	manifestOut: Flag.String("manifest-out").pipe(
		Flag.withMetavar("FILE"),
		Flag.withDescription(
			"Write the app manifest of a channel whose app is created first to this file",
		),
		Flag.optional,
	),
	setting: Flag.KeyValuePair("setting").pipe(
		Flag.withDescription("A catalog setting the token check needs, as id=value (repeatable)"),
		Flag.optional,
	),
	wait: Flag.Boolean("wait").pipe(
		Flag.withDefault(true),
		Flag.withDescription("Wait for the first message on the channel (--no-wait to skip)"),
	),
	timeout: Flag.Int("timeout").pipe(
		Flag.withMetavar("SECONDS"),
		Flag.withDescription(
			`How long to wait for the first message (default: ${DEFAULT_WAIT_SECONDS})`,
		),
		Flag.optional,
	),
}

interface Named {
	readonly id: string
	readonly name: string
}

const isInteractive = Effect.gen(function* () {
	const stdio = yield* Stdio.Stdio
	return yield* stdio.stdinIsTerminal
})

const promptCancelled = () => interrupted("Cancelled. Nothing was created.")

const choose = <A>(
	message: string,
	choices: ReadonlyArray<{ readonly title: string; readonly value: A }>,
) => Prompt.run(Prompt.Select({ message, choices })).pipe(Effect.mapError(promptCancelled))

const ask = (message: string, initial?: string) =>
	Prompt.run(
		Prompt.String({
			message,
			...(initial === undefined ? {} : { default: initial }),
			validate: (value) =>
				value.trim().length === 0
					? Effect.fail("A value is required.")
					: Effect.succeed(value.trim()),
		}),
	).pipe(Effect.mapError(promptCancelled))

const askSecret = (message: string, pendingId?: string) =>
	Prompt.run(
		Prompt.Hidden({
			message,
			validate: (value) =>
				value.trim().length === 0 ? Effect.fail("A value is required.") : Effect.succeed(value),
		}),
	).pipe(
		Effect.mapBoth({
			onFailure: () =>
				pendingId === undefined
					? promptCancelled()
					: interrupted(
							`Cancelled. Channel ${pendingId} is still pending. Resume with ${COMMAND} channels finish and the channel ID.`,
						),
			onSuccess: (value) => Redacted.make(Redacted.value(value).trim()),
		}),
	)

const pick = <T extends Named>(
	label: { readonly noun: string; readonly flag: string; readonly create: string },
	entries: ReadonlyArray<T>,
	requested: string | undefined,
): Effect.Effect<T, CliFailure, Stdio.Stdio | Prompt.Environment> =>
	Effect.gen(function* () {
		if (requested !== undefined) {
			const lower = requested.toLowerCase()
			const exact = entries.filter(({ id, name }) => id === requested || name === requested)
			const matches =
				exact.length > 0 ? exact : entries.filter(({ name }) => name.trim().toLowerCase() === lower)
			const [match, ...rest] = matches
			if (match === undefined) {
				return yield* usageError(
					`No ${label.noun} has the ID or name "${requested}". Run \`${COMMAND} ${label.noun}s list\` to see them.`,
				)
			}
			if (rest.length > 0) {
				return yield* usageError(
					`Several ${label.noun}s are named "${requested}". Pass ${label.flag} with one of their IDs: ${matches.map(({ id }) => id).join(", ")}.`,
				)
			}
			return match
		}
		const [only, ...others] = entries
		if (only === undefined) {
			return yield* usageError(`This workspace has no ${label.noun}. ${label.create}`)
		}
		if (others.length === 0) {
			return only
		}
		if (!(yield* isInteractive)) {
			return yield* usageError(
				`This workspace has ${entries.length} ${label.noun}s. Pass ${label.flag} with an ID or name.`,
			)
		}
		return yield* choose(
			`Which ${label.noun}?`,
			entries.map((entry) => ({ title: `${entry.name} (${entry.id})`, value: entry })),
		)
	})

const readStdinSecret = Effect.gen(function* () {
	const stdio = yield* Stdio.Stdio
	const chunks: Array<Uint8Array> = []
	let size = 0
	yield* stdio.stdin.pipe(
		Stream.mapError(() => usageError("Could not read the token from stdin.")),
		Stream.runForEach((chunk) =>
			Effect.suspend(() => {
				size += chunk.byteLength
				if (size > MAX_SECRET_BYTES) {
					return Effect.fail(usageError(`The token on stdin is over ${MAX_SECRET_BYTES} bytes.`))
				}
				chunks.push(chunk)
				return Effect.void
			}),
		),
	)
	const text = new TextDecoder().decode(joinBytes(chunks)).trim()
	return text.length === 0 ? Option.none() : Option.some(Redacted.make(text))
})

const createRefusalStep = (message: string) =>
	message.includes("public API origin")
		? "Pass --signing-secret-env NAME and register the webhook yourself, or deploy with a public API origin."
		: message.toLowerCase().includes("signing secret")
			? "Pass the vendor's signing secret with --signing-secret-env NAME."
			: message.includes("agent or environment")
				? "Check --agent and --environment."
				: "Fix the input named above and run the command again. Nothing was created."

const firstConversation = (client: CheckfuClient, channel: InboundChannel) =>
	client.api.inbound_channels
		.list_conversations({ params: { channel_id: channel.id }, query: { limit: 1 } })
		.pipe(
			Effect.mapBoth({
				onFailure: formatClientError,
				onSuccess: (page) => Option.fromUndefinedOr(page.data[0]),
			}),
		)

const waitForConversation = (
	client: CheckfuClient,
	channel: InboundChannel,
	seconds: number,
): Effect.Effect<Option.Option<ChannelConversation>, CliFailure, Stdio.Stdio> =>
	Effect.gen(function* () {
		yield* writeStderrLine(
			`Send your bot a message now. Waiting up to ${seconds === 1 ? "1 second" : `${seconds} seconds`} for it (Ctrl-C stops waiting; the channel stays set up).`,
		)
		while (true) {
			const found = yield* firstConversation(client, channel)
			if (Option.isSome(found)) {
				return found
			}
			yield* Effect.sleep(Duration.millis(POLL_INTERVAL_MS))
		}
	}).pipe(
		Effect.timeoutOrElse({
			duration: Duration.seconds(seconds),
			orElse: () => Effect.succeed(Option.none<ChannelConversation>()),
		}),
	)

const describeChannel = (name: string, agent: Named, channel: InboundChannel, created: boolean) => [
	`${created ? "Added" : "Already added:"} ${name} channel ${channel.id} for agent ${agent.name} (${agent.id})`,
	...channelStatusLines(name, channel),
]

const isPending = (channel: InboundChannel) => channel.registration?.status === "pending"

const pendingRefusal = (channel: InboundChannel) =>
	new CliFailure({
		message: `Channel ${channel.id} is not pending (registration: ${channel.registration?.status ?? channel.resource_state ?? "unknown"}). Only a pending channel can be finished. To change its app, revoke it with \`${COMMAND} inbound-channels revoke --channel-id ${channel.id}\` and add it again.`,
		exitCode: CONFLICT_EXIT_CODE,
	})

/** Says how to make the vendor's app for a pending channel, writing its manifest when asked. */
const pendingLines = (name: string, channel: InboundChannel, manifestOut: string | undefined) =>
	Effect.gen(function* () {
		const manifest = channel.setup?.manifest
		if (manifest === undefined) {
			return channelStatusLines(name, channel).slice(1)
		}
		const lines: Array<string> = []
		if (manifest.create_url !== undefined) {
			lines.push(
				`Open this link to create the ${name} app with everything set: ${manifest.create_url}`,
			)
		}
		if (manifestOut !== undefined) {
			const fs = yield* FileSystem.FileSystem
			yield* fs
				.writeFileString(manifestOut, `${manifest.body}\n`)
				.pipe(
					Effect.mapError(() => usageError(`Could not write the app manifest to ${manifestOut}.`)),
				)
			lines.push(`Wrote the ${name} app manifest to ${manifestOut}.`)
		} else if (manifest.create_url === undefined) {
			lines.push(`Create the ${name} app from this manifest:`, manifest.body)
		}
		lines.push(`Then install the app to your workspace and copy its bot token and signing secret.`)
		if (channel.registration?.detail !== undefined) {
			lines.push(channel.registration.detail)
		}
		return lines
	})

const channelsAddCommand = Command.make("add", flags, (input) =>
	Effect.gen(function* () {
		const root = yield* RootCommand
		const stdio = yield* Stdio.Stdio
		const human =
			Option.isNone(root.transform) &&
			(root.format === "pretty" || (root.format === "auto" && (yield* stdio.stdoutIsTerminal)))
		const say = (line: string) =>
			human ? writeStdoutLine(escapeTerminalControlCharacters(line)) : writeStderrLine(line)
		const interactive = yield* isInteractive
		const waitSeconds = input.wait
			? Option.getOrElse(input.timeout, () => DEFAULT_WAIT_SECONDS)
			: undefined
		if (waitSeconds !== undefined && waitSeconds <= 0) {
			return yield* usageError("--timeout must be a positive number of seconds.")
		}
		const tokenEnv = yield* optionalTrimmed(input.tokenEnv, "--token-env")
		const signingSecretEnv = yield* optionalTrimmed(input.signingSecretEnv, "--signing-secret-env")
		const applicationId = yield* optionalTrimmed(input.applicationId, "--application-id")
		const manifestOut = yield* optionalTrimmed(input.manifestOut, "--manifest-out")
		const vaultRequested = yield* optionalTrimmed(input.vault, "--vault")
		const client = yield* getClient

		const available = yield* catalogChannels(client)
		let type = yield* optionalTrimmed(input.type, "The channel type")
		if (type === undefined) {
			if (!interactive) {
				return yield* renderOutput(available.map(({ id, name }) => ({ id, name })))
			}
			type = yield* choose(
				"Which channel?",
				available.map(({ id, name }) => ({ title: `${name} (${id})`, value: id })),
			)
		}
		const summary = available.find(({ id }) => id === type)
		if (summary === undefined) {
			return yield* usageError(
				`${type} is not a catalog channel. Choose one of: ${available.map(({ id }) => id).join(", ")}.`,
			)
		}
		const name = summary.name

		const agents = yield* listAll((page) =>
			client.api.agents
				.list({ query: { limit: 100, ...(page === undefined ? {} : { page }) } })
				.pipe(Effect.mapError(formatClientError)),
		)
		const agent = yield* pick(
			{
				noun: "agent",
				flag: "--agent",
				create: `Create one first: \`${COMMAND} run "hello"\` makes a default agent.`,
			},
			agents,
			yield* optionalTrimmed(input.agent, "--agent"),
		)

		const channels = yield* listAll((page) =>
			client.api.inbound_channels
				.list({ query: { limit: 100, ...(page === undefined ? {} : { page }) } })
				.pipe(Effect.mapError(formatClientError)),
		)
		const requestedEnvironment = yield* optionalTrimmed(input.environment, "--environment")
		const chooseEnvironment = (requested: string | undefined) =>
			Effect.gen(function* () {
				const environments = yield* listAll((page) =>
					client.api.environments
						.list({ query: { limit: 100, ...(page === undefined ? {} : { page }) } })
						.pipe(Effect.mapError(formatClientError)),
				)
				return yield* pick(
					{
						noun: "environment",
						flag: "--environment",
						create: `Create one first with \`${COMMAND} environments create\`.`,
					},
					environments,
					requested,
				)
			})
		const existing = channels.filter(
			(candidate) => candidate.type === summary.id && candidate.agent_id === agent.id,
		)
		const target =
			requestedEnvironment !== undefined && existing.length > 0
				? yield* chooseEnvironment(requestedEnvironment)
				: undefined
		const matching =
			target === undefined
				? existing
				: existing.filter((candidate) => candidate.environment_id === target.id)
		if (existing.length > 0 && matching.length === 0) {
			return yield* usageError(
				`The existing ${name} channel uses a different environment. Check --environment or run \`${COMMAND} inbound-channels list\` to see the channels.`,
			)
		}
		if (matching.length > 1) {
			return yield* usageError(
				`More than one ${name} channel matches this agent. Check --environment or use \`${COMMAND} channels finish\` with a pending channel ID.`,
			)
		}
		let channel = matching[0]
		const selectedVault =
			vaultRequested === undefined ? undefined : yield* resolveVault(client, vaultRequested)
		const created = channel === undefined
		const entry = yield* client.api.catalog_entries
			.get({ params: { catalog_entry_id: summary.id } })
			.pipe(Effect.mapError(formatClientError))
		const credentialId = channelCredential(entry)
		if (credentialId === undefined) {
			return yield* usageError(
				`${name} has no token this command can check. Create the channel with \`${COMMAND} inbound-channels create\`.`,
			)
		}
		if (channel === undefined) {
			const given: Readonly<Record<string, string>> = Option.getOrElse(input.setting, () => ({}))
			const known = (entry.api?.settings ?? []).map(({ id }) => id)
			if (Object.keys(given).some((id) => !known.includes(id))) {
				return yield* usageError(
					`${name} has no setting of that name. ${
						known.length === 0
							? "It takes no --setting."
							: `Pass --setting with one of: ${known.join(", ")}.`
					}`,
				)
			}
			const environment = yield* chooseEnvironment(requestedEnvironment)
			const needs = entry.channel
			const appExists = tokenEnv !== undefined && signingSecretEnv !== undefined
			if (needs?.create_without_credential === true && !appExists) {
				if (tokenEnv !== undefined || signingSecretEnv !== undefined) {
					return yield* usageError(
						`Pass --token-env and --signing-secret-env together to connect a ${name} app that exists, or neither to create the app after the channel.`,
					)
				}
				// The channel comes first, so its app is made from a manifest that already points at it.
				const keyed = { headers: { "idempotency-key": yield* client.generateIdempotencyKey } }
				channel = yield* client.api.inbound_channels
					.create({
						...keyed,
						payload: { type: summary.id, agent_id: agent.id, environment_id: environment.id },
					})
					.pipe(
						Effect.mapError((error) => {
							const refusal = formatClientError(error)
							return nextStep(refusal, createRefusalStep(refusal.message))
						}),
					)
			} else {
				const unasked = needs?.inputs.filter((field) => !ASKED_INPUTS.has(field)) ?? []
				if (unasked.length > 0) {
					return yield* usageError(
						`${name} also needs ${unasked.join(", ")}. Create the channel with \`${COMMAND} inbound-channels create\`.`,
					)
				}

				const settings: Record<string, string> = {}
				for (const setting of entry.api?.settings ?? []) {
					const value = Object.hasOwn(given, setting.id) ? given[setting.id] : undefined
					if (value !== undefined && value.trim().length > 0) {
						settings[setting.id] = value.trim()
					} else if (interactive) {
						settings[setting.id] = yield* ask(
							`${setting.label}${setting.help === undefined ? "" : ` (${setting.help})`}`,
							setting.default,
						)
					} else if (setting.default !== undefined) {
						settings[setting.id] = setting.default
					} else {
						return yield* usageError(
							`${name} needs ${setting.label}. Pass --setting ${setting.id}=VALUE.`,
						)
					}
				}

				let appId = applicationId
				if (appId === undefined && needs?.inputs.includes("application_id") === true) {
					if (!interactive) {
						return yield* usageError(`${name} needs its app ID. Pass --application-id ID.`)
					}
					appId = yield* ask(`${name} app ID`)
				}

				let signingSecret =
					signingSecretEnv === undefined
						? undefined
						: yield* secretFromEnv(signingSecretEnv, "--signing-secret-env")
				if (signingSecret === undefined && needs?.inputs.includes("signing_secret") === true) {
					if (!interactive) {
						return yield* usageError(
							`${name} needs its signing secret. Pass --signing-secret-env NAME, naming an environment variable that holds it.`,
						)
					}
					signingSecret = yield* askSecret(`${name} signing secret`)
				}

				let token: Redacted.Redacted<string>
				if (tokenEnv !== undefined) {
					token = yield* secretFromEnv(tokenEnv, "--token-env")
				} else if (interactive) {
					token = yield* askSecret(`${name} bot token`)
				} else {
					const piped = yield* readStdinSecret
					if (Option.isNone(piped)) {
						return yield* usageError(
							`${name} needs its bot token. Pass --token-env NAME, naming an environment variable that holds it, or send the token on stdin.`,
						)
					}
					token = piped.value
				}

				const vaultId = selectedVault ?? (yield* resolveVault(client, undefined))
				const keyed = { headers: { "idempotency-key": yield* client.generateIdempotencyKey } }
				const attached = yield* attachChannelToken(
					client,
					vaultId,
					storeChannelToken(client, {
						name,
						service: summary.id,
						credential: credentialId,
						vaultId,
						token,
						settings,
					}),
					(stored) =>
						client.api.inbound_channels.create({
							...keyed,
							payload: {
								type: summary.id,
								agent_id: agent.id,
								environment_id: environment.id,
								credential: { vault_id: vaultId, credential_id: stored },
								...(appId === undefined ? {} : { application_id: appId }),
								...(signingSecret === undefined ? {} : { signing_secret: signingSecret }),
							},
						}),
					createRefusalStep,
					Effect.void,
				)
				channel = attached.channel
			}
		}

		if (isPending(channel)) {
			yield* say(
				`${created ? "Added" : "Resuming"} ${name} channel ${channel.id} for agent ${agent.name} (${agent.id}). It waits for its ${name} app.`,
			)
			yield* Effect.forEach(yield* pendingLines(name, channel, manifestOut), say, {
				discard: true,
			})
			if (!interactive && (tokenEnv === undefined || signingSecretEnv === undefined)) {
				const command = finishCommand(channel, selectedVault)
				yield* say(`After installing the app, set those two variables and run: ${command}`)
				if (!human) {
					yield* renderOutput({
						type: "channel_setup",
						created,
						channel,
						conversation: null,
						finish_command: command,
					})
				}
				return
			}
			if (tokenEnv === undefined || signingSecretEnv === undefined) {
				yield* say(`After installing the app, paste its bot token and signing secret here.`)
			}
			const token =
				tokenEnv === undefined
					? yield* askSecret(`${name} bot token`, channel.id)
					: yield* secretFromEnv(tokenEnv, "--token-env")
			const signingSecret =
				signingSecretEnv === undefined
					? yield* askSecret(`${name} signing secret`, channel.id)
					: yield* secretFromEnv(signingSecretEnv, "--signing-secret-env")
			const offeredManifest = channel.setup?.manifest !== undefined
			channel = yield* finishPendingChannel(client, {
				name,
				channel,
				credential: credentialId,
				vaultId: selectedVault ?? (yield* resolveVault(client, undefined)),
				token,
				signingSecret,
				applicationId,
			})
			yield* Effect.forEach(
				[
					`Finished ${name} channel ${channel.id}`,
					...channelStatusLines(name, channel, offeredManifest),
				],
				say,
				{ discard: true },
			)
		} else {
			yield* Effect.forEach(describeChannel(name, agent, channel, created), say, {
				discard: true,
			})
		}

		// No message can reach a channel whose webhook the vendor does not have.
		const unregistered = channel.registration?.status === "failed"
		const conversation =
			waitSeconds === undefined || unregistered
				? Option.none<ChannelConversation>()
				: yield* waitForConversation(client, channel, waitSeconds)
		if (Option.isSome(conversation)) {
			yield* say(
				`${created ? "First message arrived" : "The channel has a conversation"}. Session: ${conversation.value.session_id}`,
			)
		}
		if (!human) {
			yield* renderOutput({
				type: "channel_setup",
				created,
				channel,
				conversation: Option.match(conversation, {
					onNone: () => null,
					onSome: ({ id, session_id, kind }) => ({ id, session_id, kind }),
				}),
			})
		}
		if (unregistered) {
			return yield* failure(
				`${name} channel ${channel.id} cannot receive messages: its webhook was not registered.${
					channel.registration?.detail === undefined ? "" : ` ${channel.registration.detail}`
				} Revoke the channel with \`${COMMAND} inbound-channels revoke --channel-id ${channel.id}\`, then run this command again.`,
			)
		}
		if (waitSeconds !== undefined && Option.isNone(conversation)) {
			return yield* actionRequired(
				`No message reached ${name} channel ${channel.id} in time. Do any steps listed above, message the bot, then run \`${COMMAND} channels add ${summary.id} --agent ${agent.id}\` to wait again.`,
			)
		}
	}),
).pipe(
	Command.withDescription(
		"Put an agent on a chat channel: check and store the bot token, create the channel, and wait for its first message. A channel whose app is made from a manifest (Slack) is created first, then finished with the app's token and signing secret.",
	),
	Command.withExamples([
		{
			command: `${COMMAND} channels add telegram`,
			description: "Answer the prompts and message the bot",
		},
		{
			command: `${COMMAND} channels add telegram --agent support --token-env TELEGRAM_BOT_TOKEN --no-wait`,
			description: "Without prompts, as a script or agent would",
		},
		{
			command: `${COMMAND} channels add slack`,
			description:
				"Create the channel, open the link it prints to make the Slack app, then paste the app's token and signing secret",
		},
		{
			command: `${COMMAND} channels add slack --agent support --application-id A0123 --signing-secret-env SLACK_SIGNING_SECRET --token-env SLACK_BOT_TOKEN`,
			description: "Connect a Slack app that already exists",
		},
	]),
)

const finishFlags = {
	channelId: Argument.String("channel_id").pipe(
		Argument.withDescription("The pending channel, as channels add printed it"),
	),
	tokenEnv: tokenEnvFlag,
	signingSecretEnv: signingSecretEnvFlag,
	applicationId: Flag.String("application-id").pipe(
		Flag.withMetavar("ID"),
		Flag.withDescription(
			"The app's ID. Omitted, the app of the first signed delivery is bound to the channel.",
		),
		Flag.optional,
	),
	vault: vaultFlag,
}

const channelsFinishCommand = Command.make("finish", finishFlags, (input) =>
	Effect.gen(function* () {
		const root = yield* RootCommand
		const stdio = yield* Stdio.Stdio
		const human =
			Option.isNone(root.transform) &&
			(root.format === "pretty" || (root.format === "auto" && (yield* stdio.stdoutIsTerminal)))
		const say = (line: string) =>
			human ? writeStdoutLine(escapeTerminalControlCharacters(line)) : writeStderrLine(line)
		const interactive = yield* isInteractive
		const channelId = yield* decodePayload(
			InboundChannelId,
			input.channelId.trim(),
			"The channel ID",
		)
		const tokenEnv = yield* optionalTrimmed(input.tokenEnv, "--token-env")
		const signingSecretEnv = yield* optionalTrimmed(input.signingSecretEnv, "--signing-secret-env")
		const applicationId = yield* optionalTrimmed(input.applicationId, "--application-id")
		const vaultRequested = yield* optionalTrimmed(input.vault, "--vault")
		if (!interactive) {
			const missing = [
				tokenEnv === undefined ? "--token-env NAME" : undefined,
				signingSecretEnv === undefined ? "--signing-secret-env NAME" : undefined,
			].filter((flag) => flag !== undefined)
			if (missing.length > 0) {
				return yield* usageError(
					`Pass ${missing.join(" and ")}, naming environment variables that hold the app's bot token and signing secret.`,
				)
			}
		}
		const client = yield* getClient
		const channel = yield* client.api.inbound_channels
			.get({ params: { channel_id: channelId } })
			.pipe(Effect.mapError(formatClientError))
		if (!isPending(channel)) {
			return yield* pendingRefusal(channel)
		}
		const entry = yield* client.api.catalog_entries
			.get({ params: { catalog_entry_id: channel.type } })
			.pipe(Effect.mapError(formatClientError))
		const name = entry.name
		const credentialId = channelCredential(entry)
		if (credentialId === undefined) {
			return yield* usageError(
				`${name} has no token this command can check. Finish the channel with \`${COMMAND} inbound-channels update\`.`,
			)
		}
		const token =
			tokenEnv === undefined
				? yield* askSecret(`${name} bot token`, channel.id)
				: yield* secretFromEnv(tokenEnv, "--token-env")
		const signingSecret =
			signingSecretEnv === undefined
				? yield* askSecret(`${name} signing secret`, channel.id)
				: yield* secretFromEnv(signingSecretEnv, "--signing-secret-env")
		const finished = yield* finishPendingChannel(client, {
			name,
			channel,
			credential: credentialId,
			vaultId: yield* resolveVault(client, vaultRequested),
			token,
			signingSecret,
			applicationId,
		})
		yield* Effect.forEach(
			[
				`Finished ${name} channel ${finished.id}`,
				...channelStatusLines(name, finished, channel.setup?.manifest !== undefined),
				`Message the bot, then run \`${COMMAND} channels add ${finished.type} --agent ${finished.agent_id}\` to wait for the first message.`,
			],
			say,
			{ discard: true },
		)
		if (!human) {
			yield* renderOutput(finished)
		}
	}),
).pipe(
	Command.withDescription(
		"Finish a channel created before its app: check and store the app's bot token, and give the channel it and the signing secret",
	),
	Command.withExamples([
		{
			command: `${COMMAND} channels finish inc_0123 --token-env SLACK_BOT_TOKEN --signing-secret-env SLACK_SIGNING_SECRET`,
			description: "Finish a pending Slack channel after installing its app",
		},
	]),
)

export const channelsCommand = Command.make("channels").pipe(
	Command.withDescription("Put agents on chat channels"),
	Command.withSubcommands([channelsAddCommand, channelsFinishCommand]),
)
