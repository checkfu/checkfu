import type { InboundChannel } from "@checkfu/sdk/Api"
import { VaultId } from "@checkfu/sdk/Schemas"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import type { CheckfuClient } from "./Client.ts"
import { CliFailure, formatClientError, usageError } from "./Errors.ts"
import { decodePayload } from "./Input.ts"

/** The vault channel bot tokens are kept in when no other vault is named. */
export const CHANNEL_VAULT_NAME = "Channel credentials"
const MAX_LIST_PAGES = 20

export const listAll = <T>(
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

export const secretFromEnv = (name: string) =>
	secretEnv(name).pipe(
		Effect.flatMap(
			Option.match({
				onNone: () => Effect.fail(usageError(`The environment variable ${name} is not set.`)),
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

export const resolveVault = (client: CheckfuClient, requested: string | undefined) =>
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

/** The channel's registration, receiver URL and what is left to do at the vendor. */
export const channelStatusLines = (name: string, channel: InboundChannel) => {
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
