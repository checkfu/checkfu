import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buffer } from "node:stream/consumers"
import { promisify } from "node:util"
import Checkfu, { secret } from "@checkfu/sdk"
import { CheckfuClient } from "@checkfu/sdk/effect"
import {
	createFetchClient,
	inboundBindingsConfirm,
	inboundBindingsCreate,
	inboundBindingsCreateMcpEventSubscription,
	inboundBindingsDiscoverMcpEvents,
	inboundBindingsList,
	inboundBindingsListMcpEventProfiles,
	inboundBindingsListMcpEventSubscriptions,
	inboundBindingsRegisterSubscription,
	inboundBindingsRetrieve,
	inboundBindingsRetrieveMcpEventSubscription,
	inboundBindingsRevoke,
	inboundBindingsRevokeMcpEventSubscription,
	inboundBindingsSetSigningSecret,
	inboundBindingsSetup,
	inboundBindingsUpdate,
	inboundChannelsCreate,
	inboundChannelsIdentitiesCreate,
	inboundChannelsIdentitiesDelete,
	inboundChannelsIdentitiesList,
	inboundChannelsIdentitiesRetrieve,
	inboundChannelsList,
	inboundChannelsListConversations,
	inboundChannelsListEvents,
	inboundChannelsPairingCodesCreate,
	inboundChannelsRetrieve,
	inboundChannelsRevoke,
	inboundChannelsSendMessage,
	inboundChannelsTest,
	inboundChannelsUpdate,
} from "@checkfu/sdk/fetch"
import openapi from "@checkfu/sdk/openapi.json" with { type: "json" }
import provenance from "@checkfu/sdk/provenance.json" with { type: "json" }
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"

