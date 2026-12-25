import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Schedule from "effect/Schedule"
import { expect, it } from "vitest"
import { InboundChannels } from "../src/Incoming/InboundChannels.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	firstWorkspaceDeletionStep,
	runWorkspaceDeletionStep,
} from "../src/Workspaces/WorkspaceDeletion.ts"
import type { WorkspaceDeletionStep } from "../src/Workspaces/WorkspaceDeletion.ts"
import { channelIn, inWorld, message, openWorkspace, rowsOf } from "./helpers/ChannelWorld.ts"
import type { World } from "./helpers/ChannelWorld.ts"

/** A channel with a linked account, a waiting pairing code and a conversation it has answered in. */
const usedChannel = (
	{ call, deliver, host, replies }: World,
	{ workspace, make, target, vault }: Effect.Success<ReturnType<typeof openWorkspace>>,
	user: string,
) =>
	Effect.gen(function* () {
		const secret = `signing-secret-of-${user}`
		const channel = channelIn(
			yield* make("/v1/inbound_channels", { ...target, signing_secret: secret }),
		)
		const at = `/v1/inbound_channels/${channel.id}`
		yield* make(`${at}/identities`, { sender: user, vault_ids: [vault] })
		yield* make(`${at}/pairing_codes`, { vault_ids: [vault] })
		const answered = replies.length + 1
		expect(yield* deliver(channel.path, secret, message("1760000000.000001", user, "Hello"))).toBe(
			200,
		)
		yield* host.fire.pipe(
			Effect.repeat({
				times: 100,
				schedule: Schedule.spaced("100 millis"),
				until: () => replies.length >= answered,
			}),
		)
		expect(replies).toHaveLength(answered)
		const conversations = yield* call("GET", `${at}/conversations`, undefined, workspace)
		expect(rowsOf(conversations.body)).toBe(1)
		expect(yield* host.held(channel.id)).toContain(secret)
		expect(yield* host.held(channel.id)).toContain(user)
		return { ...channel, at, secret, user }
	})

it(
	"erases a deleted workspace's channels, revoked ones too, and nothing of another workspace's",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { call, deliver, host, replies } = world
				const kept = yield* openWorkspace(world, "Kept")
				const gone = yield* openWorkspace(world, "Gone")
				const stays = yield* usedChannel(world, kept, "UKEPT")
				const live = yield* usedChannel(world, gone, "ULIVE")
				const revoked = yield* usedChannel(world, gone, "UREVOKED")
				expect((yield* call("DELETE", revoked.at, undefined, gone.workspace)).status).toBe(200)
				const before = yield* host.held(stays.id)

				expect(yield* call("DELETE", `/v1/workspaces/${gone.workspace}`)).toMatchObject({
					status: 200,
				})
				expect(yield* host.held(stays.id)).toBe(before)
				expect((yield* call("GET", `/v1/workspaces/${gone.workspace}`)).status).toBe(404)
				for (const { id, path, secret, user } of [live, revoked]) {
					const answered = replies.length
					const left = yield* host.held(id)
					for (const text of [user, secret, "vault-fixture", gone.vault, "sess_", "pairing"]) {
						expect(left).not.toContain(text)
					}
					expect(yield* deliver(path, secret, message("1760000000.000002", user, "Again"))).toBe(
						404,
					)
					yield* host.fire
					expect(yield* host.held(id)).toBe(left)
					expect(replies).toHaveLength(answered)
					expect(yield* host.held(`directory:${gone.workspace}`)).not.toContain(id)
				}
				const sessions = yield* (yield* TenantClient).forTenant(gone.workspace).pageListingRows(
					{
						kind: "session",
						workspace_id: gone.workspace,
						agent_id: null,
						order: "asc",
						include_archived: true,
					},
					undefined,
					10,
				)
				expect(sessions).toEqual([])

				expect(yield* call("GET", stays.at, undefined, kept.workspace)).toMatchObject({
					status: 200,
					body: { id: stays.id },
				})
				for (const list of ["conversations", "identities"]) {
					const page = yield* call("GET", `${stays.at}/${list}`, undefined, kept.workspace)
					expect(rowsOf(page.body), list).toBe(1)
				}
			}),
		),
)

it(
	"goes on where a deletion was cut, and stays erasing until every channel has confirmed",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { channels, host } = world
				const gone = yield* openWorkspace(world, "Cut")
				const channel = yield* usedChannel(world, gone, "UCUT")
				const { directory } = yield* TenantClient
				yield* directory.beginWorkspaceErasure(gone.workspace, false)
				const status = Effect.map(directory.getWorkspace(gone.workspace), (row) => row?.status)
				let page: WorkspaceDeletionStep | null = firstWorkspaceDeletionStep(gone.workspace)
				const step = (saved: WorkspaceDeletionStep, service: typeof channels) =>
					runWorkspaceDeletionStep(saved).pipe(Effect.provideService(InboundChannels, service))
				while (page !== null && page.phase !== "channels") {
					page = yield* step(page, channels)
				}
				if (page === null) {
					throw new Error("The deletion has no page for channels")
				}
				const lost = Effect.die(new Error("lost reply"))
				for (const erasePage of [
					() => lost,
					(...args: Parameters<typeof channels.erasePage>) =>
						Effect.andThen(channels.erasePage(...args), lost),
				]) {
					const cut = yield* Effect.exit(step(page, { ...channels, erasePage }))
					expect(Exit.isFailure(cut)).toBe(true)
					expect(yield* status).toBe("erasing")
				}
				while (page !== null) {
					page = yield* step(page, channels)
				}
				expect(yield* status).toBe("erased")
				expect(yield* host.held(channel.id)).not.toContain(channel.user)
			}),
		),
)

