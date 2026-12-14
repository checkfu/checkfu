import type { ChannelConversation, InboundChannel } from "@checkfu/sdk/Api"
import { VaultId } from "@checkfu/sdk/Schemas"
import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as Prompt from "effect/cli/Prompt"
import * as Clock from "effect/Clock"
import * as Config from "effect/Config"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import type { CheckfuClient } from "../Client.ts"
import {
	CliFailure,
	actionRequired,
	formatClientError,
	interrupted,
	usageError,
} from "../Errors.ts"
import { decodePayload } from "../Input.ts"
import { COMMAND } from "../Invocation.ts"
import { RootCommand, getClient, renderOutput } from "../RootCommand.ts"
import {
	escapeTerminalControlCharacters,
	writeStderrLine,
	writeStdoutLine,
} from "../TerminalOutput.ts"

/** The vault the command keeps channel bot tokens in when --vault is not given. */
const CHANNEL_VAULT_NAME = "Channel credentials"
const DEFAULT_WAIT_SECONDS = 300
const POLL_INTERVAL_MS = 2000
const MAX_LIST_PAGES = 20
const MAX_SECRET_BYTES = 8 * 1024

/**
 * What creating a channel needs that the catalog entry does not say. Everything else comes from
 * the catalog entry and the API's own answers.
 */
interface ChannelInputs {
	readonly credential?: string
	readonly applicationId?: { readonly label: string }
	readonly signingSecret?: { readonly label: string }
}

const CHANNEL_INPUTS = new Map<string, ChannelInputs>([
	["telegram", { credential: "bot_token" }],
	[
		"slack",
		{
			applicationId: { label: "Slack app ID (Basic Information, App ID)" },
			signingSecret: { label: "Slack signing secret (Basic Information, App Credentials)" },
		},
	],
])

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
			"Environment variable holding the bot token. Without a terminal and without this flag, the token is read from stdin.",
		),
		Flag.optional,
	),
	vault: Flag.String("vault").pipe(
		Flag.withMetavar("ID"),
		Flag.withDescription(
			`Vault to store the bot token in (defaults to the "${CHANNEL_VAULT_NAME}" vault, created when missing)`,
		),
		Flag.optional,
	),
	applicationId: Flag.String("application-id").pipe(
		Flag.withMetavar("ID"),
		Flag.withDescription("The vendor's application ID, for a channel that needs one (Slack)"),
		Flag.optional,
	),
	signingSecretEnv: Flag.String("signing-secret-env").pipe(
		Flag.withMetavar("NAME"),
		Flag.withDescription(
			"Environment variable holding the vendor's signing secret, for a channel that needs one (Slack)",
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

const askSecret = (message: string) =>
	Prompt.run(
		Prompt.Hidden({
			message,
			validate: (value) =>
				value.trim().length === 0 ? Effect.fail("A value is required.") : Effect.succeed(value),
		}),
	).pipe(
		Effect.mapBoth({
			onFailure: promptCancelled,
			onSuccess: (value) => Redacted.make(Redacted.value(value).trim()),
		}),
	)

const listAll = <T>(
	fetchPage: (
		page: string | undefined,
	) => Effect.Effect<
		{ readonly data: ReadonlyArray<T>; readonly next_page: string | null },
		CliFailure
	>,
) =>
	Effect.gen(function* () {
		const all: Array<T> = []
		let page: string | undefined
		for (let i = 0; i < MAX_LIST_PAGES; i++) {
			const response = yield* fetchPage(page)
			all.push(...response.data)
			if (response.next_page === null) {
				break
			}
			page = response.next_page
		}
		return all
	})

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
	const bytes = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	const text = new TextDecoder().decode(bytes).trim()
	return text.length === 0 ? Option.none() : Option.some(Redacted.make(text))
})

const secretFromEnv = (name: string) =>
	Config.option(Config.Redacted(name)).pipe(
		Effect.mapError(() => usageError(`Could not read the environment variable ${name}.`)),
		Effect.flatMap((value) => {
			const trimmed = Option.map(value, (secret) => Redacted.value(secret).trim())
			return Option.isSome(trimmed) && trimmed.value.length > 0
				? Effect.succeed(Redacted.make(trimmed.value))
				: Effect.fail(usageError(`The environment variable ${name} is not set.`))
		}),
	)

const optionalTrimmed = (value: Option.Option<string>, flag: string) =>
	Option.match(value, {
		onNone: () => Effect.succeed<string | undefined>(undefined),
		onSome: (raw) =>
			raw.trim().length === 0
				? Effect.fail(usageError(`${flag} must not be empty.`))
				: Effect.succeed<string | undefined>(raw.trim()),
	})

/** Adds the one thing to do next to an API refusal, keeping its exit code. */
const nextStep = (error: CliFailure, step: string) =>
	new CliFailure({ message: `${error.message}\n${step}`, exitCode: error.exitCode })

