import * as Base64Url from "effect/encoding/Base64Url"
import * as Result from "effect/Result"
import { expect, it } from "vitest"
import { runCall, startConnectSignIn } from "./ConnectSignInVendor.ts"

const GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer"
const text = (part: string) => Result.getOrThrow(Base64Url.decodeString(part))

it(
	"signs a run's token request with a service account key, refuses to attach the key to any other call, and sends a run's API calls with an access token the key earned",
	{ tags: ["acceptance"], timeout: 300_000 },
	async ({ signal }) => {
		const origin = "https://oauth2.googleapis.com"
		const tokenUrl = `${origin}/token`
		const apiUrl = `${origin}/tokeninfo`
		const clientEmail = "runner@fixture-project.iam.gserviceaccount.com"
		const scope = "https://www.googleapis.com/auth/cloud-platform"
		const minted = "minted-SECRET-workerd-run-bearer"
		const earned = "earned-SECRET-workerd-api-bearer"
		const itemsUrl = `${origin}/v1/items`
		const account = await crypto.subtle.generateKey(
			{
				name: "RSASSA-PKCS1-v1_5",
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: "SHA-256",
			},
			true,
			["sign", "verify"],
		)
		const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", account.privateKey))
		const pem = btoa(String.fromCharCode(...der)).match(/.{1,64}/gu) ?? []
		const keyFile = btoa(
			JSON.stringify({
				type: "service_account",
				private_key_id: "workerd-key-1",
				private_key: `-----BEGIN PRIVATE KEY-----\n${pem.join("\n")}\n-----END PRIVATE KEY-----\n`,
				client_email: clientEmail,
				token_uri: "https://elsewhere.example.com/token",
			}),
		)
		const seen: Array<{
			readonly url: string
			readonly method: string
			readonly authorization: string | null
		}> = []
		const assertions: Array<string> = []
		const stack = await startConnectSignIn(
			origin,
			async (request) => {
				seen.push({
					url: request.url,
					method: request.method,
					authorization: request.headers.get("authorization"),
				})
				if (request.url !== tokenUrl) {
					return Response.json({ ok: true, echoed: request.headers.get("authorization") })
				}
				const form = new URLSearchParams(await request.text())
				expect([...form.keys()]).toEqual(["grant_type", "assertion"])
				expect(form.get("grant_type")).toBe(GRANT)
				assertions.push(form.get("assertion") ?? "")
				return Response.json({
					token_type: "Bearer",
					expires_in: 3599,
					access_token: assertions.length === 1 ? minted : earned,
				})
			},
			signal,
		)
		let leaked: ((written: string) => void) | undefined
		try {
			const vault = await stack.apiJson<{ readonly id: string }>("/v1/vaults", {
				method: "POST",
				body: { display_name: "Workerd machine" },
			})
			const key = await stack.apiJson<{ readonly id: string }>(
				`/v1/vaults/${vault.body.id}/credentials`,
				{
					method: "POST",
					body: {
						auth: {
							type: "static_secret",
							token: keyFile,
							scope: { match: "prefix", targets: [`${origin}/`] },
							send: { type: "jwt_bearer" },
						},
					},
				},
			)
			expect(key.status, JSON.stringify(key.body)).toBe(201)
			stack.transcript.push(JSON.stringify(key.body))
			const credential = { vault_id: vault.body.id, credential_id: key.body.id }

			const token = await runCall(
				stack,
				signal,
				{
					method: "POST",
					url: tokenUrl,
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({ grant_type: GRANT, scope }).toString(),
				},
				credential,
			)
			expect(token.run, token.text).toMatchObject({
				status: "succeeded",
				steps: [
					{ node: "call", exit: "out", output: { status: 200, body: { access_token: minted } } },
					{ node: "done" },
				],
			})
			expect(seen).toEqual([{ url: tokenUrl, method: "POST", authorization: null }])
			const signedBy = async (assertion: string | undefined) => {
				const [header = "", claims = "", signature = ""] = (assertion ?? "").split(".")
				expect(
					await crypto.subtle.verify(
						"RSASSA-PKCS1-v1_5",
						account.publicKey,
						new Uint8Array(Result.getOrThrow(Base64Url.decode(signature))),
						new TextEncoder().encode(`${header}.${claims}`),
					),
				).toBe(true)
				expect(JSON.parse(text(header))).toEqual({
					alg: "RS256",
					typ: "JWT",
					kid: "workerd-key-1",
				})
				const { iat, exp, ...rest } = JSON.parse(text(claims)) as {
					readonly iat: number
					readonly exp: number
				}
				expect(rest).toEqual({ iss: clientEmail, scope, aud: tokenUrl })
				expect(exp - iat).toBe(3600)
				return signature
			}
			const signature = await signedBy(assertions[0])

			for (const request of [
				{ method: "GET", url: apiUrl },
				{
					method: "POST",
					url: tokenUrl,
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({ grant_type: GRANT, scope, assertion: "chosen" }).toString(),
				},
			]) {
				const refused = await runCall(stack, signal, request, credential)
				expect(refused.run, refused.text).toMatchObject({
					status: "failed",
					steps: [{ node: "call", exit: "error", error: { type: "http_failed" } }],
				})
			}
			expect(seen).toHaveLength(1)

			const earning = await stack.apiJson<{ readonly id: string }>(
				`/v1/vaults/${vault.body.id}/credentials`,
				{
					method: "POST",
					body: {
						auth: {
							type: "static_secret",
							token: keyFile,
							scope: { match: "prefix", targets: [`${origin}/v1`] },
							send: { type: "jwt_bearer", token_url: tokenUrl, scopes: [scope] },
						},
					},
				},
			)
			expect(earning.status, JSON.stringify(earning.body)).toBe(201)
			stack.transcript.push(JSON.stringify(earning.body))
			const api = { vault_id: vault.body.id, credential_id: earning.body.id }
			for (const request of [
				{ method: "GET", url: itemsUrl },
				{
					method: "POST",
					url: `${itemsUrl}/1`,
					headers: { "content-type": "application/json" },
					body: "{}",
				},
			]) {
				const called = await runCall(stack, signal, request, api)
				expect(called.run, called.text).toMatchObject({
					status: "succeeded",
					steps: [
						{ node: "call", exit: "out", output: { status: 200, body: { ok: true } } },
						{ node: "done" },
					],
				})
			}
			expect(seen.slice(1)).toEqual([
				{ url: tokenUrl, method: "POST", authorization: null },
				{ url: itemsUrl, method: "GET", authorization: `Bearer ${earned}` },
				{ url: `${itemsUrl}/1`, method: "POST", authorization: `Bearer ${earned}` },
			])
			expect(assertions).toHaveLength(2)
			const earnedSignature = await signedBy(assertions[1])
			const offScope = await runCall(stack, signal, { method: "GET", url: apiUrl }, api)
			expect(offScope.run, offScope.text).toMatchObject({
				status: "failed",
				steps: [{ node: "call", exit: "error", error: { type: "http_failed" } }],
			})
			expect(seen).toHaveLength(4)

			leaked = (written) => {
				const outside = written.replace(token.text, "")
				expect(outside).not.toContain(minted)
				expect(outside).not.toContain(keyFile)
				expect(outside).not.toContain(pem[0] ?? keyFile)
				expect(outside).not.toContain(signature)
				expect(written).not.toContain(earned)
				expect(written).not.toContain(earnedSignature)
			}
		} finally {
			const written = await stack.stop()
			leaked?.(written)
		}
	},
)