const baseUrl = "https://checkfu.example.com"
const apiKey = "fixture-key"
const input = { type: "webhook", automation_id: "aut_fixture" }
const id = "inb_0123456789abcdef01234567"
const notionId = "inb_111111111111111111111111"
const linearId = "inb_222222222222222222222222"
const githubId = "inb_444444444444444444444444"
const mcpEventId = "inb_555555555555555555555555"
const token = "inb_000000000000000000000000"
const collection = "/v1/inbound_bindings"
const mcpEvents = `${collection}/mcp_events`
const mcpSubscriptions = `${mcpEvents}/subscriptions`
const path = (binding_id) => ({ binding_id })
const at = "2026-01-01T00:00:00.000Z"
const stamps = { metadata: {}, created_at: at, updated_at: at }
const summary = { ...input, id, path: `/v1/incoming/${id}`, ...stamps }
const notion = {
	type: "notion",
	automation_id: "aut_fixture",
	id: notionId,
	path: `/v1/incoming/${notionId}`,
	event: "page.created",
	...stamps,
}
const linear = {
	type: "linear",
	automation_id: "aut_fixture",
	id: linearId,
	path: `/v1/incoming/${linearId}`,
	event: "Issue.create",
	...stamps,
}
const update = { metadata: { team: "core" } }
const updated = { ...summary, metadata: { team: "core" } }
const deleted = { id, type: "inbound_binding_deleted" }
const signingSecret = "fixture-signing-secret"
const verificationToken = "fixture-verification-token"
const page = { data: [summary], next_page: null }
const legacyId = "inb_333333333333333333333333"
const legacyBinding = { ...input, id: legacyId, path: `/v1/incoming/${legacyId}` }
const legacyDecoded = { ...legacyBinding, metadata: {}, created_at: null, updated_at: null }
const wirePage = { ...page, data: [summary, legacyBinding] }
const decodedPage = { ...page, data: [summary, legacyDecoded] }
const receipt = { ...summary, signing_secret: signingSecret }
const decoded = (resource) => ({
	...resource,
	created_at: DateTime.makeUnsafe(resource.created_at),
	updated_at: DateTime.makeUnsafe(resource.updated_at),
})
const setup = { status: "awaiting_confirmation", verification_token: verificationToken }
const confirm = { verification_token: verificationToken }
const setSecret = { signing_secret: signingSecret }
const registration = {
	credential: {
		vault_id: "vlt_000000000000000000000001",
		credential_id: "vcrd_000000000000000000000001",
	},
	events: ["issues"],
	inputs: { owner: "fixture", repo: "event-routing" },
	settings: {},
}
const registered = {
	type: "github",
	id: githubId,
	path: `/v1/incoming/${githubId}`,
	automation_id: "aut_fixture",
	event: "issues.opened",
	subscription: "registered",
	...stamps,
}
const mcpServerUrl = "https://mcp.example.com/events"
const mcpEventProfiles = {
	profiles: [
		{
			id: "example_mcp_events",
			name: "Example MCP Events",
			mcp_server_url: mcpServerUrl,
			reconcile_by_subscribe: true,
			editor_hints: [
				{
					name: "issue.created",
					summary: "Issue created",
					arguments: { project: { type: "string", required: true } },
				},
			],
		},
	],
}
const mcpDiscoverBody = {
	mcp_server_url: mcpServerUrl,
	credential: registration.credential,
}
const mcpDiscovered = { events: ["issue.created"] }
const mcpCreateBody = {
	automation_id: "aut_fixture",
	mcp_server_url: mcpServerUrl,
	credential: registration.credential,
	event: "issue.created",
	arguments: { project: "core" },
}
const mcpSubscription = {
	id: mcpEventId,
	automation_id: "aut_fixture",
	mcp_server_url: mcpServerUrl,
	path: `/v1/incoming/${mcpEventId}`,
	event: "issue.created",
	status: "active",
	cleanup: "unclaimed",
}
const mcpSubscriptionList = { data: [mcpSubscription] }
const mcpSubscriptionRevoked = { ...mcpSubscription, status: "revoked", cleanup: "removed" }
const channelCollection = "/v1/inbound_channels"
const channelId = "inc_0123456789abcdef01234567"
const channelTarget = {
	type: "slack",
	agent_id: "agt_fixture",
	environment_id: "env_fixture",
	application_id: "A0123456789",
	team_id: "T0123456789",
	sender_vaults: { type: "create" },
	connection_requests: { type: "reply" },
}
const channelInput = {
	...channelTarget,
	credential: registration.credential,
	signing_secret: signingSecret,
}
const channelReceipt = {
	credential: registration.credential,
	...channelTarget,
	agent_updates: "follow",
	id: channelId,
	bot_user_id: "U0123456789",
	path: `/v1/incoming/${channelId}`,
}
const channelUpdate = { senders: { type: "any" } }
const channelUpdated = { ...channelReceipt, ...channelUpdate }
const channelDeleted = { id: channelId, type: "inbound_channel_deleted" }
const channelList = { data: [channelReceipt], next_page: null }
const conversationId = "chc_0123456789abcdef0123456789abcdef0123456789abcdef"
const channelConversation = {
	type: "channel_conversation",
	id: conversationId,
	channel_id: channelId,
	kind: "direct",
	session_id: "sess_fixture",
	last_activity_at: at,
}
const conversations = { data: [channelConversation], next_page: null }
const channelEvent = {
	type: "channel_event",
	id: "che_0123456789abcdef01234567",
	channel_id: channelId,
	outcome: "failed",
	reason: "reply_refused",
	conversation_id: conversationId,
	created_at: at,
}
const channelEvents = { data: [channelEvent], next_page: null }
const decodedEvents = {
	...channelEvents,
	data: [{ ...channelEvent, created_at: DateTime.makeUnsafe(at) }],
}
const eventsPath = `${channelCollection}/${channelId}/events`
const channelTest = { text: "Dry run" }
const channelRun = {
	type: "session_run",
	id: "srun_sess_fixture_1",
	session_id: "sess_fixture",
	turn: 1,
	status: "completed",
	stop_reason: { type: "end_turn" },
	text: "Reply",
	usage: null,
	tool_calls: [],
	tool_call_count: 0,
	error: null,
	first_event_seq: 1,
	last_event_seq: 4,
	started_at: at,
	completed_at: at,
	output: null,
	output_grade: null,
	verification: null,
}
// The fixture answers as a server from before handed_off and actor; the clients read them as false and null.
const readChannelRun = { ...channelRun, handed_off: false, actor: null }
const decodedRun = {
	...readChannelRun,
	started_at: DateTime.makeUnsafe(at),
	completed_at: DateTime.makeUnsafe(at),
}
const testPath = `${channelCollection}/${channelId}/test`
const conversationsPath = `${channelCollection}/${channelId}/conversations`
const messagesPath = `${conversationsPath}/${conversationId}/messages`
const channelText = { text: "Daily summary" }
const channelMessage = {
	type: "channel_message",
	id: "chm_0123456789abcdef01234567",
	conversation_id: conversationId,
	created_at: at,
}
const decodedConversations = {
	...conversations,
	data: [{ ...channelConversation, last_activity_at: DateTime.makeUnsafe(at) }],
}
const decodedMessage = { ...channelMessage, created_at: DateTime.makeUnsafe(at) }
const identityId = "chi_0123456789abcdef0123456789abcdef0123456789abcdef"
const identityInput = { sender: "U0123456789", vault_ids: ["vlt_fixture"] }
const channelIdentity = {
	type: "channel_identity",
	id: identityId,
	channel_id: channelId,
	...identityInput,
	created_at: at,
}
const identities = { data: [channelIdentity], next_page: null }
const identitiesPath = `${channelCollection}/${channelId}/identities`
const identityDeleted = { id: identityId, type: "channel_identity_deleted" }
const pairingInput = { vault_ids: ["vlt_fixture"], expires_in_seconds: 600 }
const pairingCode = {
	type: "channel_pairing_code",
	channel_id: channelId,
	code: "ABCD-EFGH",
	expires_at: at,
}
const decodedPairingCode = { ...pairingCode, expires_at: DateTime.makeUnsafe(at) }
const decodedIdentity = { ...channelIdentity, created_at: DateTime.makeUnsafe(at) }
const bindingRequests = [
	[`GET ${collection}?page=${token}`, undefined, 200, wirePage],
	[`POST ${collection}`, input, 201, receipt],
	[`GET ${collection}/${id}`, undefined, 200, summary],
	[`POST ${collection}/${id}`, update, 200, updated],
	[`GET ${collection}/${notionId}/setup`, undefined, 200, setup],
	[`POST ${collection}/${notionId}/confirm`, confirm, 200, notion],
	[`PUT ${collection}/${linearId}/signing_secret`, setSecret, 200, linear],
	[`POST ${collection}/${githubId}/subscription`, registration, 200, registered],
	[`GET ${mcpEvents}/profiles`, undefined, 200, mcpEventProfiles],
	[`POST ${mcpEvents}`, mcpDiscoverBody, 200, mcpDiscovered],
	[`GET ${mcpSubscriptions}?automation_id=aut_fixture`, undefined, 200, mcpSubscriptionList],
	[`POST ${mcpSubscriptions}`, mcpCreateBody, 202, mcpSubscription],
	[`GET ${mcpSubscriptions}/${mcpEventId}`, undefined, 200, mcpSubscription],
	[`DELETE ${mcpSubscriptions}/${mcpEventId}`, undefined, 200, mcpSubscriptionRevoked],
	[`DELETE ${collection}/${id}`, undefined, 200, deleted],
]
const channelRequests = [
	[`POST ${channelCollection}`, channelInput, 201, channelReceipt],
	[`GET ${channelCollection}`, undefined, 200, channelList],
	[`GET ${channelCollection}/${channelId}`, undefined, 200, channelReceipt],
	[`POST ${channelCollection}/${channelId}`, channelUpdate, 200, channelUpdated],
	[`DELETE ${channelCollection}/${channelId}`, undefined, 200, channelDeleted],
	[`POST ${testPath}`, channelTest, 200, channelRun],
	[`GET ${conversationsPath}`, undefined, 200, conversations],
	[`GET ${eventsPath}`, undefined, 200, channelEvents],
	[`POST ${messagesPath}`, channelText, 201, channelMessage],
	[`POST ${identitiesPath}`, identityInput, 201, channelIdentity],
	[`GET ${identitiesPath}`, undefined, 200, identities],
	[`GET ${identitiesPath}/${identityId}`, undefined, 200, channelIdentity],
	[`DELETE ${identitiesPath}/${identityId}`, undefined, 200, identityDeleted],
	[`POST ${channelCollection}/${channelId}/pairing_codes`, pairingInput, 201, pairingCode],
]

