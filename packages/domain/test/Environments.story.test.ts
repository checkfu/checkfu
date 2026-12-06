import * as Domain from "@alchemy.run/domain"
import { Story } from "@alchemy.run/domain/Story"
import { describe, expect, it } from "@effect/vitest"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import {
	ArchiveEnvironment,
	EnvironmentArchived,
} from "../src/Environment/ArchiveEnvironment.command.ts"
import {
	CreateEnvironment,
	EnvironmentAlreadyExists,
	EnvironmentCreated,
} from "../src/Environment/CreateEnvironment.command.ts"
import {
	DeleteEnvironment,
	EnvironmentDeleted,
} from "../src/Environment/DeleteEnvironment.command.ts"
import { Environment, EnvironmentStateSnapshot } from "../src/Environment/Environment.aggregate.ts"
import { EnvironmentArchivedError } from "../src/Environment/EnvironmentArchived.rejection.ts"
import { EnvironmentNotFound } from "../src/Environment/EnvironmentNotFound.rejection.ts"
import { EnvironmentView } from "../src/Environment/EnvironmentView.view.ts"
import {
	EnvironmentTypeChange,
	EnvironmentUpdated,
	EnvironmentVersionConflict,
	UpdateEnvironment,
} from "../src/Environment/UpdateEnvironment.command.ts"
import { RunnerKeyNeedsSelfHosted } from "../src/Environment/RunnerKeyNeedsSelfHosted.rejection.ts"
import { EnvironmentRunnerKeySet, SetRunnerKey } from "../src/Environment/SetRunnerKey.command.ts"
import { Environments } from "../src/Environments.model.ts"
import { EMPTY_RESOURCE_METADATA } from "../src/ResourceMetadata.ts"
import { EMPTY_RESOURCE_TIMESTAMPS } from "../src/ResourceTimestamps.ts"

const story = Story.make(Environments)

const t0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z")
const t1 = DateTime.makeUnsafe("2026-01-01T00:05:00.000Z")
const t2 = DateTime.makeUnsafe("2026-01-01T00:10:00.000Z")

const unrestrictedConfig = {
	type: "cloud" as const,
	networking: { type: "unrestricted" as const },
}

const limitedConfig = {
	type: "cloud" as const,
	networking: {
		type: "limited" as const,
		allow_mcp_servers: false,
		allow_package_managers: true,
		allowed_hosts: ["api.openai.com"],
	},
}

