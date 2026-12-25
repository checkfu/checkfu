import type { channels } from "@checkfu/integrations/channels"
import type { ChannelAddress } from "@checkfu/integrations/channel-messages"
import type { VaultId, WorkspaceId } from "@checkfu/sdk/Schemas"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"

/**
 * The platforms that prove who wrote a direct message: they sign each delivery, or send it with a
 * secret or token of their own, and name the account that wrote. A phone number, an email address or
 * the sender a custom channel states proves nobody, so those channels take no pairing codes.
 */
const VOUCHING_CHANNELS: ReadonlySet<string> = new Set([
	"facebook-messenger",
	"google-chat",
	"line",
	"microsoft-teams",
	"slack",
	"telegram",
	"whatsapp",
] satisfies ReadonlyArray<keyof typeof channels>)

export const vouchesForSender = (type: string) => VOUCHING_CHANNELS.has(type)

// No vowels, so no words, and none of the characters people take for one another.
const ALPHABET = "34679BCDFGHJKMNPQRTVWXY"
const HALF = 4
const CODE_LENGTH = 2 * HALF
// Two halves, with the hyphen they are shown with, a space or nothing between them.
const CODE = `([${ALPHABET}]{${HALF}})[ -]?([${ALPHABET}]{${HALF}})`
const WHOLE_CODE = new RegExp(`^${CODE}$`, "u")
// Looks ahead without taking the text, so a half can end one code and start the next.
const CODE_IN_TEXT = new RegExp(`(?<![0-9A-Z])(?=${CODE}(?![0-9A-Z]))`, "gu")

export const MAX_LIVE_PAIRING_CODES = 100
export const DEFAULT_PAIRING_SECONDS = 600
const PAIRING_WINDOW_MS = 60 * 60 * 1000
const MAX_SENDER_TRIES = 5
const MAX_CHANNEL_TRIES = 1000
const MAX_TOLD_SENDERS = 1000

export const ALREADY_LINKED_TEXT = "This account is already linked, so the code was not used."
export const LINKED_TEXT = "This account is now linked. Send a message to start."

/** A code that links whoever types it in a direct message, kept under its digest and never as itself. */
export interface PairingOffer {
	readonly vaultIds: ReadonlyArray<VaultId>
	readonly expiresAt: number
	/** Who made the code: the actor the link is recorded under. */
	readonly createdBy: string
}

/** One hour of codes that linked nobody. */
export interface PairingTries {
	readonly start: number
	/** Who sent them, one entry a try. */
	readonly senders: ReadonlyArray<string>
	/** Who was told that codes are paused. */
	readonly told: ReadonlyArray<string>
}

/** The line a sender is told about their code, and the link to record before it is sent. */
export interface PairingReply {
	readonly linked?: {
		readonly workspaceId: WorkspaceId
		readonly channelId: string
		readonly identityId: string
		readonly sender: string
		readonly vaultIds: ReadonlyArray<VaultId>
		readonly createdBy: string
	}
	readonly text: string
	readonly thread: string
	readonly address: ChannelAddress
}

export const makePairingCode = (random: SecureRandom.SecureRandom["Service"]) =>
	Effect.map(
		Effect.replicateEffect(random.intBetween(0, ALPHABET.length, { halfOpen: true }), CODE_LENGTH),
		(drawn) => drawn.map((index) => ALPHABET[index]).join(""),
	)

/** The code as people are shown it: two halves with a hyphen between them. */
export const shownPairingCode = (code: string) => `${code.slice(0, HALF)}-${code.slice(HALF)}`

/** The code a message consists of, in either case; null for any other text. */
export const typedPairingCode = (text: string): string | null => {
	const [, first, second] = WHOLE_CODE.exec(text.trim().toUpperCase()) ?? []
	return first === undefined || second === undefined ? null : `${first}${second}`
}

/** Every text in a message that could be a code. */
export const pairingCodesIn = (text: string): ReadonlySet<string> =>
	new Set(
		[...text.toUpperCase().matchAll(CODE_IN_TEXT)].map(
			([, first = "", second = ""]) => `${first}${second}`,
		),
	)

/** The tries of the running hour; an hour starts with its first try. */
export const triesAt = (tries: PairingTries | undefined, now: number): PairingTries =>
	tries !== undefined && now - tries.start < PAIRING_WINDOW_MS
		? tries
		: { start: now, senders: [], told: [] }

export const mayTryPairing = ({ senders }: PairingTries, sender: string) =>
	senders.length < MAX_CHANNEL_TRIES &&
	senders.filter((tried) => tried === sender).length < MAX_SENDER_TRIES

/** True once for each sender in an hour, and for no more senders than the hour's record holds. */
export const shouldTellPaused = ({ told }: PairingTries, sender: string) =>
	told.length < MAX_TOLD_SENDERS && !told.includes(sender)

export const pausedText = ({ start }: PairingTries, now: number) => {
	const minutes = Math.ceil((start + PAIRING_WINDOW_MS - now) / 60_000)
	return `Too many wrong codes were sent, so codes are paused. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}, with a new code if yours has expired.`
}
