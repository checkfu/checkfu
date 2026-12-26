import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { TenantAuditStore } from "../src/Tenant/TenantDataStores.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const MEMBERS = "/v1/workspaces/ws_default/members"
const INVITES = "/v1/workspaces/ws_default/invites"

const Id = Schema.Struct({ id: Schema.String })
const Key = Schema.Struct({ id: Schema.String, secret: Schema.String })
const Invite = Schema.Struct({ id: Schema.String, token: Schema.String })
const Accepted = Schema.Struct({ api_key: Key })
const Log = Schema.Struct({
	data: Schema.Array(Schema.Struct({ action: Schema.String, resource_id: Schema.String })),
})

const DetailedLog = Schema.Struct({
	data: Schema.Array(
		Schema.Struct({
			action: Schema.String,
			resource_id: Schema.String,
			detail: Schema.Unknown,
		}),
	),
})

type Append = "write" | "write, lose the answer" | "fail" | "head moved"

/** Runs the API with an audit log that answers its next appends as told, then writes. */
const withAudit = async <A, E>(
	body: (world: {
		readonly call: (
			method: string,
			path: string,
			payload?: unknown,
			headers?: Record<string, string>,
		) => Effect.Effect<{ readonly status: number; readonly body: unknown }>
		readonly next: (answers: ReadonlyArray<Append>) => void
		readonly logs: ReadonlyArray<string>
		readonly idleSession: ReturnType<typeof createIdleSession>
	}) => Effect.Effect<A, E>,
) => {
	const base = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "unused", 1, 1),
	)
	const logs: Array<string> = []
	const layer = TenantAuditStore.pipe(
		Layer.provideMerge(base.layer),
		Layer.provideMerge(
			Logger.layer([
				Logger.make(({ message }) => {
					logs.push(JSON.stringify(message))
				}),
			]),
		),
	)
	let answers: Array<Append> = []
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.updateService(TenantClient, (tenants) => ({
						...tenants,
						forTenant: (id) => {
							const tenant = tenants.forTenant(id)
							return {
								...tenant,
								appendAuditChainRecord: (record) =>
									Effect.suspend(() => {
										const answer = answers.shift() ?? "write"
										const failed = Effect.die(new Error("The audit log is down."))
										switch (answer) {
											case "write":
												return tenant.appendAuditChainRecord(record)
											case "write, lose the answer":
												return Effect.andThen(tenant.appendAuditChainRecord(record), failed)
											case "fail":
												return failed
											case "head moved":
												return Effect.succeed({
													ok: false as const,
													actual_sequence: record.expected_sequence + 1,
												})
										}
									}),
							}
						},
					})),
				)
				return yield* body({
					next: (told) => {
						answers = [...told]
					},
					logs,
					idleSession: createIdleSession(fetch),
					call: (method, path, payload, headers = AUTH_HEADERS) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(fetch, {
								method,
								path,
								headers,
								...(payload === undefined ? {} : { body: payload }),
							})
							return { status: res.status, body: yield* Effect.promise(() => res.json()) }
						}),
				})
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await base.closeAll()
	}
}

const always = (answer: Append) => Array.from({ length: 100 }, () => answer)

/** Every change of who may use a workspace, each made while the audit log answers as told. */
const changeAccess = (
	{ call, next }: Parameters<Parameters<typeof withAudit>[0]>[0],
	told: ReadonlyArray<Append>,
) => {
	const change: typeof call = (...input) => {
		next(told)
		return Effect.tap(call(...input), () => Effect.sync(() => next([])))
	}
	return Effect.gen(function* () {
		const key = yield* change("POST", "/v1/api_keys", { name: "CI" })
		const { id: keyId, secret } = yield* Schema.decodeUnknownEffect(Key)(key.body)
		const keyWorks = yield* call("GET", "/v1/agents", undefined, {
			authorization: `Bearer ${secret}`,
		})
		const archived = yield* change("POST", `/v1/api_keys/${keyId}/archive`)
		const member = yield* change("POST", MEMBERS, {
			identifier: "ada@example.com",
			display_name: "Ada",
			role: "viewer",
		})
		const { id: memberId } = yield* Schema.decodeUnknownEffect(Id)(member.body)
		const updated = yield* change("PATCH", `${MEMBERS}/${memberId}`, { role: "admin" })
		const removed = yield* change("DELETE", `${MEMBERS}/${memberId}`)
		const invited = yield* change("POST", INVITES, {
			identifier: "bo@example.com",
			role: "viewer",
		})
		const invite = yield* Schema.decodeUnknownEffect(Invite)(invited.body)
		const accepted = yield* change("POST", "/v1/invites/accept", { token: invite.token }, {})
		const { api_key } = yield* Schema.decodeUnknownEffect(Accepted)(accepted.body)
		const second = yield* change("POST", INVITES, { identifier: "cy@example.com", role: "viewer" })
		const { id: revokedId } = yield* Schema.decodeUnknownEffect(Id)(second.body)
		const revoked = yield* change("DELETE", `${INVITES}/${revokedId}`)
		return {
			statuses: [
				key,
				keyWorks,
				archived,
				member,
				updated,
				removed,
				invited,
				accepted,
				second,
				revoked,
			].map(({ status }) => Math.floor(status / 100)),
			memberKeyWorks: yield* call("GET", "/v1/agents", undefined, {
				authorization: `Bearer ${api_key.secret}`,
			}),
			expected: [
				`api_key.created ${keyId}`,
				`api_key.archived ${keyId}`,
				`membership.create ${memberId}`,
				`membership.update ${memberId}`,
				`membership.delete ${memberId}`,
				`invite.created ${invite.id}`,
				`invite.accepted ${invite.id}`,
				`invite.created ${revokedId}`,
				`invite.revoked ${revokedId}`,
			],
		}
	})
}