assert.match(provenance.openapi.sha256, /^[a-f0-9]{64}$/u)
assert.equal(openapi.paths[collection].get["x-checkfu-mcp"].name, "inbound_bindings_listBindings")
assert.equal(
	openapi.paths[`${collection}/{binding_id}`].get["x-checkfu-mcp"].name,
	"inbound_bindings_getBinding",
)
assert.equal(
	openapi.paths[`${mcpEvents}/profiles`].get["x-checkfu-mcp"].name,
	"inbound_bindings_listMcpEventProfiles",
)
assert.equal(
	openapi.paths[mcpEvents].post["x-checkfu-mcp"].name,
	"inbound_bindings_discoverMcpEvents",
)
assert.equal(
	openapi.paths[mcpSubscriptions].get["x-checkfu-mcp"].name,
	"inbound_bindings_listMcpEventSubscriptions",
)
assert.equal(
	openapi.paths[mcpSubscriptions].post["x-checkfu-mcp"].name,
	"inbound_bindings_createMcpEventSubscription",
)
assert.equal(
	openapi.paths[`${mcpSubscriptions}/{binding_id}`].get["x-checkfu-mcp"].name,
	"inbound_bindings_getMcpEventSubscription",
)
assert.equal(
	openapi.paths[`${mcpSubscriptions}/{binding_id}`].delete["x-checkfu-mcp"].name,
	"inbound_bindings_revokeMcpEventSubscription",
)
for (const [url, method] of [
	[collection, "post"],
	[`${collection}/{binding_id}`, "post"],
	[`${collection}/{binding_id}/setup`, "get"],
	[`${collection}/{binding_id}/confirm`, "post"],
	[`${collection}/{binding_id}/signing_secret`, "put"],
	[`${collection}/{binding_id}/subscription`, "post"],
	[channelCollection, "post"],
	[`${channelCollection}/{channel_id}`, "post"],
	[`${channelCollection}/{channel_id}`, "delete"],
	[`${channelCollection}/{channel_id}/test`, "post"],
	[`${channelCollection}/{channel_id}/conversations/{conversation_id}/messages`, "post"],
	[`${channelCollection}/{channel_id}/identities`, "post"],
	[`${channelCollection}/{channel_id}/identities/{identity_id}`, "delete"],
	[`${channelCollection}/{channel_id}/pairing_codes`, "post"],
]) {
	assert.equal(openapi.paths[url][method]["x-checkfu-mcp"], false)
}
for (const [url, name] of [
	[channelCollection, "inboundChannels_listInboundChannels"],
	[`${channelCollection}/{channel_id}`, "inboundChannels_getInboundChannel"],
	[`${channelCollection}/{channel_id}/conversations`, "inboundChannels_listConversations"],
	[`${channelCollection}/{channel_id}/events`, "inboundChannels_listEvents"],
	[`${channelCollection}/{channel_id}/identities`, "inboundChannels_listIdentities"],
	[`${channelCollection}/{channel_id}/identities/{identity_id}`, "inboundChannels_getIdentity"],
]) {
	assert.equal(openapi.paths[url].get["x-checkfu-mcp"].name, name)
}