it(
	"sends a run's API calls with an access token a client ID and secret earned, holds it between calls, and earns another when it ends or the API refuses it",
	{ tags: ["acceptance"], timeout: 300_000 },
	async ({ signal }) => {
		const origin = "https://login.fixture-vendor.com"
		const tokenUrl = `${origin}/oauth/token`
		const itemsUrl = `${origin}/v1/items`
		const clientId = "workerd-client-1"
		const clientSecret = "workerd-client-SECRET/+1"
		const basic = btoa(`${clientId}:${encodeURIComponent(clientSecret)}`)
		const audience = "https://api.fixture-vendor.com/"
		const exchanges: Array<{
			readonly authorization: string | null
			readonly form: Readonly<Record<string, string>>
		}> = []
		const calls: Array<{ readonly method: string; readonly authorization: string | null }> = []
		const refusedTokens = new Set<string>()
		let lifetime = 3600
		const stack = await startConnectSignIn(
			origin,
			async (request) => {
				const authorization = request.headers.get("authorization")
				if (request.url === tokenUrl) {
					exchanges.push({
						authorization,
						form: Object.fromEntries(new URLSearchParams(await request.text())),
					})
					return Response.json({
						token_type: "Bearer",
						expires_in: lifetime,
						access_token: `earned-SECRET-workerd-${exchanges.length}`,
					})
				}
				calls.push({ method: request.method, authorization })
				return refusedTokens.has(authorization ?? "")
					? Response.json({ ok: false, echoed: authorization }, { status: 401 })
					: Response.json({ ok: true, echoed: authorization })
			},
			signal,
		)
		let leaked: ((written: string) => void) | undefined
		try {
			const vault = await stack.apiJson<{ readonly id: string }>("/v1/vaults", {
				method: "POST",
				body: { display_name: "Workerd client" },
			})
			const create = async (
				send: Readonly<Record<string, string | ReadonlyArray<string>>>,
				targets: string,
			) => {
				const created = await stack.apiJson<{ readonly id: string }>(
					`/v1/vaults/${vault.body.id}/credentials`,
					{
						method: "POST",
						body: {
							auth: {
								type: "static_secret",
								token: `${clientId}:${clientSecret}`,
								scope: { match: "prefix", targets: [targets] },
								send: { type: "client_credentials", token_url: tokenUrl, ...send },
							},
						},
					},
				)
				stack.transcript.push(JSON.stringify(created.body))
				return created
			}
			for (const refused of [
				{ token_url: "https://127.0.0.1/oauth/token" },
				{ token_url: "http://login.fixture-vendor.com/oauth/token" },
				{ client_auth: "none" },
			]) {
				expect((await create(refused, `${origin}/v1`)).status).toBe(400)
			}
			const withBasic = await create(
				{ scopes: ["items.read", "items.write"], audience },
				`${origin}/v1`,
			)
			expect(withBasic.status, JSON.stringify(withBasic.body)).toBe(201)
			expect(withBasic.body).toMatchObject({
				auth: {
					send: {
						type: "client_credentials",
						token_url: tokenUrl,
						scopes: ["items.read", "items.write"],
						audience,
					},
				},
			})
			const api = { vault_id: vault.body.id, credential_id: withBasic.body.id }
			const succeeded = {
				status: "succeeded",
				steps: [
					{ node: "call", exit: "out", output: { status: 200, body: { ok: true } } },
					{ node: "done" },
				],
			}
			const post = {
				method: "POST",
				url: `${itemsUrl}/1`,
				headers: { "content-type": "application/json" },
				body: "{}",
			}
			for (const request of [{ method: "GET", url: itemsUrl }, post]) {
				const called = await runCall(stack, signal, request, api)
				expect(called.run, called.text).toMatchObject(succeeded)
			}
			expect(exchanges).toEqual([
				{
					authorization: `Basic ${basic}`,
					form: { grant_type: "client_credentials", scope: "items.read items.write", audience },
				},
			])
			const first = "Bearer earned-SECRET-workerd-1"
			expect(calls).toEqual([
				{ method: "GET", authorization: first },
				{ method: "POST", authorization: first },
			])

			refusedTokens.add(first)
			const replaced = await runCall(stack, signal, post, api)
			expect(replaced.run, replaced.text).toMatchObject(succeeded)
			expect(exchanges).toHaveLength(2)
			expect(calls.slice(2)).toEqual([
				{ method: "POST", authorization: first },
				{ method: "POST", authorization: "Bearer earned-SECRET-workerd-2" },
			])

			const offScope = await runCall(stack, signal, { method: "GET", url: tokenUrl }, api)
			expect(offScope.run, offScope.text).toMatchObject({
				status: "failed",
				steps: [{ node: "call", exit: "error", error: { type: "http_failed" } }],
			})
			expect([exchanges.length, calls.length]).toEqual([2, 4])

			lifetime = 2
			const withBody = await create({ client_auth: "body" }, `${origin}/v2`)
			expect(withBody.status, JSON.stringify(withBody.body)).toBe(201)
			const short = { vault_id: vault.body.id, credential_id: withBody.body.id }
			const shortCall = { method: "GET", url: `${origin}/v2/items` }
			expect((await runCall(stack, signal, shortCall, short)).run).toMatchObject(succeeded)
			expect(exchanges[2]).toEqual({
				authorization: null,
				form: {
					grant_type: "client_credentials",
					client_id: clientId,
					client_secret: clientSecret,
				},
			})
			await new Promise<void>((settle) => {
				setTimeout(settle, 1500)
			})
			expect((await runCall(stack, signal, shortCall, short)).run).toMatchObject(succeeded)
			expect(exchanges).toHaveLength(4)
			expect(calls.slice(4).map(({ authorization }) => authorization)).toEqual([
				"Bearer earned-SECRET-workerd-3",
				"Bearer earned-SECRET-workerd-4",
			])

			const listed = await stack.apiJson(`/v1/vaults/${vault.body.id}/credentials`)
			stack.transcript.push(JSON.stringify(listed.body))
			leaked = (written) => {
				for (const secret of [
					clientSecret,
					encodeURIComponent(clientSecret),
					`${clientId}:`,
					basic,
					"earned-SECRET",
				]) {
					expect(written).not.toContain(secret)
				}
			}
		} finally {
			const written = await stack.stop()
			leaked?.(written)
		}
	},
)
