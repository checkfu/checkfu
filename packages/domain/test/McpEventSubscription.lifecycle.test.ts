import * as Domain from "@alchemy.run/domain"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import {
	ArmMcpEventSubscription,
	ArmMcpEventSubscriptionLive,
} from "../src/Automation/ArmMcpEventSubscription.policy.ts"
import { AutomationId } from "../src/Automation/Automation.id.ts"
import { McpEventRegistration } from "../src/Automation/McpEventRegistration.external.ts"
import {
	ConfigureMcpEventSubscription,
	McpEventSubscription,
	RequestMcpEventLease,
	RevokeMcpEventSubscription,
} from "../src/Automation/McpEventSubscription.aggregate.ts"
import {
	RunMcpEventSubscription,
	RunMcpEventSubscriptionLive,
} from "../src/Automation/RunMcpEventSubscription.policy.ts"
import { CredentialId } from "../src/Vault/Credential.id.ts"
import { VaultId } from "../src/Vault/Vault.id.ts"
import { WorkspaceId } from "../src/Workspaces/Workspace.id.ts"

class McpEventLifecycle extends Domain.Model("McpEventLifecycle", {
	aggregates: [McpEventSubscription],
	policies: [ArmMcpEventSubscription, RunMcpEventSubscription],
}) {}

const configuration = {
	workspace_id: WorkspaceId.make("workspace_mcp_events"),
	automation_id: AutomationId.make("auto_mcp_events"),
	vault_id: VaultId.make("vlt_mcp_events"),
	credential_id: CredentialId.make("vcrd_mcp_events"),
	credential_revision: "original-revision",
	address: "https://mcp.example.com/rpc",
	callback_url: "https://hooks.example.com/mcp/fixture",
	event: "records.changed",
	arguments_json: '{"collection":"example"}',
	reconcile_by_subscribe: true,
}

it.effect(
	"renews a confirmed MCP lease and dispatches its cleanup once under duplicate commands",
	() => {
		let now = 1
		const platform = InMemory.make({ manual: true, now: () => now })
		const calls: Array<string> = []
		const remote = McpEventRegistration.toLayer(
			Effect.succeed(
				McpEventRegistration.of({
					lease: ({ attempt, expected_remote_id, configuration: target }) =>
						Effect.sync(() => {
							expect(target).toEqual(configuration)
							calls.push(`lease:${attempt}`)
							expect(expected_remote_id).toBe(attempt === 1 ? null : "remote")
							return { lease: { remote_id: "remote", refresh_before: now + 1000 } }
						}),
					remove: ({ remote_id }) =>
						Effect.sync(() => {
							calls.push(`remove:${remote_id}`)
							return { removed: true }
						}),
				}),
			),
		)
		const handlers = Layer.mergeAll(ArmMcpEventSubscriptionLive, RunMcpEventSubscriptionLive).pipe(
			Layer.provide(remote),
		)
		return Effect.gen(function* () {
			const subscriptions = yield* McpEventSubscription
			const subscription_id = "scheduled-mcp-lease"
			const configure = new ConfigureMcpEventSubscription({ subscription_id, configuration })
			yield* subscriptions.send(configure)
			yield* subscriptions.send(configure)
			yield* platform.control.drain
			expect(calls).toEqual(["lease:1"])
			expect(yield* subscriptions.get(subscription_id)).toMatchObject({
				status: "active",
				attempt: 1,
			})

			now = 750
			yield* platform.control.drain
			expect(calls).toEqual(["lease:1"])
			now = 751
			const request = new RequestMcpEventLease({ subscription_id, attempt: 1 })
			yield* subscriptions.send(request)
			yield* subscriptions.send(request)
			yield* platform.control.drain
			expect(calls).toEqual(["lease:1", "lease:2"])
			expect(yield* subscriptions.get(subscription_id)).toMatchObject({
				status: "active",
				attempt: 2,
				lease: { remote_id: "remote", refresh_before: 1751 },
			})
			const revoke = new RevokeMcpEventSubscription({ subscription_id })
			yield* subscriptions.send(revoke)
			yield* subscriptions.send(revoke)
			yield* platform.control.drain
			now = 100_000
			yield* platform.control.drain
			expect(calls).toEqual(["lease:1", "lease:2", "remove:remote"])
			expect(yield* subscriptions.get(subscription_id)).toMatchObject({
				status: "revoked",
				cleanup: "removed",
			})
			expect(platform.control.failures).toEqual([])
		}).pipe(
			Effect.scoped,
			Effect.provide(McpEventLifecycle.layer(handlers).pipe(Layer.provide(platform.layer))),
		)
	},
)

