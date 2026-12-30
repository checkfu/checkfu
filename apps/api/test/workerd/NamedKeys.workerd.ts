import { afterAll, beforeAll, expect, it } from "vitest"
import { AUTH_HEADERS, startAlchemyDev } from "./WorkerdStack.ts"
import { bearer, decodeError, decodeKey, decodeList } from "../helpers/NamedKeys.ts"

let worker: Awaited<ReturnType<typeof startAlchemyDev>>
beforeAll(async () => {
	const unused = "http://127.0.0.1:1"
	worker = await startAlchemyDev(unused, unused, undefined, {
		waitForApply: true,
		fixture: {
			config: "apps/api/test/workerd/TurnBudgetFixture.stack.ts",
			stack: "TurnBudgetFixture",
			worker: "ApiWorker",
		},
	})
}, 420_000)
afterAll(async () => {
	await worker?.stop()
}, 60_000)

const call = async (
	method: string,
	path: string,
	payload?: unknown,
	headers: Readonly<Record<string, string>> = AUTH_HEADERS,
) => {
	const response = await fetch(worker.baseUrl + path, {
		method,
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(payload),
	})
	return { status: response.status, body: (await response.json()) as unknown }
}

it(
	"redeems a workspace invitation once and never returns its token on list",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const createdWorkspace = await call("POST", "/v1/workspaces", { name: "Invitations" })
		expect(createdWorkspace.status).toBe(201)
		const workspace = (createdWorkspace.body as { id: string }).id
		const path = `/v1/workspaces/${workspace}/invites`
		expect(await call("GET", path)).toMatchObject({ status: 200, body: { data: [] } })
		const accept = (token: string) => call("POST", "/v1/invites/accept", { token }, {})
		const invite = { identifier: "New@example.test", role: "viewer" }
		const created = await call("POST", path, invite)
		expect(created.status).toBe(201)
		const { token, accept_url } = created.body as { token: string; accept_url: string }
		const url = new URL(accept_url)
		expect(url.hash).toBe("#" + token)
		expect(url.pathname).toBe("/v1/invites/accept")
		const listed = await call("GET", path)
		expect(listed.body).toMatchObject({
			data: [{ identifier: "new@example.test", role: "viewer" }],
		})
		expect(JSON.stringify(listed.body)).not.toContain(token)
		expect((await call("POST", path, invite)).status).toBe(409)
		const answers = await Promise.all([accept(token), accept(token)])
		expect(answers.map((a) => a.status).sort((a, b) => a - b)).toEqual([201, 404])
		const result = answers.find((a) => a.status === 201)?.body as {
			member: { id: string }
			api_key: unknown
		}
		const key = decodeKey(result.api_key)
		expect(result.member).toMatchObject({ identifier: "new@example.test", role: "viewer" })
		expect(result.api_key).toMatchObject({
			workspace_id: workspace,
			member_id: result.member.id,
		})
		expect((await call("GET", `/v1/workspaces/${workspace}/members`)).body).toMatchObject({
			revision: 1,
			members: [result.member],
		})
		expect(await call("POST", path, invite)).toMatchObject({
			status: 409,
			body: {
				error: {
					message: `new@example.test is already a member. For another key, create one with member_id ${result.member.id}.`,
				},
			},
		})
		const headers = bearer(key.secret ?? "")
		expect((await call("GET", "/v1/agents", undefined, headers)).status).toBe(200)
		expect(
			(await call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" }, headers)).status,
		).toBe(403)
		expect((await call("GET", path, undefined, headers)).status).toBe(403)
		const another = (await call("POST", path, { ...invite, identifier: "other" })).body as {
			id: string
			token: string
		}
		expect((await call("DELETE", path + "/" + another.id)).status).toBe(200)
		expect((await accept(another.token)).status).toBe(404)
		expect((await call("GET", path)).body).toEqual({ data: [] })
	},
)