const [group, cli] = process.argv.slice(2)
assert.ok(["sdk", "bindings", "channels"].includes(group))
const expected =
	group === "sdk"
		? [...bindingRequests, ...channelRequests]
		: group === "bindings"
			? bindingRequests
			: channelRequests
let calls = 0
const fetch = async (request, init) => {
	const input = typeof request === "string" ? new URL(request, baseUrl) : request
	const sent = new Request(input, init)
	const url = new URL(sent.url)
	const [route, body, status, answer] = expected[calls++ % expected.length]
	assert.equal(url.origin, baseUrl)
	assert.equal(`${sent.method} ${url.pathname}${url.search}`, route)
	assert.equal(sent.headers.get("authorization"), `Bearer ${apiKey}`)
	const key = sent.headers.get("idempotency-key")
	// Both clients make a key for a create that takes one. Plain requests and the CLI send only a given one.
	const client = group === "sdk" && calls <= expected.length * 2
	if (client && [`POST ${mcpSubscriptions}`, `POST ${channelCollection}`].includes(route)) {
		assert.ok(key, `${route} sent no Idempotency-Key`)
	} else {
		assert.equal(key, null)
	}
	assert.deepEqual(sent.body === null ? undefined : await sent.json(), body)
	return Response.json(answer, { status })
}

