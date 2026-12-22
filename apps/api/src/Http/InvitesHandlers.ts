import { DEFAULT_WORKSPACE_ID, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Digest from "effect/crypto/Digest"
import * as Base64Url from "effect/encoding/Base64Url"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantStore } from "../Tenant/TenantStore.ts"
import { AuditActor, appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { CheckfuApi } from "./Api.ts"
import { apiKeyResource } from "./ApiKeysHandlers.ts"
import { hashApiKey, apiKeyIdOf, NAMED_KEY_PREFIX } from "./ApiKeyAuth.ts"
import { handled, randomId, reject } from "./HttpHelpers.ts"

const resource = (row: NonNullable<ReturnType<TenantStore["listInvites"]>>[number]) => ({
	...row,
	workspace_id: WorkspaceId.make(row.workspace_id),
	created_at: DateTime.makeUnsafe(row.created_at),
	expires_at: DateTime.makeUnsafe(row.expires_at),
})
export const InvitesLive = HttpApiBuilder.group(CheckfuApi, "workspace_invites", (handlers) =>
	Effect.gen(function* () {
		const { directory } = yield* TenantClient
		const random = yield* SecureRandom.SecureRandom
		const digest = yield* Digest.Digest
		return handlers
			.handle("create", ({ params, payload, request }) =>
				Effect.gen(function* () {
					const workspace = params.workspace_id
					const url =
						URL.parse(request.originalUrl) ?? Option.getOrNull(HttpServerRequest.toURL(request))
					if (!url) {
						return yield* reject(400, "Missing invitation origin.")
					}
					if (workspace === DEFAULT_WORKSPACE_ID) {
						yield* directory.ensureDefaultWorkspace()
					}
					const token = "invite_" + Base64Url.encode(yield* random.randomBytes(32))
					const id = yield* randomId(random, "inv")
					const row = yield* directory.createInvite(
						workspace,
						{
							id,
							identifier: payload.identifier.toLowerCase(),
							display_name: payload.display_name ?? payload.identifier.slice(0, 120),
							role: payload.role,
						},
						yield* hashApiKey(digest, token),
						yield* AuditActor,
					)
					if (row === "missing") {
						return yield* reject(404, "Active workspace not found.")
					}
					if (row === "conflict") {
						return yield* reject(
							409,
							"Use a distinct identifier and up to 100 members and pending invitations.",
						)
					}
					yield* appendWorkspaceAudit({
						workspace_id: workspace,
						action: "invite.created",
						resource_id: id,
						detail: { role: row.role },
					})
					return { ...resource(row), token, accept_url: url.origin + "/v1/invites/accept#" + token }
				}).pipe(handled),
			)
			.handle("list", ({ params }) =>
				Effect.gen(function* () {
					if (params.workspace_id === DEFAULT_WORKSPACE_ID) {
						yield* directory.ensureDefaultWorkspace()
					}
					const rows = yield* directory.listInvites(params.workspace_id)
					if (rows === null) {
						return yield* reject(404, "Active workspace not found.")
					}
					return { data: rows.map(resource) }
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const { workspace_id, invite_id } = params
					if (!(yield* directory.revokeInvite(workspace_id, invite_id))) {
						return yield* reject(404, "Pending invitation not found.")
					}
					yield* appendWorkspaceAudit({
						workspace_id,
						action: "invite.revoked",
						resource_id: invite_id,
					})
					return { id: invite_id, deleted: true }
				}).pipe(handled),
			)
	}),
)

export const InvitationLive = HttpApiBuilder.group(CheckfuApi, "invitation", (handlers) =>
	Effect.gen(function* () {
		const { directory } = yield* TenantClient
		const random = yield* SecureRandom.SecureRandom
		const digest = yield* Digest.Digest
		return handlers.handle("accept", ({ payload }) =>
			Effect.gen(function* () {
				const secret = NAMED_KEY_PREFIX + Base64Url.encode(yield* random.randomBytes(32))
				const hash = yield* hashApiKey(digest, secret)
				const result = yield* directory.acceptInvite(
					yield* hashApiKey(digest, payload.token),
					yield* randomId(random, "mem"),
					{
						id: apiKeyIdOf(hash),
						hint: secret.slice(0, NAMED_KEY_PREFIX.length + 4),
						secret_hash: hash,
					},
				)
				if (!result) {
					return yield* reject(404, "This invitation is unavailable. Request a new link.")
				}
				yield* appendWorkspaceAudit({
					workspace_id: WorkspaceId.make(result.key.workspace_id),
					actor_id: result.member.id,
					action: "invite.accepted",
					resource_id: result.id,
					detail: { key_id: result.key.id },
				})
				return {
					member: { ...result.member, created_at: DateTime.makeUnsafe(result.member.created_at) },
					api_key: { ...apiKeyResource(result.key), secret },
				}
			}).pipe(handled),
		)
	}),
)

const script = `
const token=location.hash.slice(1)
history.replaceState(null,"",location.pathname)
const button=document.querySelector("button")
const status=document.querySelector("p")
if(!token){button.disabled=true;status.textContent="Open the complete invitation link."}
button.onclick=async()=>{
 button.disabled=true
 status.textContent="Accepting…"
 try{
 const reply=await fetch(location.pathname,{method:"POST",headers:{"content-type":"application/json"},credentials:"omit",redirect:"error",body:JSON.stringify({token})})
 if(!reply.ok) throw new Error()
 const result=await reply.json()
 status.textContent="You joined "+result.api_key.workspace_id+" as "+result.member.role+". Copy your API key now. It won’t appear again."
 const key=document.querySelector("textarea")
 key.hidden=false
 key.value=result.api_key.secret
 key.select()
 button.hidden=true
 }catch{status.textContent="Could not accept this invitation. Ask the workspace owner for a new link."}
}`
export const InvitePageLive = HttpApiBuilder.group(CheckfuApi, "invite_page", (handlers) =>
	Effect.gen(function* () {
		const random = yield* SecureRandom.SecureRandom
		return handlers.handleRaw("show", () =>
			Effect.gen(function* () {
				const nonce = Base64Url.encode(yield* random.randomBytes(24))
				return HttpServerResponse.text(
					`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Workspace invitation · Checkfu</title><style nonce="${nonce}">html{color-scheme:light dark;font:17px/1.55 system-ui}main{max-width:32rem;margin:12vh auto;padding:1.5rem}button,textarea{font:inherit;padding:.7rem;border-radius:.4rem}button{cursor:pointer}textarea{width:95%;font-family:monospace}</style><main><strong>Checkfu</strong><h1>Workspace invitation</h1><p>Accept to join the workspace and receive a personal API key. Keep the key private.</p><button>Accept invitation</button><textarea hidden readonly aria-label="API key" rows="3"></textarea></main><script nonce="${nonce}">${script}</script></html>`,
					{
						contentType: "text/html; charset=utf-8",
						headers: {
							"content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
							"referrer-policy": "no-referrer",
							"x-content-type-options": "nosniff",
						},
					},
				)
			}),
		)
	}),
)