it(
	"enforces the current role of member keys and refuses stale membership snapshots",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const path = "/v1/workspaces/ws_default/members"
		const member = { identifier: "reader@example.test", display_name: "Reader", role: "viewer" }
		const added = await call("POST", path, member)
		expect(added.status).toBe(201)
		const id = (added.body as { id: string }).id
		expect(
			(await call("POST", path, { ...member, identifier: "Reader@example.test" })).status,
		).toBe(409)
		const key = await call("POST", "/v1/api_keys", {
			name: "Reader",
			workspace_id: "ws_default",
			member_id: id,
		})
		expect(key.body).toMatchObject({ member_id: id })
		const headers = bearer(decodeKey(key.body).secret ?? "")
		const verified = (as?: Record<string, string>) =>
			call("GET", "/v1/auth/verify", undefined, as).then(({ body }) => body)
		const verifiedKey = {
			type: "authentication_verified",
			workspace_id: "ws_default",
			permissions: { workspace_default_models_write: false },
		}
		expect(await verified(headers)).toEqual({ ...verifiedKey, role: "viewer" })
		expect(await verified()).toEqual({
			...verifiedKey,
			permissions: { workspace_default_models_write: true },
		})
		const service = decodeKey(
			(await call("POST", "/v1/api_keys", { name: "CI", scopes: ["auth:read"] })).body,
		)
		expect(await verified(bearer(service.secret ?? ""))).toEqual(verifiedKey)
		const agent = await call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" })
		const agentId = (agent.body as { id: string }).id
		expect((await call("GET", "/v1/agents", undefined, headers)).status).toBe(200)
		const refused = await call("POST", "/v1/agents/" + agentId, { name: "B" }, headers)
		expect(refused.status).toBe(403)
		expect(decodeError(refused.body).error.message).toBe(
			"This call needs the agents:write scope. Your role in this workspace is viewer, which does not allow it.",
		)
		expect((await call("PATCH", path + "/" + id, { role: "admin" }, headers)).status).toBe(403)
		expect((await call("PATCH", path + "/" + id, { role: "member" })).status).toBe(200)
		expect(await verified(headers)).toEqual({ ...verifiedKey, role: "member" })
		const limited = decodeKey(
			(
				await call("POST", "/v1/api_keys", {
					name: "Read agents",
					workspace_id: "ws_default",
					member_id: id,
					scopes: ["agents:read"],
				})
			).body,
		)
		expect(decodeError(await verified(bearer(limited.secret ?? ""))).error.message).toBe(
			"This call needs the auth:read scope. The API key was made without it.",
		)
		const narrow = await call(
			"POST",
			"/v1/sessions",
			{ agent: agentId },
			bearer(limited.secret ?? ""),
		)
		expect(narrow.status).toBe(403)
		expect(decodeError(narrow.body).error.message).toBe(
			"This call needs the sessions:write scope. The API key was made without it.",
		)
		expect(
			(await call("POST", "/v1/api_keys", { name: "Missing workspace", member_id: id })).status,
		).toBe(400)
		const other = (await call("POST", "/v1/workspaces", { name: "Other" })).body as {
			id: string
		}
		expect(
			(
				await call("POST", "/v1/api_keys", {
					name: "Other",
					member_id: id,
					workspace_id: other.id,
				})
			).status,
		).toBe(400)
		const opened = await call("POST", "/v1/sessions", { agent: agentId }, headers)
		expect(opened.status).toBe(201)
		expect(opened.body).toMatchObject({ created_by_member: id })
		const sync = { members: [member], revision: 1, watermark: 10 }
		expect((await call("POST", path + "/sync", sync)).status).toBe(409)
		expect((await call("POST", path + "/sync", { ...sync, revision: 2 })).body).toMatchObject({
			revision: 3,
			members: [{ ...member, id }],
		})
		expect((await call("POST", path + "/sync", { ...sync, revision: 3 })).status).toBe(409)
		expect((await call("POST", "/v1/sessions", { agent: agentId }, headers)).status).toBe(403)
		expect((await call("DELETE", path + "/" + id)).status).toBe(200)
		expect((await call("GET", "/v1/agents", undefined, headers)).status).toBe(401)
		expect((await call("POST", path, member)).status).toBe(201)
		expect((await call("GET", "/v1/agents", undefined, headers)).status).toBe(401)
	},
)

it(
	"keeps archiving, restoring and deleting a workspace to the root key, and archives the keys pinned to a deleted workspace",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const workspace = (
			(await call("POST", "/v1/workspaces", { name: "Pinned" })).body as { id: string }
		).id
		const pinned = decodeKey(
			(await call("POST", "/v1/api_keys", { name: "backend", workspace_id: workspace })).body,
		)
		const secret = pinned.secret ?? ""
		for (const [method, path, verb] of [
			["POST", `/v1/workspaces/${workspace}/archive`, "archive"],
			["POST", `/v1/workspaces/${workspace}/restore`, "restore"],
			["DELETE", `/v1/workspaces/${workspace}`, "delete"],
		] as const) {
			const refused = await call(method, path, undefined, bearer(secret))
			expect(refused.status, `${method} ${path}`).toBe(403)
			expect(decodeError(refused.body).error).toMatchObject({
				type: "permission_error",
				message: `Only the deployment's root API key can ${verb} a workspace.`,
			})
		}
		expect(
			(await call("GET", `/v1/workspaces/${workspace}`, undefined, bearer(secret))).status,
		).toBe(200)

		expect((await call("DELETE", `/v1/workspaces/${workspace}`)).status).toBe(200)
		const after = decodeKey((await call("GET", `/v1/api_keys/${pinned.id}`)).body)
		expect(after.status).toBe("archived")
		expect((await call("GET", "/v1/auth/verify", undefined, bearer(secret))).status).toBe(401)
	},
)