describe("Environments", () => {
	it("reads a retained Environment snapshot and facts without metadata", () => {
		const snapshot = Schema.toCodecJson(EnvironmentStateSnapshot)
		const lifecycle = Schema.toCodecJson(Schema.Union([EnvironmentCreated, EnvironmentUpdated]))
		const retained = {
			version: 1,
			name: "Original environment",
			description: null,
			config: unrestrictedConfig,
		}
		const oldState = { ...retained, status: "active" as const }
		const state = Schema.decodeSync(snapshot)({ schema_version: 1, state: oldState })
		expect(state).toEqual({
			...oldState,
			metadata: EMPTY_RESOURCE_METADATA,
			runner_key_digest: "",
			runner_key_created_at: null,
			...EMPTY_RESOURCE_TIMESTAMPS,
		})
		expect(Schema.encodeSync(snapshot)(state)).toEqual({ schema_version: 1, state })
		for (const [_tag, version] of [
			["environment.created", 1],
			["environment.updated", 2],
		] as const) {
			const saved = { ...retained, _tag, version }
			const decoded = Schema.decodeSync(lifecycle)(saved)
			expect(Schema.encodeSync(lifecycle)(decoded)).toEqual({
				...saved,
				metadata: EMPTY_RESOURCE_METADATA,
			})
		}
	})

	it.effect("records when the environment was created, updated and archived", () => {
		const env = Environment.ref("env_timestamps")
		return story(
			Story.clock(t0),
			Story.when(
				new CreateEnvironment({
					environment_id: env.id,
					name: "Timed",
					description: null,
					config: unrestrictedConfig,
				}),
			),
			Story.then(
				env,
				new EnvironmentCreated({
					version: 1,
					name: "Timed",
					description: null,
					config: unrestrictedConfig,
				}),
			),
			Story.state(env, {
				created_at: DateTime.toEpochMillis(t0),
				updated_at: DateTime.toEpochMillis(t0),
				archived_at: null,
			}),
			Story.clock(t1),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 1,
					changes: { name: "Retimed" },
				}),
			),
			Story.then(
				env,
				new EnvironmentUpdated({
					version: 2,
					name: "Retimed",
					description: null,
					config: unrestrictedConfig,
				}),
			),
			Story.state(env, {
				created_at: DateTime.toEpochMillis(t0),
				updated_at: DateTime.toEpochMillis(t1),
				archived_at: null,
			}),
			Story.clock(t2),
			Story.when(new ArchiveEnvironment({ environment_id: env.id })),
			Story.then(env, new EnvironmentArchived()),
			Story.state(env, {
				status: "archived",
				created_at: DateTime.toEpochMillis(t0),
				updated_at: DateTime.toEpochMillis(t2),
				archived_at: DateTime.toEpochMillis(t2),
			}),
		)
	})

	it.effect("is well defined", () =>
		Effect.scoped(Layer.build(Environments.layer(Layer.empty))).pipe(
			Effect.provide(Domain.InMemory),
		),
	)

	it.effect("creates and updates an environment and projects EnvironmentView", () => {
		const env = Environment.ref("env_001")
		return story(
			Story.clock(t0),
			Story.when(
				new CreateEnvironment({
					environment_id: env.id,
					name: "Default Cloud",
					description: "Unrestricted sandbox",
					config: unrestrictedConfig,
				}),
			),
			Story.then(
				env,
				new EnvironmentCreated({
					version: 1,
					name: "Default Cloud",
					description: "Unrestricted sandbox",
					config: unrestrictedConfig,
				}),
			),
			Story.replied({ version: 1 }),
			Story.state(env, {
				status: "active",
				version: 1,
				name: "Default Cloud",
				description: "Unrestricted sandbox",
				config: unrestrictedConfig,
			}),
			Story.view(EnvironmentView, env, {
				id: env.id,
				type: "environment",
				version: 1,
				name: "Default Cloud",
				description: "Unrestricted sandbox",
				config: unrestrictedConfig,
				runner_key: null,
				created_at: t0,
				updated_at: t0,
				archived_at: null,
			}),
			Story.clock(t1),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 1,
					changes: {
						name: "Locked Down Cloud",
						description: "Limited egress",
						config: limitedConfig,
					},
				}),
			),
			Story.then(
				env,
				new EnvironmentUpdated({
					version: 2,
					name: "Locked Down Cloud",
					description: "Limited egress",
					config: limitedConfig,
				}),
			),
			Story.replied({ version: 2 }),
			Story.state(env, {
				status: "active",
				version: 2,
				name: "Locked Down Cloud",
				description: "Limited egress",
				config: limitedConfig,
			}),
			Story.view(EnvironmentView, env, {
				id: env.id,
				type: "environment",
				version: 2,
				name: "Locked Down Cloud",
				description: "Limited egress",
				config: limitedConfig,
				runner_key: null,
				created_at: t0,
				updated_at: t1,
				archived_at: null,
			}),
		)
	})

	it.effect("updates only the fields a command names and keeps the rest", () => {
		const env = Environment.ref("env_partial")
		return story(
			Story.clock(t0),
			Story.state(env, { status: "", version: 0, name: "", description: null, config: null }),
			Story.given(
				env,
				new EnvironmentCreated({
					version: 1,
					name: "Sandbox",
					description: "First draft",
					config: limitedConfig,
				}),
			),
			Story.clock(t1),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 1,
					changes: { name: "Renamed" },
				}),
			),
			Story.then(
				env,
				new EnvironmentUpdated({
					version: 2,
					name: "Renamed",
					description: "First draft",
					config: limitedConfig,
				}),
			),
			Story.replied({ version: 2 }),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 2,
					changes: { description: "Second draft" },
				}),
			),
			Story.then(
				env,
				new EnvironmentUpdated({
					version: 3,
					name: "Renamed",
					description: "Second draft",
					config: limitedConfig,
				}),
			),
			Story.replied({ version: 3 }),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 3,
					changes: { config: unrestrictedConfig },
				}),
			),
			Story.then(
				env,
				new EnvironmentUpdated({
					version: 4,
					name: "Renamed",
					description: "Second draft",
					config: unrestrictedConfig,
				}),
			),
			Story.replied({ version: 4 }),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 4,
					changes: { description: null },
				}),
			),
			Story.then(
				env,
				new EnvironmentUpdated({
					version: 5,
					name: "Renamed",
					description: null,
					config: unrestrictedConfig,
				}),
			),
			Story.replied({ version: 5 }),
			Story.state(env, {
				status: "active",
				version: 5,
				name: "Renamed",
				description: null,
				config: unrestrictedConfig,
			}),
			Story.clock(t2),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 5,
					changes: { name: "Locked Down", config: limitedConfig },
				}),
			),
			Story.then(
				env,
				new EnvironmentUpdated({
					version: 6,
					name: "Locked Down",
					description: null,
					config: limitedConfig,
				}),
			),
			Story.replied({ version: 6 }),
			Story.when(
				new UpdateEnvironment({ environment_id: env.id, expected_version: 6, changes: {} }),
			),
			Story.then(
				env,
				new EnvironmentUpdated({
					version: 7,
					name: "Locked Down",
					description: null,
					config: limitedConfig,
				}),
			),
			Story.replied({ version: 7 }),
			Story.when(
				new UpdateEnvironment({ environment_id: env.id, expected_version: null, changes: {} }),
			),
			Story.then(
				env,
				new EnvironmentUpdated({
					version: 8,
					name: "Locked Down",
					description: null,
					config: limitedConfig,
				}),
			),
			Story.replied({ version: 8 }),
			Story.state(env, {
				status: "active",
				version: 8,
				name: "Locked Down",
				description: null,
				config: limitedConfig,
			}),
			Story.view(EnvironmentView, env, {
				id: env.id,
				type: "environment",
				version: 8,
				name: "Locked Down",
				description: null,
				config: limitedConfig,
				runner_key: null,
				created_at: t0,
				updated_at: t2,
				archived_at: null,
			}),
		)
	})

	it.effect("replaces one limited networking config with another, hosts and flags included", () => {
		const env = Environment.ref("env_limited")
		const widened = {
			type: "cloud" as const,
			networking: {
				type: "limited" as const,
				allow_mcp_servers: true,
				allow_package_managers: false,
				allowed_hosts: ["api.anthropic.com", "registry.npmjs.org"],
			},
		}
		return story(
			Story.clock(t0),
			Story.when(
				new CreateEnvironment({
					environment_id: env.id,
					name: "Locked Down",
					description: null,
					config: limitedConfig,
				}),
			),
			Story.then(
				env,
				new EnvironmentCreated({
					version: 1,
					name: "Locked Down",
					description: null,
					config: limitedConfig,
				}),
			),
			Story.replied({ version: 1 }),
			Story.clock(t1),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 1,
					changes: { config: widened },
				}),
			),
			Story.then(
				env,
				new EnvironmentUpdated({
					version: 2,
					name: "Locked Down",
					description: null,
					config: widened,
				}),
			),
			Story.replied({ version: 2 }),
			Story.state(env, { status: "active", version: 2, config: widened }),
			Story.view(EnvironmentView, env, { version: 2, config: widened }),
			Story.clock(t2),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 2,
					changes: { name: "Renamed" },
				}),
			),
			Story.then(
				env,
				new EnvironmentUpdated({
					version: 3,
					name: "Renamed",
					description: null,
					config: widened,
				}),
			),
			Story.replied({ version: 3 }),
			Story.state(env, { status: "active", version: 3, name: "Renamed", config: widened }),
			Story.view(EnvironmentView, env, { version: 3, name: "Renamed", config: widened }),
		)
	})

	it.effect("refuses a partial update of a missing, stale, archived or deleted environment", () => {
		const missing = Environment.ref("env_partial_missing")
		const env = Environment.ref("env_partial_refused")
		return story(
			Story.clock(t0),
			Story.when(
				new UpdateEnvironment({
					environment_id: missing.id,
					expected_version: 1,
					changes: { name: "Missing" },
				}),
			),
			Story.rejected(new EnvironmentNotFound({ environment_id: missing.id })),
			Story.given(
				env,
				new EnvironmentCreated({
					version: 1,
					name: "Sandbox",
					description: "Kept",
					config: limitedConfig,
				}),
			),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 2,
					changes: { description: null },
				}),
			),
			Story.rejected(
				new EnvironmentVersionConflict({
					environment_id: env.id,
					expected_version: 2,
					current_version: 1,
				}),
			),
			Story.when(new ArchiveEnvironment({ environment_id: env.id })),
			Story.then(env, new EnvironmentArchived()),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 2,
					changes: { name: "Archived" },
				}),
			),
			Story.rejected(new EnvironmentArchivedError({ environment_id: env.id })),
			Story.state(env, {
				status: "archived",
				version: 1,
				name: "Sandbox",
				description: "Kept",
				config: limitedConfig,
			}),
			Story.when(new DeleteEnvironment({ environment_id: env.id })),
			Story.then(env, new EnvironmentDeleted()),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 1,
					changes: { name: "Deleted" },
				}),
			),
			Story.rejected(new EnvironmentNotFound({ environment_id: env.id })),
		)
	})

	it.effect("keeps the type an environment was created with", () => {
		const env = Environment.ref("env_self_hosted")
		const selfHosted = { ...unrestrictedConfig, type: "self_hosted" as const }
		return story(
			Story.clock(t0),
			Story.given(
				env,
				new EnvironmentCreated({
					version: 1,
					name: "Runner",
					description: null,
					config: selfHosted,
				}),
			),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 1,
					changes: { config: unrestrictedConfig },
				}),
			),
			Story.rejected(new EnvironmentTypeChange({ environment_id: env.id })),
			Story.state(env, { status: "active", version: 1, config: selfHosted }),
		)
	})

	it.effect("sets, rotates and revokes a runner key only on a self_hosted environment", () => {
		const env = Environment.ref("env_runner")
		const cloud = Environment.ref("env_cloud")
		const selfHosted = { ...unrestrictedConfig, type: "self_hosted" as const }
		return story(
			Story.clock(t0),
			Story.given(
				env,
				new EnvironmentCreated({
					version: 1,
					name: "Runner",
					description: null,
					config: selfHosted,
				}),
			),
			Story.given(
				cloud,
				new EnvironmentCreated({
					version: 1,
					name: "Cloud",
					description: null,
					config: unrestrictedConfig,
				}),
			),
			Story.when(new SetRunnerKey({ environment_id: cloud.id, digest: "a".repeat(64) })),
			Story.rejected(new RunnerKeyNeedsSelfHosted({ environment_id: cloud.id })),
			Story.clock(t1),
			Story.when(new SetRunnerKey({ environment_id: env.id, digest: "a".repeat(64) })),
			Story.then(env, new EnvironmentRunnerKeySet({ digest: "a".repeat(64) })),
			Story.replied({ created_at: DateTime.toEpochMillis(t1) }),
			Story.view(EnvironmentView, env, { version: 1, runner_key: { created_at: t1 } }),
			Story.clock(t2),
			Story.when(new SetRunnerKey({ environment_id: env.id, digest: "b".repeat(64) })),
			Story.then(env, new EnvironmentRunnerKeySet({ digest: "b".repeat(64) })),
			Story.state(env, {
				version: 1,
				runner_key_digest: "b".repeat(64),
				runner_key_created_at: DateTime.toEpochMillis(t2),
			}),
			Story.when(new ArchiveEnvironment({ environment_id: env.id })),
			Story.then(env, new EnvironmentArchived()),
			Story.when(new SetRunnerKey({ environment_id: env.id, digest: "" })),
			Story.then(env, new EnvironmentRunnerKeySet({ digest: "" })),
			Story.replied({ created_at: null }),
			Story.state(env, { runner_key_digest: "", runner_key_created_at: null }),
			Story.view(EnvironmentView, env, { runner_key: null }),
			Story.when(new SetRunnerKey({ environment_id: env.id, digest: "" })),
			Story.then(env),
		)
	})

	it.effect("refuses a new runner key on an archived environment", () => {
		const env = Environment.ref("env_runner_archived")
		return story(
			Story.clock(t0),
			Story.given(
				env,
				new EnvironmentCreated({
					version: 1,
					name: "Runner",
					description: null,
					config: { ...unrestrictedConfig, type: "self_hosted" as const },
				}),
				new EnvironmentArchived(),
			),
			Story.when(new SetRunnerKey({ environment_id: env.id, digest: "c".repeat(64) })),
			Story.rejected(new EnvironmentArchivedError({ environment_id: env.id })),
		)
	})

	it.effect("enforces optimistic concurrency, idempotent archive, and permanent deletion", () => {
		const missing = Environment.ref("env_missing")
		const env = Environment.ref("env_002")
		return story(
			Story.clock(t0),
			Story.when(
				new UpdateEnvironment({
					environment_id: missing.id,
					expected_version: 1,
					changes: { name: "Missing", description: null, config: unrestrictedConfig },
				}),
			),
			Story.rejected(new EnvironmentNotFound({ environment_id: missing.id })),
			Story.when(new ArchiveEnvironment({ environment_id: missing.id })),
			Story.rejected(new EnvironmentNotFound({ environment_id: missing.id })),
			Story.when(new DeleteEnvironment({ environment_id: missing.id })),
			Story.rejected(new EnvironmentNotFound({ environment_id: missing.id })),
			Story.when(
				new CreateEnvironment({
					environment_id: env.id,
					name: "Sandbox",
					description: null,
					config: unrestrictedConfig,
				}),
			),
			Story.then(
				env,
				new EnvironmentCreated({
					version: 1,
					name: "Sandbox",
					description: null,
					config: unrestrictedConfig,
				}),
			),
			Story.replied({ version: 1 }),
			Story.when(
				new CreateEnvironment({
					environment_id: env.id,
					name: "Duplicate",
					description: null,
					config: unrestrictedConfig,
				}),
			),
			Story.rejected(new EnvironmentAlreadyExists({ environment_id: env.id })),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 2,
					changes: { name: "Stale", description: null, config: limitedConfig },
				}),
			),
			Story.rejected(
				new EnvironmentVersionConflict({
					environment_id: env.id,
					expected_version: 2,
					current_version: 1,
				}),
			),
			Story.clock(t1),
			Story.when(new ArchiveEnvironment({ environment_id: env.id })),
			Story.then(env, new EnvironmentArchived()),
			Story.state(env, { status: "archived", version: 1, name: "Sandbox" }),
			Story.when(new ArchiveEnvironment({ environment_id: env.id })),
			Story.then(env),
			Story.when(
				new UpdateEnvironment({
					environment_id: env.id,
					expected_version: 1,
					changes: { name: "After Archive", description: null, config: limitedConfig },
				}),
			),
			Story.rejected(new EnvironmentArchivedError({ environment_id: env.id })),
			Story.view(EnvironmentView, env, {
				id: env.id,
				type: "environment",
				version: 1,
				name: "Sandbox",
				description: null,
				config: unrestrictedConfig,
				runner_key: null,
				created_at: t0,
				updated_at: t1,
				archived_at: t1,
			}),
			Story.clock(t2),
			Story.when(new DeleteEnvironment({ environment_id: env.id })),
			Story.then(env, new EnvironmentDeleted()),
			Story.state(env, { status: "deleted", version: 1, name: "Sandbox" }),
			Story.view(EnvironmentView, env, Story.none),
			Story.when(new DeleteEnvironment({ environment_id: env.id })),
			Story.rejected(new EnvironmentNotFound({ environment_id: env.id })),
			Story.when(new ArchiveEnvironment({ environment_id: env.id })),
			Story.rejected(new EnvironmentNotFound({ environment_id: env.id })),
			Story.when(
				new CreateEnvironment({
					environment_id: env.id,
					name: "Resurrected",
					description: null,
					config: unrestrictedConfig,
				}),
			),
			Story.rejected(new EnvironmentAlreadyExists({ environment_id: env.id })),
		)
	})
})