const createRefusalStep = (message: string) =>
	message.includes("public API origin")
		? "Pass --signing-secret-env NAME and register the webhook yourself, or deploy with a public API origin."
		: message.toLowerCase().includes("signing secret")
			? "Pass the vendor's signing secret with --signing-secret-env NAME."
			: message.includes("agent or environment")
				? "Check --agent and --environment."
				: "Fix the input named above and run the command again. Nothing was created."

const catalogChannels = (client: CheckfuClient) =>
	listAll((page) =>
		client.api.catalog_entries
			.list({ query: { kind: "channel", limit: 100, ...(page === undefined ? {} : { page }) } })
			.pipe(Effect.mapError(formatClientError)),
	)

const resolveVault = (client: CheckfuClient, requested: string | undefined) =>
	Effect.gen(function* () {
		if (requested !== undefined) {
			const id = yield* decodePayload(VaultId, requested, "--vault")
			const vault = yield* client.api.vaults
				.get({ params: { vault_id: id } })
				.pipe(Effect.mapError(formatClientError))
			return vault.id
		}
		const vaults = yield* listAll((page) =>
			client.api.vaults
				.list({ query: { limit: 100, ...(page === undefined ? {} : { page }) } })
				.pipe(Effect.mapError(formatClientError)),
		)
		const existing = vaults.find(({ display_name }) => display_name === CHANNEL_VAULT_NAME)
		if (existing !== undefined) {
			return existing.id
		}
		const created = yield* client.api.vaults
			.create({
				headers: { "idempotency-key": yield* client.generateIdempotencyKey },
				payload: { display_name: CHANNEL_VAULT_NAME },
			})
			.pipe(Effect.mapError(formatClientError))
		return created.id
	})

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
		const deadline = (yield* Clock.currentTimeMillis) + seconds * 1000
		yield* writeStderrLine(
			`Send your bot a message now. Waiting up to ${seconds === 1 ? "1 second" : `${seconds} seconds`} for it (Ctrl-C stops waiting; the channel stays set up).`,
		)
		while (true) {
			const found = yield* firstConversation(client, channel)
			if (Option.isSome(found)) {
				return found
			}
			const remaining = deadline - (yield* Clock.currentTimeMillis)
			if (remaining <= 0) {
				return Option.none()
			}
			yield* Effect.sleep(Duration.millis(Math.min(POLL_INTERVAL_MS, remaining)))
		}
	})

const describeChannel = (name: string, agent: Named, channel: InboundChannel, created: boolean) => {
	const lines = [
		`${created ? "Added" : "Already added:"} ${name} channel ${channel.id} for agent ${agent.name} (${agent.id})`,
		`Registration: ${channel.registration?.status ?? channel.resource_state ?? "unknown"}${
			channel.registration?.detail === undefined ? "" : ` (${channel.registration.detail})`
		}`,
	]
	if (channel.receiver_url !== undefined) {
		lines.push(`Receiver URL: ${channel.receiver_url}`)
	}
	const steps = channel.setup?.steps ?? []
	if (steps.length > 0) {
		lines.push(`Still to do at ${name}:`)
		steps.forEach((step, index) => lines.push(`  ${index + 1}. ${step}`))
		const values = Object.entries(channel.setup?.values ?? {}).filter(
			([key]) => key !== "receiver_url",
		)
		for (const [key, value] of values) {
			lines.push(`  ${key}: ${value}`)
		}
	}
	return lines
}

