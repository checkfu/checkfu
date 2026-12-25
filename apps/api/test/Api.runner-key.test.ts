import { EnvironmentId } from "@checkfu/domain/Environment"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import { makeApiHandler } from "../src/Http/Router.ts"
import { RunnerKeyVerifier, takesRunner } from "../src/RunnerKey.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Reply {
	readonly status: number
	readonly body: {
		readonly id: string
		readonly key: string
		readonly created_at: string
		readonly environment_id: string
		readonly runner_key: { readonly created_at: string } | null
		readonly error: { readonly message: string }
	}
	readonly text: string
}

describe("Runner keys", () => {
	it("shows a runner key once, keeps only its digest, and scopes it to one environment", async () => {
		const logs: Array<unknown> = []
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		const layer = base.layer.pipe(
			Layer.provideMerge(
				Logger.layer([
					Logger.make(({ message, cause }) => {
						logs.push(message, String(cause))
					}),
				]),
			),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const verify = yield* RunnerKeyVerifier
					const transcript: Array<string> = []
					const call = (method: string, path: string, body?: unknown) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							})
							const text = yield* Effect.promise(() => response.text())
							return {
								status: response.status,
								body: JSON.parse(text) as Reply["body"],
								text: `${text}\n${JSON.stringify([...response.headers])}`,
							} satisfies Reply
						})
					const seen = (reply: Reply) => {
						transcript.push(reply.text)
						return reply
					}

					const cloud = seen(
						yield* call("POST", "/v1/environments", { name: "Cloud", config: { type: "cloud" } }),
					)
					const refused = seen(yield* call("POST", `/v1/environments/${cloud.body.id}/runner_key`))
					expect(refused.status).toBe(400)
					expect(refused.body.error.message).toContain("self_hosted")

					const selfHosted = (name: string) =>
						call("POST", "/v1/environments", { name, config: { type: "self_hosted" } }).pipe(
							Effect.map(seen),
						)
					const runnerA = yield* selfHosted("Runner A")
					const runnerB = yield* selfHosted("Runner B")
					expect([runnerA.body.runner_key, runnerB.body.runner_key]).toEqual([null, null])
					const a = EnvironmentId.make(runnerA.body.id)
					const b = EnvironmentId.make(runnerB.body.id)

					const first = yield* call("POST", `/v1/environments/${a}/runner_key`)
					expect(first.status).toBe(201)
					expect(first.body.environment_id).toBe(a)
					expect(first.body.key).toMatch(/^ckr_[A-Za-z0-9_-]{43}$/)
					const keyed = seen(yield* call("GET", `/v1/environments/${a}`))
					expect(keyed.body.runner_key).toEqual({ created_at: first.body.created_at })
					expect(yield* verify(a, first.body.key)).toBe(true)
					expect(yield* verify(b, first.body.key)).toBe(false)
					expect(yield* verify(EnvironmentId.make(cloud.body.id), first.body.key)).toBe(false)
					expect(yield* verify(a, first.body.key.slice(0, -1))).toBe(false)
					expect(yield* verify(a, "")).toBe(false)

					const tenants = yield* TenantClient
					const firstStored = yield* tenants.getEnvironmentById(a)
					expect(firstStored?.runner_key_digest).toMatch(/^[0-9a-f]{64}$/)

					const second = yield* call("POST", `/v1/environments/${a}/runner_key`)
					expect(second.status).toBe(201)
					expect(second.body.key).not.toBe(first.body.key)
					expect(yield* verify(a, first.body.key)).toBe(false)
					expect(yield* verify(a, second.body.key)).toBe(true)
					const secondStored = yield* tenants.getEnvironmentById(a)
					expect(secondStored?.runner_key_digest).toMatch(/^[0-9a-f]{64}$/)
					expect(secondStored?.runner_key_digest).not.toBe(firstStored?.runner_key_digest)
					seen(yield* call("GET", "/v1/environments"))

					const revoked = seen(yield* call("DELETE", `/v1/environments/${a}/runner_key`))
					expect(revoked.status).toBe(200)
					expect(revoked.body.runner_key).toBeNull()
					expect(yield* verify(a, second.body.key)).toBe(false)
					const again = seen(yield* call("DELETE", `/v1/environments/${a}/runner_key`))
					expect(again.status).toBe(200)
					const revokedStored = yield* tenants.getEnvironmentById(a)
					expect(revokedStored?.runner_key_digest).toBe("")

					const audit = seen(yield* call("GET", "/v1/audit?limit=100"))
					const records = (
						JSON.parse(audit.text.split("\n")[0] ?? "") as {
							readonly data: ReadonlyArray<{
								readonly action: string
								readonly resource_id: string
								readonly detail: unknown
							}>
						}
					).data
						.filter((record) => record.resource_id === a)
						.map(({ action, detail }) => ({ action, detail }))
						.toReversed()
					expect(records).toEqual([
						{
							action: "environment.created",
							detail: {
								name: "Runner A",
								type: "self_hosted",
								networking: { type: "unrestricted" },
							},
						},
						{ action: "environment.runner_key_created", detail: { replaced: false } },
						{ action: "environment.runner_key_created", detail: { replaced: true } },
						{ action: "environment.runner_key_deleted", detail: {} },
					])

					const written = [
						transcript.join("\n"),
						JSON.stringify(logs),
						JSON.stringify([firstStored, secondStored, revokedStored]),
					].join("\n")
					for (const key of [first.body.key, second.body.key]) {
						expect(written).not.toContain(key)
						expect(written).not.toContain(key.slice("ckr_".length))
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await base.closeAll()
		}
	})

	it("revokes the runner key of an archived environment, and gives it no new one", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const verify = yield* RunnerKeyVerifier
					const tenants = yield* TenantClient
					const takes = (environment: EnvironmentId) =>
						Effect.map(tenants.getEnvironmentById(environment), takesRunner)
					const call = (method: string, path: string, body?: unknown) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							})
							return {
								status: response.status,
								body: (yield* Effect.promise(() => response.json())) as Reply["body"],
							}
						})
					const created = yield* call("POST", "/v1/environments", {
						name: "Retired",
						config: { type: "self_hosted" },
					})
					const id = EnvironmentId.make(created.body.id)
					const path = `/v1/environments/${id}`
					expect(yield* takes(id)).toBe(true)
					const { key } = (yield* call("POST", `${path}/runner_key`)).body
					expect((yield* call("POST", `${path}/archive`)).status).toBe(200)
					expect(yield* verify(id, key)).toBe(true)
					expect((yield* call("POST", `${path}/runner_key`)).status).toBe(409)
					expect(yield* verify(id, key)).toBe(true)
					expect(yield* takes(id)).toBe(true)

					const revoked = yield* call("DELETE", `${path}/runner_key`)
					expect(revoked).toMatchObject({
						status: 200,
						body: { archived_at: expect.any(String), runner_key: null },
					})
					expect(yield* verify(id, key)).toBe(false)
					expect(yield* takes(id)).toBe(false)
					expect((yield* call("DELETE", `${path}/runner_key`)).status).toBe(200)

					const deleted = EnvironmentId.make(
						(yield* call("POST", "/v1/environments", {
							name: "Deleted",
							config: { type: "self_hosted" },
						})).body.id,
					)
					yield* call("POST", `/v1/environments/${deleted}/runner_key`)
					expect((yield* call("DELETE", `/v1/environments/${deleted}`)).status).toBe(200)
					expect(yield* takes(deleted)).toBe(false)

					const audit = (yield* call("GET", "/v1/audit?limit=100")).body as unknown as {
						readonly data: ReadonlyArray<{ readonly action: string; readonly resource_id: string }>
					}
					expect(
						audit.data.filter(
							({ action, resource_id }) =>
								action === "environment.runner_key_deleted" && resource_id === id,
						),
					).toHaveLength(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})
