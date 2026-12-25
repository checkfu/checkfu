import type Checkfu from "@checkfu/sdk"
import {
	channelBridgeOptions,
	readChannelBridgeReply,
	signChannelBridgeMessage,
} from "@checkfu/sdk/ChannelBridge"

// A personal assistant built on Checkfu. Each end user gets one conversation that lasts as long as
// they use the product, a memory store that outlives any single conversation, and a morning
// check-in that runs on a schedule. The agent starts a machine only when a request needs one.

const NOTES = "/mnt/memory/notes"

const SYSTEM = `You are a personal assistant. Each person talks to you in one conversation that lasts for months.
Keep what you learn about them in ${NOTES}: read it before you answer, and write down anything worth remembering.
When a request needs a computer, such as running code or working with files, use bash.`

const CHECK_IN = `It is morning. Read ${NOTES} and write the person a short check-in that uses what you know about them.`

export interface AssistantOptions {
	readonly client: Checkfu
	/** The Checkfu API origin the channel's delivery path is relative to. */
	readonly apiUrl: string
	readonly model: string
	/** This product's public HTTPS address for the agent's replies. */
	readonly replyUrl: string
	/** This product's public HTTPS address for Checkfu's webhook deliveries. */
	readonly webhookUrl: string
	/** When each person's check-in runs. Defaults to 8am in their time zone. */
	readonly checkIn?: (timezone: string) => CheckInTimes
}

/** Cron times, at most one an hour, in the person's time zone. */
export interface CheckInTimes {
	readonly expression: string
	readonly timezone: string
}

export interface Message {
	readonly user: string
	readonly text: string
}

interface User {
	readonly id: string
	readonly channelId: string
	readonly channelPath: string
	readonly memoryStoreId: string
	readonly incomingSecret: string
	readonly outgoingSecret: string
	readonly checkInSessionId: string
}

const signingSecret = () =>
	"whsec_" + btoa(String.fromCodePoint(...crypto.getRandomValues(new Uint8Array(32))))

const dailyAt8 = (timezone: string): CheckInTimes => ({ expression: "0 8 * * *", timezone })