it.effect(
	"recovers a lost lease receipt by its durable deadline and fences an ambiguous cleanup",
	() => {
		let now = 1
		const platform = InMemory.make({ manual: true, now: () => now })
		const calls: Array<string> = []
		const remoteState = new Map<string, string>()
		const remote = McpEventRegistration.toLayer(
			Effect.succeed(
				McpEventRegistration.of({
					lease: ({ attempt, configuration: target }) =>
						Effect.gen(function* () {
							const tuple = target.event + target.arguments_json + target.callback_url
							calls.push(`lease:${attempt}`)
							remoteState.set(tuple, "remote")
							if (attempt === 1) {
								return yield* Effect.die(new Error("Subscription receipt was interrupted."))
							}
							return { lease: { remote_id: "remote", refresh_before: now + 120_000 } }
						}),
					remove: ({ configuration: target, remote_id }) =>
						Effect.gen(function* () {
							remoteState.delete(target.event + target.arguments_json + target.callback_url)
							calls.push(`remove:${remote_id}`)
							return yield* Effect.die(new Error("Cleanup receipt was interrupted."))
						}),
				}),
			),
		)
		const handlers = Layer.mergeAll(ArmMcpEventSubscriptionLive, RunMcpEventSubscriptionLive).pipe(
			Layer.provide(remote),
		)
		return Effect.gen(function* () {
			const subscriptions = yield* McpEventSubscription
			const subscription_id = "recovering-mcp-lease"
			yield* subscriptions.send(
				new ConfigureMcpEventSubscription({ subscription_id, configuration }),
			)
			yield* platform.control.drain
			expect(calls).toEqual(["lease:1"])
			expect(yield* subscriptions.get(subscription_id)).toMatchObject({
				status: "requesting",
				attempt: 1,
				settle_by: 30_001,
			})

			now = 30_001
			yield* platform.control.drain
			expect(yield* subscriptions.get(subscription_id)).toMatchObject({ status: "uncertain" })
			expect(calls).toEqual(["lease:1"])
			now = 60_001
			yield* platform.control.drain
			expect(calls).toEqual(["lease:1", "lease:2"])
			expect([...remoteState.values()]).toEqual(["remote"])
			expect(yield* subscriptions.get(subscription_id)).toMatchObject({
				status: "active",
				attempt: 2,
			})

			yield* subscriptions.send(new RevokeMcpEventSubscription({ subscription_id }))
			yield* platform.control.drain
			expect(yield* subscriptions.get(subscription_id)).toMatchObject({
				status: "revoked",
				cleanup: "claimed",
			})
			now = 90_001
			yield* platform.control.drain
			expect(yield* subscriptions.get(subscription_id)).toMatchObject({
				status: "revoked",
				cleanup: "uncertain",
			})
			expect(calls).toEqual(["lease:1", "lease:2", "remove:remote"])
			expect(remoteState.size).toBe(0)
			expect(platform.control.failures).toHaveLength(2)
		}).pipe(
			Effect.scoped,
			Effect.provide(McpEventLifecycle.layer(handlers).pipe(Layer.provide(platform.layer))),
		)
	},
)