it.each(["vaults", "records"] as const)(
	"erases the channels of a deletion an earlier walk saved at its %s page",
	{ timeout: 90_000 },
	(phase) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { channels, host } = world
				const gone = yield* openWorkspace(world, "Upgraded")
				const channel = yield* usedChannel(world, gone, "UOLD")
				const { directory } = yield* TenantClient
				yield* directory.beginWorkspaceErasure(gone.workspace, false)
				const step = (saved: WorkspaceDeletionStep) =>
					runWorkspaceDeletionStep(saved).pipe(Effect.provideService(InboundChannels, channels))
				let page = yield* step({
					workspace_id: gone.workspace,
					phase,
					after: null,
					step: 7,
					walk: 2,
				})
				expect(page).toMatchObject({ phase: "runs", step: 8, walk: 3 })
				while (page !== null) {
					page = yield* step(page)
				}
				expect((yield* directory.getWorkspace(gone.workspace))?.status).toBe("erased")
				const left = yield* host.held(channel.id)
				expect(left).not.toContain(channel.user)
				expect(left).not.toContain(channel.secret)
			}),
		),
)

it(
	"erases the channels of a workspace v0.0.9 deleted, when its delete is sent again",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { call, host, tenantClient } = world
				const gone = yield* openWorkspace(world, "Gone")
				const channel = yield* usedChannel(world, gone, "UOLD")
				const { directory } = yield* TenantClient
				yield* directory.beginWorkspaceErasure(gone.workspace, false)
				yield* directory.completeWorkspaceErasure(gone.workspace)
				tenantClient
					.dbFor(DEFAULT_WORKSPACE_ID)
					.prepare("UPDATE workspaces SET records_erased = 0 WHERE id = ?")
					.run(gone.workspace)

				expect((yield* call("DELETE", `/v1/workspaces/${gone.workspace}`)).status).toBe(200)
				const left = yield* host.held(channel.id)
				expect(left).not.toContain(channel.user)
				expect(left).not.toContain(channel.secret)
				expect(yield* host.held(`directory:${gone.workspace}`)).not.toContain(channel.id)
			}),
		),
)

it(
	"stores nothing of a channel whose creation is under way when its workspace is deleted",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { call, checks, host } = world
				const gone = yield* openWorkspace(world, "Late")
				const reached = Promise.withResolvers<void>()
				const go = Promise.withResolvers<void>()
				checks.before = Effect.andThen(
					Effect.sync(() => reached.resolve()),
					Effect.promise(() => go.promise),
				)
				const pending = yield* Effect.forkChild(
					call(
						"POST",
						"/v1/inbound_channels",
						{ ...gone.target, signing_secret: "late-signing-secret" },
						gone.workspace,
					),
				)
				yield* Effect.promise(() => reached.promise)
				expect((yield* call("DELETE", `/v1/workspaces/${gone.workspace}`)).status).toBe(200)
				go.resolve()
				expect((yield* Fiber.join(pending)).status).toBe(404)
				for (const name of host.names()) {
					expect(yield* host.held(name), name).not.toContain("late-signing-secret")
				}
			}),
		),
)

it.each(["live", "revoked"])(
	"erases a %s channel its workspace does not list, once it is revoked by id",
	{ timeout: 90_000 },
	(state) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { call, host } = world
				const gone = yield* openWorkspace(world, "Unlisted")
				const channel = yield* usedChannel(world, gone, "UOLD")
				const revoke = Effect.map(
					call("DELETE", channel.at, undefined, gone.workspace),
					({ status }) => status,
				)
				if (state === "revoked") {
					expect(yield* revoke).toBe(200)
				}
				yield* host.unlist(gone.workspace, channel.id)
				expect(yield* host.held(`directory:${gone.workspace}`)).not.toContain(channel.id)
				expect(yield* host.held(channel.id)).toContain(channel.user)

				expect(yield* revoke).toBe(200)
				expect((yield* call("DELETE", `/v1/workspaces/${gone.workspace}`)).status).toBe(200)
				const left = yield* host.held(channel.id)
				for (const text of [channel.user, channel.secret, "vault-fixture", "sess_"]) {
					expect(left).not.toContain(text)
				}
			}),
		),
)