export const createAssistant = async (options: AssistantOptions) => {
	const { client } = options
	const [agent, environment, vault, webhook] = await Promise.all([
		client.agents.create({ name: "Personal assistant", model: options.model, system: SYSTEM }),
		client.environments.create({ name: "Personal assistant machine" }),
		client.vaults.create({ display_name: "Personal assistant replies" }),
		client.webhooks.create({ url: options.webhookUrl, event_types: ["session.status_idled"] }),
	])
	// Checkfu sends this token with each reply. Replies are also signed per person, which is what
	// this product checks.
	const replyCredential = await client.vaults.credentials.create(vault.id, {
		auth: {
			type: "static_secret",
			token: signingSecret(),
			scope: { match: "exact", targets: [options.replyUrl] },
			send: { type: "header", name: "Authorization", value: "Bearer {token}" },
		},
	})
	const users = new Map<string, User>()
	const byCheckIn = new Map<string, User>()

	const addUser = async (id: string, timezone = "UTC"): Promise<void> => {
		const memory = await client.memoryStores.create({ name: "Notes" })
		const incomingSecret = signingSecret()
		const outgoingSecret = signingSecret()
		const channel = await client.inboundChannels.create({
			type: "custom",
			identity_id: "assistant",
			senders: { type: "listed", ids: [id] },
			agent_id: agent.id,
			environment_id: environment.id,
			signing_secret: incomingSecret,
			reply_signing_secret: outgoingSecret,
			credential: { vault_id: vault.id, credential_id: replyCredential.id },
			resources: [{ type: "memory_store", memory_store_id: memory.id }],
			options: channelBridgeOptions(options.replyUrl),
		})
		// The check-in repeats in a session of its own, which reads the notes and cannot change them. It
		// takes no Automation, so the number of people is not bounded by the limit on live Automations.
		const checkIn = await client.sessions.create({
			title: `Morning check-in for ${id}`,
			agent: agent.id,
			environment_id: environment.id,
			resources: [{ type: "memory_store", memory_store_id: memory.id, access: "read_only" }],
		})
		await client.sessions.events.send(checkIn.id, {
			events: [
				{
					type: "user.message",
					content: [{ type: "text", text: CHECK_IN }],
					repeat: (options.checkIn ?? dailyAt8)(timezone),
				},
			],
		})
		const user: User = {
			id,
			channelId: channel.id,
			channelPath: channel.path,
			memoryStoreId: memory.id,
			incomingSecret,
			outgoingSecret,
			checkInSessionId: checkIn.id,
		}
		users.set(id, user)
		byCheckIn.set(checkIn.id, user)
	}

	const userNamed = (id: string): User => {
		const user = users.get(id)
		if (user === undefined) {
			throw new Error(`No user ${id}.`)
		}
		return user
	}

	// A message the person sent through this product's chat. The id makes a resend harmless.
	const send = async (id: string, messageId: string, text: string): Promise<void> => {
		const user = userNamed(id)
		const delivery = await signChannelBridgeMessage(
			{ id: messageId, account: "assistant", space: id, sender: id, text },
			{ secret: user.incomingSecret },
		)
		const response = await fetch(new URL(user.channelPath, options.apiUrl), {
			method: "POST",
			...delivery,
		})
		if (!response.ok) {
			throw new Error(`Checkfu refused the message with ${response.status}.`)
		}
	}

	// The agent's reply, or a check-in, arriving at replyUrl.
	const receiveReply = async (request: Request): Promise<Message | null> => {
		const body: unknown = await request
			.clone()
			.json()
			.catch(() => null)
		const space =
			typeof body === "object" && body !== null && "space" in body ? body.space : undefined
		const user = typeof space === "string" ? users.get(space) : undefined
		if (user === undefined) {
			return null
		}
		const reply = await readChannelBridgeReply(request, {
			secret: user.outgoingSecret,
			space: user.id,
		})
		return reply === null ? null : { user: user.id, text: reply.text }
	}

	const pending = new Map<string, Promise<boolean>>()
	const sent = new Map<string, number>()
	const retentionMs = 14 * 24 * 60 * 60 * 1000
	const maxSent = 2048

	const postCheckIn = async (user: User) => {
		const [run] = (
			await client.sessions.runs.list(user.checkInSessionId, { order: "desc", limit: 1 })
		).data
		if (run?.status !== "completed") {
			return false
		}
		const [conversation] = (await client.inboundChannels.listConversations(user.channelId)).data
		if (run.text === null || run.text === "" || conversation === undefined) {
			return false
		}
		await client.inboundChannels.sendMessage(user.channelId, conversation.id, { text: run.text })
		return true
	}

	// A finished check-in, arriving at webhookUrl. It is posted into the person's conversation, so
	// it reaches them the same way a reply does.
	const receiveWebhook = async (body: string, headers: Headers): Promise<boolean> => {
		// The event names only its type and the session. Conversations send it too, and are not check-ins.
		const event = await client.webhooks.unwrap(body, headers, { secret: webhook.signing_secret })
		const user = byCheckIn.get(event.data.id)
		if (event.data.type !== "session.status_idled" || user === undefined) {
			return false
		}
		const now = Date.now()
		for (const [id, expires] of sent) {
			if (expires > now) {
				break
			}
			sent.delete(id)
		}
		if (sent.has(event.id)) {
			return true
		}
		const active = pending.get(event.id)
		if (active !== undefined) {
			return active
		}
		const delivery = postCheckIn(user)
			.then((delivered) => {
				if (delivered) {
					sent.set(event.id, Date.now() + retentionMs)
					if (sent.size > maxSent) {
						const [oldest] = sent.keys()
						if (oldest !== undefined) {
							sent.delete(oldest)
						}
					}
				}
				return delivered
			})
			.finally(() => pending.delete(event.id))
		pending.set(event.id, delivery)
		return delivery
	}

	return {
		agentId: agent.id,
		addUser,
		send,
		receiveReply,
		receiveWebhook,
		channelOf: (id: string) => userNamed(id).channelId,
		memoryStoreOf: (id: string) => userNamed(id).memoryStoreId,
		checkInOf: (id: string) => userNamed(id).checkInSessionId,
	}
}

export type Assistant = Awaited<ReturnType<typeof createAssistant>>