export const channelsAddCommand = Command.make("add", flags, (input) =>
	Effect.gen(function* () {
		const root = yield* RootCommand
		const stdio = yield* Stdio.Stdio
		const human =
			Option.isNone(root.transform) &&
			(root.format === "pretty" || (root.format === "auto" && (yield* stdio.stdoutIsTerminal)))
		const interactive = yield* isInteractive
		const waitSeconds = input.wait
			? Option.getOrElse(input.timeout, () => DEFAULT_WAIT_SECONDS)
			: undefined
		if (waitSeconds !== undefined && waitSeconds <= 0) {
			return yield* usageError("--timeout must be a positive number of seconds.")
		}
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
		const needs = CHANNEL_INPUTS.get(summary.id)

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
		let channel = channels.find(
			(existing) => existing.type === summary.id && existing.agent_id === agent.id,
		)
		const created = channel === undefined
		if (channel === undefined) {
			const environments = yield* listAll((page) =>
				client.api.environments
					.list({ query: { limit: 100, ...(page === undefined ? {} : { page }) } })
					.pipe(Effect.mapError(formatClientError)),
			)
			const environment = yield* pick(
				{
					noun: "environment",
					flag: "--environment",
					create: `Create one first with \`${COMMAND} environments create\`.`,
				},
				environments,
				yield* optionalTrimmed(input.environment, "--environment"),
			)

			const entry = yield* client.api.catalog_entries
				.get({ params: { catalog_entry_id: summary.id } })
				.pipe(Effect.mapError(formatClientError))
			const checkable = (entry.api?.credentials ?? []).filter(({ checkable }) => checkable)
			const credentialId =
				needs?.credential ??
				(
					checkable.find(({ id }) => id === "bot_token") ??
					(checkable.length === 1 ? checkable[0] : undefined)
				)?.id
			if (credentialId === undefined) {
				return yield* usageError(
					`${name} has no token this command can check. Create the channel with \`${COMMAND} inbound-channels create\`.`,
				)
			}

			const given: Readonly<Record<string, string>> = Option.getOrElse(input.setting, () => ({}))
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

			let applicationId = yield* optionalTrimmed(input.applicationId, "--application-id")
			if (applicationId === undefined && needs?.applicationId !== undefined) {
				if (!interactive) {
					return yield* usageError(`${name} needs its app ID. Pass --application-id ID.`)
				}
				applicationId = yield* ask(needs.applicationId.label)
			}

			const signingSecretEnv = yield* optionalTrimmed(
				input.signingSecretEnv,
				"--signing-secret-env",
			)
			let signingSecret =
				signingSecretEnv === undefined ? undefined : yield* secretFromEnv(signingSecretEnv)
			if (signingSecret === undefined && needs?.signingSecret !== undefined) {
				if (!interactive) {
					return yield* usageError(
						`${name} needs its signing secret. Pass --signing-secret-env NAME, naming an environment variable that holds it.`,
					)
				}
				signingSecret = yield* askSecret(needs.signingSecret.label)
			}

			const tokenEnv = yield* optionalTrimmed(input.tokenEnv, "--token-env")
			let token: Redacted.Redacted<string>
			if (tokenEnv !== undefined) {
				token = yield* secretFromEnv(tokenEnv)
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

			const vaultId = yield* resolveVault(client, yield* optionalTrimmed(input.vault, "--vault"))
			const credential = yield* client.api.vaults
				.createCatalogCredential({
					params: { vault_id: vaultId },
					headers: { "idempotency-key": yield* client.generateIdempotencyKey },
					payload: {
						service: summary.id,
						credential: credentialId,
						token,
						...(Object.keys(settings).length === 0 ? {} : { settings }),
					},
				})
				.pipe(
					Effect.mapError((error) =>
						nextStep(
							formatClientError(error),
							`The token was not stored. Copy it again from ${name} and run the command again.`,
						),
					),
				)

			channel = yield* client.api.inbound_channels
				.create({
					payload: {
						type: summary.id,
						agent_id: agent.id,
						environment_id: environment.id,
						credential: { vault_id: vaultId, credential_id: credential.id },
						...(applicationId === undefined ? {} : { application_id: applicationId }),
						...(signingSecret === undefined ? {} : { signing_secret: signingSecret }),
					},
				})
				.pipe(
					Effect.catch((error) =>
						Effect.gen(function* () {
							const refusal = formatClientError(error)
							// A token no channel uses should not stay behind in the vault.
							yield* client.api.vaults
								.deleteCredential({ params: { vault_id: vaultId, credential_id: credential.id } })
								.pipe(Effect.ignore)
							return yield* nextStep(refusal, createRefusalStep(refusal.message))
						}),
					),
				)
		}

		const lines = describeChannel(name, agent, channel, created)
		yield* Effect.forEach(
			lines,
			(line) =>
				human ? writeStdoutLine(escapeTerminalControlCharacters(line)) : writeStderrLine(line),
			{ discard: true },
		)

		const conversation =
			waitSeconds === undefined
				? Option.none<ChannelConversation>()
				: yield* waitForConversation(client, channel, waitSeconds)
		if (Option.isSome(conversation)) {
			const line = `${created ? "First message arrived" : "The channel has a conversation"}. Session: ${conversation.value.session_id}`
			yield* human ? writeStdoutLine(escapeTerminalControlCharacters(line)) : writeStderrLine(line)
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
		if (waitSeconds !== undefined && Option.isNone(conversation)) {
			return yield* actionRequired(
				`No message reached ${name} channel ${channel.id} in time. Do any steps listed above, message the bot, then run \`${COMMAND} channels add ${summary.id} --agent ${agent.id}\` to wait again.`,
			)
		}
	}),
).pipe(
	Command.withDescription(
		"Put an agent on a chat channel: check and store the bot token, create the channel, and wait for its first message",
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
			command: `${COMMAND} channels add slack --agent support --application-id A0123 --signing-secret-env SLACK_SIGNING_SECRET --token-env SLACK_BOT_TOKEN`,
			description: "A Slack app, which also needs its app ID and signing secret",
		},
	]),
)

export const channelsCommand = Command.make("channels").pipe(
	Command.withDescription("Put agents on chat channels"),
	Command.withSubcommands([channelsAddCommand]),
)
