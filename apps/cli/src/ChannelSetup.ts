import type { InboundChannel } from "@checkfu/sdk/Api"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { VaultId } from "@checkfu/sdk/Schemas"
import type { CredentialId } from "@checkfu/sdk/Schemas"
import * as Console from "effect/Console"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import type { CheckfuClient } from "./Client.ts"
import {
	CliFailure,
	apiErrorStatus,
	failure,
	formatClientError,
	isApiErrorEnvelope,
	isTransientHttpStatus,
	usageError,
} from "./Errors.ts"
import { decodePayload } from "./Input.ts"
import { COMMAND } from "./Invocation.ts"
import { shellQuote } from "./ShellQuote.ts"
import { saysItsOwnStop } from "./Signals.ts"

/** The vault channel bot tokens are kept in when no other vault is named. */
export const CHANNEL_VAULT_NAME = "Channel credentials"
const MAX_LIST_PAGES = 20

export const listAll = <T, R = never>(
	fetchPage: (
		page: string | undefined,
	) => Effect.Effect<
		{ readonly data: ReadonlyArray<T>; readonly next_page: string | null },
		CliFailure,
		R
	>,
) =>
	Effect.gen(function* () {
		const all: Array<T> = []
		let page: string | undefined
		for (let i = 0; i < MAX_LIST_PAGES; i++) {
			const response = yield* fetchPage(page)
			all.push(...response.data)
			if (response.next_page === null) {
				return all
			}
			page = response.next_page
		}
		return yield* usageError(
			`Listing exceeded ${MAX_LIST_PAGES} pages. Narrow the selection and retry.`,
		)
	})

/** A trimmed, non-empty secret from the environment variable, or none. */
export const secretEnv = (name: string) =>
	Config.option(Config.Redacted(name)).pipe(
		Effect.mapBoth({
			onFailure: () => usageError(`Could not read the environment variable ${name}.`),
			onSuccess: (value) =>
				Option.flatMap(value, (secret) => {
					const trimmed = Redacted.value(secret).trim()
					return trimmed.length === 0 ? Option.none() : Option.some(Redacted.make(trimmed))
				}),
		}),
	)

/** The secret in the variable `flag` names. The name is not repeated: it may be the secret itself. */
export const secretFromEnv = (name: string, flag: "--token-env" | "--signing-secret-env") =>
	secretEnv(name).pipe(
		Effect.orElseSucceed(Option.none<Redacted.Redacted>),
		Effect.flatMap(
			Option.match({
				onNone: () =>
					Effect.fail(
						usageError(
							`The environment variable that ${flag} names is not set. Pass the name of a variable, not the secret itself.`,
						),
					),
				onSome: Effect.succeed,
			}),
		),
	)

/** Adds the one thing to do next to an API refusal, keeping its exit code. */
export const nextStep = (error: CliFailure, step: string) =>
	new CliFailure({ message: `${error.message}\n${step}`, exitCode: error.exitCode })

export const catalogChannels = (client: CheckfuClient) =>
	listAll((page) =>
		client.api.catalog_entries
			.list({ query: { kind: "channel", limit: 100, ...(page === undefined ? {} : { page }) } })
			.pipe(Effect.mapError(formatClientError)),
	)

export const resolveVault = (client: CheckfuClient, requested: string | undefined, key?: string) =>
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
				headers: { "idempotency-key": key ?? (yield* client.generateIdempotencyKey) },
				payload: { display_name: CHANNEL_VAULT_NAME },
			})
			.pipe(Effect.mapError(formatClientError))
		return created.id
	})

/**
 * The channel's registration, receiver URL and what is left to do at the vendor. Nothing records whether
 * an app was made from the manifest it was offered, so the steps then say for which app they are.
 */