it(
	"limits a key to its scopes, keeps a key without scopes as it was, and refuses a scope nobody has (KIR-880)",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const reader = decodeKey(
			(await call("POST", "/v1/api_keys", { name: "dashboard", scopes: ["sessions:read"] })).body,
		)
		expect(reader.scopes).toEqual(["sessions:read"])
		const asReader = bearer(reader.secret ?? "")
		expect((await call("GET", "/v1/sessions", undefined, asReader)).status).toBe(200)
		const agent = await call("POST", "/v1/agents", { name: "A", model: "gpt-4o-mini" })
		expect(agent.status).toBe(201)
		const environment = await call("POST", "/v1/environments", { name: "E" })
		const session = (
			await call("POST", "/v1/sessions", {
				agent: (agent.body as { readonly id: string }).id,
				environment_id: (environment.body as { readonly id: string }).id,
			})
		).body as { readonly id: string }
		const sent = await call(
			"POST",
			`/v1/sessions/${session.id}/events`,
			{ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] },
			asReader,
		)
		expect(sent.status).toBe(403)
		expect(decodeError(sent.body).error).toMatchObject({
			type: "permission_error",
			message: "This call needs the sessions:write scope. The API key was made without it.",
		})
		expect((await call("GET", "/v1/agents", undefined, asReader)).status).toBe(403)

		const everything = decodeKey((await call("POST", "/v1/api_keys", { name: "ci" })).body)
		expect(everything.scopes).toBeNull()
		expect(
			(await call("GET", "/v1/agents", undefined, bearer(everything.secret ?? ""))).status,
		).toBe(200)

		const listed = decodeList((await call("GET", "/v1/api_keys")).body).data
		expect(listed.find(({ id }) => id === reader.id)?.scopes).toEqual(["sessions:read"])
		expect(decodeKey((await call("GET", `/v1/api_keys/${reader.id}`)).body).scopes).toEqual([
			"sessions:read",
		])

		const unknown = await call("POST", "/v1/api_keys", {
			name: "typo",
			scopes: ["session:read", "api_keys:write"],
		})
		expect(unknown.status).toBe(400)
		expect(decodeError(unknown.body).error.message).toContain(
			"session:read, api_keys:write are not scopes",
		)
	},
)

it(
	"refuses unknown keys, blank names and missing ids",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const forged = `cfk_${"A".repeat(43)}`
		expect((await call("GET", "/v1/auth/verify", undefined, bearer(forged))).status).toBe(401)
		expect((await call("POST", "/v1/api_keys", { name: "   " })).status).toBe(400)
		expect((await call("GET", "/v1/api_keys/key_missing")).status).toBe(404)
		expect((await call("POST", "/v1/api_keys/key_missing/archive")).status).toBe(404)

		const first = decodeKey((await call("POST", "/v1/api_keys", { name: "one" })).body)
		const second = decodeKey((await call("POST", "/v1/api_keys", { name: "two" })).body)
		expect(first.secret).not.toBe(second.secret)
		expect(first.id).not.toBe(second.id)
		await call("POST", `/v1/api_keys/${first.id}/archive`)
		expect(
			(await call("GET", "/v1/auth/verify", undefined, bearer(second.secret ?? ""))).status,
		).toBe(200)
	},
)

it(
	"tells a caller without a key how to send one, and gives every wrong key the same answer",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const refusal = (headers: Readonly<Record<string, string>>) =>
			call("GET", "/v1/auth/verify", undefined, headers).then((res) => {
				expect(res.status).toBe(401)
				return decodeError(res.body).error.message
			})
		const noKey =
			"No API key was sent. Send it as Authorization: Bearer <key> or in the x-api-key header."
		expect(await refusal({})).toBe(noKey)
		expect(await refusal({ "x-api-key": "" })).toBe(noKey)

		const archived = decodeKey((await call("POST", "/v1/api_keys", { name: "old" })).body)
		await call("POST", `/v1/api_keys/${archived.id}/archive`)
		for (const secret of [archived.secret ?? "", `cfk_${"A".repeat(43)}`, "not-a-key"]) {
			expect(await refusal(bearer(secret))).toBe("Invalid or missing API key.")
		}
		expect(await refusal(bearer("ses_tok_none"))).toBe(
			"Invalid or expired session token. Mint a new one.",
		)
	},
)