if (group === "sdk") {
	const client = new Checkfu({ baseURL: baseUrl, apiKey, fetch, maxRetries: 0 })
	try {
		const bindings = client.inboundBindings
		const listed = await bindings.list({ page: token })
		assert.deepEqual({ data: listed.data, next_page: listed.next_page }, decodedPage)
		assert.deepEqual(await bindings.create(input), receipt)
		assert.deepEqual(await bindings.retrieve(id), summary)
		assert.deepEqual(await bindings.update(id, update), updated)
		assert.deepEqual(await bindings.setup(notionId), setup)
		assert.deepEqual(
			await bindings.confirm(notionId, { verification_token: secret(verificationToken) }),
			notion,
		)
		assert.deepEqual(
			await bindings.setSigningSecret(linearId, { signing_secret: secret(signingSecret) }),
			linear,
		)
		assert.deepEqual(await bindings.registerSubscription(githubId, registration), registered)
		assert.deepEqual(await bindings.listMcpEventProfiles(), mcpEventProfiles)
		assert.deepEqual(await bindings.discoverMcpEvents(mcpDiscoverBody), mcpDiscovered)
		assert.deepEqual(
			await bindings.listMcpEventSubscriptions({ automation_id: "aut_fixture" }),
			mcpSubscriptionList,
		)
		assert.deepEqual(await bindings.createMcpEventSubscription(mcpCreateBody), mcpSubscription)
		assert.deepEqual(await bindings.retrieveMcpEventSubscription(mcpEventId), mcpSubscription)
		assert.deepEqual(await bindings.revokeMcpEventSubscription(mcpEventId), mcpSubscriptionRevoked)
		assert.deepEqual(await bindings.revoke(id), deleted)
		const channels = client.inboundChannels
		assert.deepEqual(
			await channels.create({ ...channelInput, signing_secret: secret(signingSecret) }),
			channelReceipt,
		)
		const listedChannels = await channels.list()
		assert.deepEqual(
			{ data: listedChannels.data, next_page: listedChannels.next_page },
			channelList,
		)
		assert.deepEqual(await channels.retrieve(channelId), channelReceipt)
		assert.deepEqual(await channels.update(channelId, channelUpdate), channelUpdated)
		assert.deepEqual(await channels.revoke(channelId), channelDeleted)
		assert.deepEqual(await channels.test(channelId, channelTest), readChannelRun)
		const listedConversations = await channels.listConversations(channelId)
		assert.deepEqual(
			{ data: listedConversations.data, next_page: listedConversations.next_page },
			conversations,
		)
		const listedEvents = await channels.listEvents(channelId)
		assert.deepEqual({ data: listedEvents.data, next_page: listedEvents.next_page }, channelEvents)
		assert.deepEqual(
			await channels.sendMessage(channelId, conversationId, channelText),
			channelMessage,
		)
		assert.deepEqual(await channels.identities.create(channelId, identityInput), channelIdentity)
		const listedIdentities = await channels.identities.list(channelId)
		assert.deepEqual(
			{ data: listedIdentities.data, next_page: listedIdentities.next_page },
			identities,
		)
		assert.deepEqual(await channels.identities.retrieve(channelId, identityId), channelIdentity)
		assert.deepEqual(await channels.identities.delete(channelId, identityId), identityDeleted)
		assert.deepEqual(await channels.pairingCodes.create(channelId, pairingInput), pairingCode)
	} finally {
		await client.close()
	}

	await Effect.runPromise(
		Effect.gen(function* () {
			const { inboundBindings: bindings, inboundChannels: channels } = yield* CheckfuClient
			assert.deepEqual(yield* bindings.list({ page: token }), {
				...page,
				data: [decoded(summary), legacyDecoded],
			})
			assert.deepEqual(yield* bindings.create(input), decoded(receipt))
			assert.deepEqual(yield* bindings.retrieve(id), decoded(summary))
			assert.deepEqual(yield* bindings.update(id, update), decoded(updated))
			assert.deepEqual(yield* bindings.setup(notionId), setup)
			assert.deepEqual(
				yield* bindings.confirm(notionId, { verification_token: secret(verificationToken) }),
				decoded(notion),
			)
			assert.deepEqual(
				yield* bindings.setSigningSecret(linearId, { signing_secret: secret(signingSecret) }),
				decoded(linear),
			)
			assert.deepEqual(
				yield* bindings.registerSubscription(githubId, registration),
				decoded(registered),
			)
			assert.deepEqual(yield* bindings.listMcpEventProfiles(), mcpEventProfiles)
			assert.deepEqual(yield* bindings.discoverMcpEvents(mcpDiscoverBody), mcpDiscovered)
			assert.deepEqual(
				yield* bindings.listMcpEventSubscriptions({ automation_id: "aut_fixture" }),
				mcpSubscriptionList,
			)
			assert.deepEqual(yield* bindings.createMcpEventSubscription(mcpCreateBody), mcpSubscription)
			assert.deepEqual(yield* bindings.retrieveMcpEventSubscription(mcpEventId), mcpSubscription)
			assert.deepEqual(
				yield* bindings.revokeMcpEventSubscription(mcpEventId),
				mcpSubscriptionRevoked,
			)
			assert.deepEqual(yield* bindings.revoke(id), deleted)
			assert.deepEqual(
				yield* channels.create({ ...channelInput, signing_secret: secret(signingSecret) }),
				channelReceipt,
			)
			assert.deepEqual(yield* channels.list(), channelList)
			assert.deepEqual(yield* channels.retrieve(channelId), channelReceipt)
			assert.deepEqual(yield* channels.update(channelId, channelUpdate), channelUpdated)
			assert.deepEqual(yield* channels.revoke(channelId), channelDeleted)
			assert.deepEqual(yield* channels.test(channelId, channelTest), decodedRun)
			assert.deepEqual(yield* channels.listConversations(channelId), decodedConversations)
			assert.deepEqual(yield* channels.listEvents(channelId), decodedEvents)
			assert.deepEqual(
				yield* channels.sendMessage(channelId, conversationId, channelText),
				decodedMessage,
			)
			assert.deepEqual(yield* channels.identities.create(channelId, identityInput), decodedIdentity)
			assert.deepEqual(yield* channels.identities.list(channelId), {
				...identities,
				data: [decodedIdentity],
			})
			assert.deepEqual(yield* channels.identities.retrieve(channelId, identityId), decodedIdentity)
			assert.deepEqual(yield* channels.identities.delete(channelId, identityId), identityDeleted)
			assert.deepEqual(
				yield* channels.pairingCodes.create(channelId, pairingInput),
				decodedPairingCode,
			)
		}).pipe(
			Effect.provide(CheckfuClient.layerFetch({ baseURL: baseUrl, apiKey, fetch, maxRetries: 0 })),
		),
	)

	const request = createFetchClient({ fetch, headers: { authorization: `Bearer ${apiKey}` } })
	assert.deepEqual(await request(inboundBindingsList, { query: { page: token } }), wirePage)
	assert.deepEqual(await request(inboundBindingsCreate, { body: input }), receipt)
	assert.deepEqual(await request(inboundBindingsRetrieve, { path: path(id) }), summary)
	assert.deepEqual(await request(inboundBindingsUpdate, { path: path(id), body: update }), updated)
	assert.deepEqual(await request(inboundBindingsSetup, { path: path(notionId) }), setup)
	assert.deepEqual(
		await request(inboundBindingsConfirm, { path: path(notionId), body: confirm }),
		notion,
	)
	assert.deepEqual(
		await request(inboundBindingsSetSigningSecret, { path: path(linearId), body: setSecret }),
		linear,
	)
	assert.deepEqual(
		await request(inboundBindingsRegisterSubscription, {
			path: path(githubId),
			body: registration,
		}),
		registered,
	)
	assert.deepEqual(await request(inboundBindingsListMcpEventProfiles), mcpEventProfiles)
	assert.deepEqual(
		await request(inboundBindingsDiscoverMcpEvents, { body: mcpDiscoverBody }),
		mcpDiscovered,
	)
	assert.deepEqual(
		await request(inboundBindingsListMcpEventSubscriptions, {
			query: { automation_id: "aut_fixture" },
		}),
		mcpSubscriptionList,
	)
	assert.deepEqual(
		await request(inboundBindingsCreateMcpEventSubscription, { body: mcpCreateBody }),
		mcpSubscription,
	)
	assert.deepEqual(
		await request(inboundBindingsRetrieveMcpEventSubscription, { path: path(mcpEventId) }),
		mcpSubscription,
	)
	assert.deepEqual(
		await request(inboundBindingsRevokeMcpEventSubscription, { path: path(mcpEventId) }),
		mcpSubscriptionRevoked,
	)
	assert.deepEqual(await request(inboundBindingsRevoke, { path: path(id) }), deleted)
	assert.deepEqual(await request(inboundChannelsCreate, { body: channelInput }), channelReceipt)
	assert.deepEqual(await request(inboundChannelsList, {}), channelList)
	assert.deepEqual(
		await request(inboundChannelsRetrieve, { path: { channel_id: channelId } }),
		channelReceipt,
	)
	assert.deepEqual(
		await request(inboundChannelsUpdate, {
			path: { channel_id: channelId },
			body: channelUpdate,
		}),
		channelUpdated,
	)
	assert.deepEqual(
		await request(inboundChannelsRevoke, { path: { channel_id: channelId } }),
		channelDeleted,
	)
	assert.deepEqual(
		await request(inboundChannelsTest, { path: { channel_id: channelId }, body: channelTest }),
		channelRun,
	)
	assert.deepEqual(
		await request(inboundChannelsListConversations, { path: { channel_id: channelId } }),
		conversations,
	)
	assert.deepEqual(
		await request(inboundChannelsListEvents, { path: { channel_id: channelId } }),
		channelEvents,
	)
	assert.deepEqual(
		await request(inboundChannelsSendMessage, {
			path: { channel_id: channelId, conversation_id: conversationId },
			body: channelText,
		}),
		channelMessage,
	)
	const identityPath = { channel_id: channelId, identity_id: identityId }
	assert.deepEqual(
		await request(inboundChannelsIdentitiesCreate, {
			path: { channel_id: channelId },
			body: identityInput,
		}),
		channelIdentity,
	)
	assert.deepEqual(
		await request(inboundChannelsIdentitiesList, { path: { channel_id: channelId } }),
		identities,
	)
	assert.deepEqual(
		await request(inboundChannelsIdentitiesRetrieve, { path: identityPath }),
		channelIdentity,
	)
	assert.deepEqual(
		await request(inboundChannelsIdentitiesDelete, { path: identityPath }),
		identityDeleted,
	)
	assert.deepEqual(
		await request(inboundChannelsPairingCodesCreate, {
			path: { channel_id: channelId },
			body: pairingInput,
		}),
		pairingCode,
	)
	assert.equal(calls, expected.length * 3)

	const openingPage = { data: [], next_page: token }
	for (const repeats of [false, true]) {
		const pages = []
		const options = {
			baseURL: baseUrl,
			apiKey,
			maxRetries: 0,
			fetch: async (input, init) => {
				const url = new URL(new Request(input, init).url)
				assert.equal(url.pathname, collection)
				const requested = url.searchParams.get("page")
				pages.push(requested)
				if (requested === null) {
					return Response.json(openingPage)
				}
				assert.equal(requested, token)
				return Response.json(repeats ? { ...page, next_page: token } : page)
			},
		}
		const promise = new Checkfu(options)
		try {
			const iterate = async () => {
				const items = []
				for await (const item of promise.inboundBindings.list()) {
					items.push(item)
				}
				return items
			}
			if (repeats) {
				await assert.rejects(iterate, { name: "PaginationCursorCycleError" })
			} else {
				const first = await promise.inboundBindings.list()
				assert.deepEqual(first.data, [])
				assert.equal(first.hasNextPage(), true)
				assert.deepEqual((await first.getNextPage()).data, [summary])
				assert.deepEqual(await iterate(), [summary])
			}
		} finally {
			await promise.close()
		}
		await Effect.runPromise(
			Effect.gen(function* () {
				const { inboundBindings } = yield* CheckfuClient
				if (repeats) {
					const result = yield* Effect.result(Stream.runCollect(inboundBindings.listPages()))
					assert.equal(
						Result.isFailure(result) && result.failure._tag,
						"PaginationCursorCycleError",
					)
				} else {
					assert.deepEqual(yield* Stream.runCollect(inboundBindings.listPages()), [
						openingPage,
						{ ...page, data: [decoded(summary)] },
					])
					assert.deepEqual(yield* Stream.runCollect(inboundBindings.listStream()), [
						decoded(summary),
					])
				}
			}).pipe(Effect.provide(CheckfuClient.layerFetch(options))),
		)
		assert.deepEqual(pages, Array.from({ length: repeats ? 2 : 4 }, () => [null, token]).flat())
	}

	const unexpectedEmpty = createFetchClient({
		fetch: async () => new Response(null, { status: 204 }),
	})
	await assert.rejects(unexpectedEmpty(inboundBindingsList), /empty body/u)
} else {
	assert.ok(cli)
	const config = await mkdtemp(join(tmpdir(), "checkfu-inbound-cli-"))
	const server = createServer((request, response) => {
		void (async () => {
			try {
				const body = await buffer(request)
				const result = await fetch(new URL(request.url, baseUrl), {
					method: request.method,
					headers: request.headers,
					...(body.length === 0 ? {} : { body }),
				})
				response.writeHead(result.status, Object.fromEntries(result.headers))
				response.end(Buffer.from(await result.arrayBuffer()))
			} catch (error) {
				response.writeHead(500).end(String(error))
			}
		})()
	})
	try {
		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		const address = server.address()
		assert.ok(address && typeof address !== "string")
		await writeFile(
			join(config, "config.json"),
			JSON.stringify({
				url: `http://127.0.0.1:${address.port}`,
				api_key: apiKey,
			}),
		)
		const execute = promisify(execFile)
		const commands = []
		const run = async (args, payload, group = "inbound-bindings") => {
			const running = execute(process.execPath, [cli, "--format", "json", group, ...args], {
				env: { ...process.env, CHECKFU_CONFIG_DIR: config },
				timeout: 5000,
			})
			running.child.stdin.end(payload === undefined ? "" : JSON.stringify(payload))
			const { stdout } = await running
			commands.push(`${group} ${args[0]}`)
			return stdout
		}
		if (group === "bindings") {
			assert.deepEqual(JSON.parse(await run(["list", "--page", token])), decodedPage)
			assert.deepEqual(JSON.parse(await run(["create"], input)), receipt)
			assert.deepEqual(JSON.parse(await run(["retrieve", "--binding-id", id])), summary)
			assert.deepEqual(JSON.parse(await run(["update", "--binding-id", id], update)), updated)
			assert.deepEqual(JSON.parse(await run(["setup", "--binding-id", notionId])), setup)
			assert.deepEqual(
				JSON.parse(await run(["confirm", "--binding-id", notionId], confirm)),
				notion,
			)
			assert.deepEqual(
				JSON.parse(await run(["set-signing-secret", "--binding-id", linearId], setSecret)),
				linear,
			)
			assert.deepEqual(
				JSON.parse(await run(["register-subscription", "--binding-id", githubId], registration)),
				registered,
			)
			assert.deepEqual(JSON.parse(await run(["list-mcp-event-profiles"])), mcpEventProfiles)
			assert.deepEqual(
				JSON.parse(await run(["discover-mcp-events"], mcpDiscoverBody)),
				mcpDiscovered,
			)
			assert.deepEqual(
				JSON.parse(await run(["list-mcp-event-subscriptions", "--automation-id", "aut_fixture"])),
				mcpSubscriptionList,
			)
			assert.deepEqual(
				JSON.parse(await run(["create-mcp-event-subscription"], mcpCreateBody)),
				mcpSubscription,
			)
			assert.deepEqual(
				JSON.parse(await run(["retrieve-mcp-event-subscription", "--binding-id", mcpEventId])),
				mcpSubscription,
			)
			assert.deepEqual(
				JSON.parse(await run(["revoke-mcp-event-subscription", "--binding-id", mcpEventId])),
				mcpSubscriptionRevoked,
			)
			assert.deepEqual(JSON.parse(await run(["revoke", "--binding-id", id])), deleted)
		} else {
			assert.deepEqual(
				JSON.parse(await run(["create"], channelInput, "inbound-channels")),
				channelReceipt,
			)
			assert.deepEqual(JSON.parse(await run(["list"], undefined, "inbound-channels")), channelList)
			assert.deepEqual(
				JSON.parse(
					await run(["retrieve", "--channel-id", channelId], undefined, "inbound-channels"),
				),
				channelReceipt,
			)
			assert.deepEqual(
				JSON.parse(
					await run(["update", "--channel-id", channelId], channelUpdate, "inbound-channels"),
				),
				channelUpdated,
			)
			assert.deepEqual(
				JSON.parse(await run(["revoke", "--channel-id", channelId], undefined, "inbound-channels")),
				channelDeleted,
			)
			assert.deepEqual(
				JSON.parse(await run(["test", "--channel-id", channelId], channelTest, "inbound-channels")),
				readChannelRun,
			)
			assert.deepEqual(
				JSON.parse(
					await run(
						["list-conversations", "--channel-id", channelId],
						undefined,
						"inbound-channels",
					),
				),
				conversations,
			)
			assert.deepEqual(
				JSON.parse(
					await run(["list-events", "--channel-id", channelId], undefined, "inbound-channels"),
				),
				channelEvents,
			)
			assert.deepEqual(
				JSON.parse(
					await run(
						["send-message", "--channel-id", channelId, "--conversation-id", conversationId],
						channelText,
						"inbound-channels",
					),
				),
				channelMessage,
			)
			const identityGroup = "inbound-channels:identities"
			const identityFlags = ["--channel-id", channelId, "--identity-id", identityId]
			assert.deepEqual(
				JSON.parse(await run(["create", "--channel-id", channelId], identityInput, identityGroup)),
				channelIdentity,
			)
			assert.deepEqual(
				JSON.parse(await run(["list", "--channel-id", channelId], undefined, identityGroup)),
				identities,
			)
			assert.deepEqual(
				JSON.parse(await run(["retrieve", ...identityFlags], undefined, identityGroup)),
				channelIdentity,
			)
			assert.deepEqual(
				JSON.parse(await run(["delete", ...identityFlags], undefined, identityGroup)),
				identityDeleted,
			)
			assert.deepEqual(
				JSON.parse(
					await run(
						["create", "--channel-id", channelId],
						pairingInput,
						"inbound-channels:pairing-codes",
					),
				),
				pairingCode,
			)
		}
		assert.equal(calls, expected.length)
		process.stdout.write(JSON.stringify({ commands }) + "\n")
	} finally {
		server.close()
		await rm(config, { recursive: true, force: true })
	}
}