export const channelStatusLines = (
	name: string,
	channel: InboundChannel,
	offeredManifest = false,
) => {
	const lines = [
		`Registration: ${channel.registration?.status ?? channel.resource_state ?? "unknown"}${
			channel.registration?.detail === undefined ? "" : ` (${channel.registration.detail})`
		}`,
	]
	if (channel.receiver_url !== undefined) {
		lines.push(`Receiver URL: ${channel.receiver_url}`)
	}
	const steps = channel.setup?.steps ?? []
	if (steps.length > 0) {
		lines.push(
			offeredManifest
				? `If you created the ${name} app from the manifest, nothing is left at ${name}. Otherwise do these steps there:`
				: `Still to do at ${name}:`,
		)
		steps.forEach((step, index) => lines.push(`  ${index + 1}. ${step}`))
		const values = Object.entries(channel.setup?.values ?? {}).filter(
			([key]) => key !== "receiver_url",
		)
		for (const [key, value] of values) {
			lines.push(`  ${key}: ${value}`)
		}
	}
	if (channel.refused_agent_update !== undefined) {
		lines.push(`Agent update refused: ${channel.refused_agent_update.message}`)
	}
	return lines
}

/** The parts of a catalog entry that storing a channel's token reads. */
export interface ChannelCatalogEntry {
	readonly channel?: { readonly credential: string } | undefined
	readonly api?:
		| {
				readonly credentials: ReadonlyArray<{ readonly id: string; readonly checkable: boolean }>
		  }
		| undefined
}

/** The catalog credential a channel's bot token is checked and stored as, or none. */
export const channelCredential = (entry: ChannelCatalogEntry) => {
	const checkable = (entry.api?.credentials ?? []).filter(({ checkable }) => checkable)
	return (
		entry.channel?.credential ??
		(
			checkable.find(({ id }) => id === "bot_token") ??
			(checkable.length === 1 ? checkable[0] : undefined)
		)?.id
	)
}

/** Checks the token with the vendor and stores it in the vault, answering the credential's ID. */
export const storeChannelToken = <R = never>(
	client: CheckfuClient,
	input: {
		readonly name: string
		readonly service: string
		readonly credential: string
		readonly vaultId: VaultId
		readonly token: Redacted.Redacted<string>
		readonly settings?: Readonly<Record<string, string>>
		/** What to do when the vendor refuses the token, in place of running the command again. */
		readonly whenRefused?: string
		readonly key?: string
		readonly onRejected?: Effect.Effect<void, CliFailure, R>
	},
) =>
	Effect.gen(function* () {
		const stored = yield* client.api.vaults
			.createCatalogCredential({
				params: { vault_id: input.vaultId },
				headers: { "idempotency-key": input.key ?? (yield* client.generateIdempotencyKey) },
				payload: {
					service: input.service,
					credential: input.credential,
					token: input.token,
					...(input.settings === undefined || Object.keys(input.settings).length === 0
						? {}
						: { settings: input.settings }),
				},
			})
			.pipe(
				Effect.catch((error) =>
					Effect.gen(function* () {
						if (
							input.onRejected &&
							isApiErrorEnvelope(error) &&
							!isTransientHttpStatus(apiErrorStatus(error))
						) {
							yield* input.onRejected
						}
						const refusal = formatClientError(error)
						return yield* isApiErrorEnvelope(error) &&
						error.error.code === ERROR_CODES.credentialRefused
							? nextStep(
									refusal,
									input.whenRefused ??
										`The token was not stored. Copy it again from ${input.name} and run the command again.`,
								)
							: refusal
					}),
				),
			)
		return stored.id
	})

/** Removes a stored token no channel uses. */
export const forgetChannelToken = (
	client: CheckfuClient,
	vaultId: VaultId,
	credentialId: CredentialId,
) =>
	client.api.vaults
		.deleteCredential({ params: { vault_id: vaultId, credential_id: credentialId } })
		.pipe(
			Effect.catch((error) =>
				isApiErrorEnvelope(error) && error.error.type === "not_found_error"
					? Effect.void
					: Effect.fail(
							failure(
								`Could not confirm removal of credential ${credentialId} in vault ${vaultId}. Check its channel references before retrying cleanup.`,
							),
						),
			),
		)