const recorded = (call: Parameters<Parameters<typeof withAudit>[0]>[0]["call"]) =>
	Effect.map(call("GET", "/v1/audit?limit=100"), ({ body }) =>
		Schema.decodeUnknownSync(Log)(body)
			.data.map(({ action, resource_id }) => `${action} ${resource_id}`)
			.toReversed(),
	)

const ALL_SAVED = Array.from({ length: 10 }, () => 2)

describe("The audit log and access changes", () => {
	it.each([
		["fails once", ["fail"]],
		["writes but loses its answer", ["write, lose the answer"]],
		["is written to by others five times in a row", Array.from({ length: 5 }, () => "head moved")],
	] satisfies ReadonlyArray<[string, ReadonlyArray<Append>]>)(
		"records each change once when the log %s",
		(_, told) =>
			withAudit((world) =>
				Effect.gen(function* () {
					const { statuses, expected, memberKeyWorks } = yield* changeAccess(world, told)
					expect(statuses).toEqual(ALL_SAVED)
					expect(memberKeyWorks.status).toBe(200)
					expect(yield* recorded(world.call)).toEqual(expected)
					expect((yield* world.call("GET", "/v1/audit/verify")).body).toMatchObject({ valid: true })
				}),
			),
	)

	it("saves each change while the log is down, and tells the operator which entry is missing", () =>
		withAudit((world) =>
			Effect.gen(function* () {
				const { statuses, expected, memberKeyWorks } = yield* changeAccess(world, always("fail"))
				expect(statuses).toEqual(ALL_SAVED)
				expect(memberKeyWorks.status).toBe(200)
				expect(yield* recorded(world.call)).toEqual([])
				const lost = world.logs.filter((line) => line.includes("Audit entry not recorded"))
				expect(lost).toHaveLength(expected.length)
				for (const [index, entry] of expected.entries()) {
					for (const part of entry.split(" ")) {
						expect(lost[index]).toContain(part)
					}
				}
			}),
		))

	it("tells the operator when any other entry is given up", () =>
		withAudit(({ call, next, logs }) =>
			Effect.gen(function* () {
				next(always("head moved"))
				const created = yield* call("POST", "/v1/environments", { name: "Env" })
				expect(created.status).toBe(201)
				const { id } = yield* Schema.decodeUnknownEffect(Id)(created.body)
				const lost = logs.filter((line) => line.includes("Audit entry not recorded"))
				expect(lost).toHaveLength(1)
				expect(lost[0]).toContain("environment.created")
				expect(lost[0]).toContain(id)
			}),
		))

	it.each([
		["answers", []],
		["fails once", ["fail"]],
	] satisfies ReadonlyArray<[string, ReadonlyArray<Append>]>)(
		"records who receives traces and history, without the address or headers, when the log %s",
		(_, told) =>
			withAudit(({ call, next, idleSession }) =>
				Effect.gen(function* () {
					const change: typeof call = (...input) => {
						next(told)
						return call(...input)
					}
					const created = yield* change("POST", "/v1/otel_exporters", {
						name: "Collector",
						protocol: "otlp_http_json",
						endpoint: "https://collector.example.com/v1/traces?token=in-the-address",
						sample_rate: 1,
						enabled: true,
						headers: { authorization: "Bearer in-the-header" },
					})
					expect(created.status).toBe(201)
					const { id: exporter } = yield* Schema.decodeUnknownEffect(Id)(created.body)
					const { id: reader } = yield* idleSession
					const { id: source } = yield* idleSession
					const store = `/v1/history_stores/${reader}`
					const shared = { name: "Notes", actor: "ada", members: [{ type: "session", id: source }] }
					const changes = [
						["PUT", store, shared],
						["PUT", store, shared],
						["PUT", store, { ...shared, actor: "bo" }],
						["PUT", store, shared],
						["DELETE", store],
						["DELETE", store],
						["DELETE", `/v1/otel_exporters/${exporter}`],
						["DELETE", `/v1/otel_exporters/${exporter}`],
					] as const
					for (const [method, path, payload] of changes) {
						expect((yield* change(method, path, payload)).status).toBe(200)
					}
					const collector = { name: "Collector", host: "collector.example.com" }
					const { body } = yield* call("GET", "/v1/audit?limit=100")
					expect(
						(yield* Schema.decodeUnknownEffect(DetailedLog)(body)).data
							.filter(({ action }) => /^(?:otel_exporter|history_store)\./u.test(action))
							.map(({ action, resource_id, detail }) => [action, resource_id, detail])
							.toReversed(),
					).toEqual([
						["otel_exporter.created", exporter, collector],
						["history_store.set", reader, shared],
						["history_store.set", reader, { ...shared, actor: "bo" }],
						["history_store.set", reader, shared],
						["history_store.deleted", reader, shared],
						["otel_exporter.deleted", exporter, collector],
					])
					expect(JSON.stringify(body)).not.toContain("in-the-")
				}),
			),
	)
})