/** A refusal by the API proves that the new credential is unused; a lost channel reply does not. */
export const attachChannelToken = <R>(
	client: CheckfuClient,
	vaultId: VaultId,
	acquire: Effect.Effect<CredentialId, CliFailure, R>,
	attach: (
		id: CredentialId,
	) => Effect.Effect<InboundChannel, Parameters<typeof formatClientError>[0]>,
	advice: (message: string) => string,
	prepare: Effect.Effect<void, CliFailure, R>,
	recoveryState?: {
		readonly replay: boolean
		readonly discard: (id: CredentialId) => Effect.Effect<void, CliFailure, R>
	},
) =>
	Effect.uninterruptibleMask((restore) =>
		Effect.gen(function* () {
			const id = yield* saysItsOwnStop(acquire)
			const cleanup =
				recoveryState === undefined
					? forgetChannelToken(client, vaultId, id)
					: recoveryState.replay
						? Effect.void
						: recoveryState.discard(id)
			const prepared = yield* Effect.exit(restore(prepare))
			if (Exit.isFailure(prepared)) {
				yield* cleanup.pipe(Effect.tapError((error) => Console.error(error.message)))
				return yield* Effect.failCause(prepared.cause)
			}
			const recovery = `Check inbound channels for credential ${id} in vault ${vaultId} before retrying. Remove it only after confirming it is unused.`
			const channel = yield* restore(saysItsOwnStop(attach(id))).pipe(
				Effect.onInterrupt(() => Console.error(recovery)),
				Effect.catch((error) =>
					Effect.gen(function* () {
						if (isApiErrorEnvelope(error) && !isTransientHttpStatus(apiErrorStatus(error))) {
							const refusal = formatClientError(error)
							if (recoveryState?.replay) {
								return yield* nextStep(
									refusal,
									"Restore the original secrets and retry with the same lock file. The previous create may already have succeeded.",
								)
							}
							const step = advice(refusal.message)
							const removal = yield* Effect.result(cleanup)
							return yield* nextStep(
								refusal,
								removal._tag === "Failure" ? `${step}\n${removal.failure.message}` : step,
							)
						}
						const channels = yield* listAll((page) =>
							client.api.inbound_channels
								.list({ query: { limit: 100, ...(page === undefined ? {} : { page }) } })
								.pipe(Effect.mapError(formatClientError)),
						).pipe(Effect.mapError(() => failure(recovery)))
						const attached = channels.filter(
							(row) => row.credential?.vault_id === vaultId && row.credential.credential_id === id,
						)
						if (attached.length !== 1 || attached[0] === undefined) {
							return yield* failure(recovery)
						}
						return attached[0]
					}),
				),
			)
			return { channel, credential: { vault_id: vaultId, credential_id: id } }
		}),
	)

/** Stores the bot token and finishes a pending channel with it and the signing secret. */
export const finishPendingChannel = (
	client: CheckfuClient,
	input: {
		readonly name: string
		readonly channel: InboundChannel
		readonly credential: string
		readonly vaultId: VaultId
		readonly token: Redacted.Redacted<string>
		readonly signingSecret: Redacted.Redacted<string>
		readonly applicationId: string | undefined
	},
) =>
	attachChannelToken(
		client,
		input.vaultId,
		storeChannelToken(client, {
			name: input.name,
			service: input.channel.type,
			credential: input.credential,
			vaultId: input.vaultId,
			token: input.token,
		}),
		(credentialId) =>
			client.api.inbound_channels.update({
				params: { channel_id: input.channel.id },
				payload: {
					credential: { vault_id: input.vaultId, credential_id: credentialId },
					signing_secret: input.signingSecret,
					...(input.applicationId === undefined ? {} : { application_id: input.applicationId }),
				},
			}),
		() =>
			`The channel still waits for its ${input.name} app. Check the bot token and signing secret, then run \`${finishCommand(input.channel, input.vaultId)}\`.`,
		Effect.void,
	).pipe(Effect.map(({ channel }) => channel))

/** The command that finishes a pending channel without prompts, naming the variables to set. */
export const finishCommand = (channel: InboundChannel, vault?: VaultId) => {
	const prefix = channel.type.toUpperCase().replaceAll(/[^A-Z0-9]/gu, "_")
	return `${COMMAND} channels finish ${shellQuote(channel.id)} --token-env ${prefix}_BOT_TOKEN --signing-secret-env ${prefix}_SIGNING_SECRET${vault === undefined ? "" : ` --vault ${shellQuote(vault)}`}`
}
