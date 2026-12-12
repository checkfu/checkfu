import fc from "fast-check"
import { afterEach, describe, expect, it } from "vitest"
import { makeOAuthAuthorizations } from "../src/Connection/OAuthAuthorizations.ts"
import { makeOAuthCredentials } from "../src/Connection/OAuthCredentials.ts"
import { makeOAuthGrantStore } from "../src/Connection/OAuthGrantStore.ts"
import { makeSecretCustody } from "../src/Connection/SecretCustody.ts"
import {
	exactToken,
	makeCustodyDatabase,
	testCustodyEncryption,
} from "./helpers/CustodyDatabase.ts"

const server = "https://tools.example/mcp"
const credential = "tools"
const clientSecret = "private-client-secret"
const profile = {
	server_url: server,
	resource: server,
	issuer: "https://auth.example",
	authorization_endpoint: "https://auth.example/authorize",
	token_endpoint: "https://auth.example/token",
	client_id: "client",
	client_secret: clientSecret,
	client_auth: "client_secret_basic" as const,
}
const attemptOptions = {
	nonce: "cookie-nonce",
	state: "public-state",
	browser: "signed-browser",
	redirect: "https://dashboard.example/connections/callback",
	verifier: "private-verifier",
	admitted: () => true,
}
const prepared = {
	profile,
	scope: "read",
	issParameterSupported: true,
	redirect: attemptOptions.redirect,
}

const rows = {
	unavailable: () => new Response(null, { status: 503 }),
	limited: () =>
		Response.json({ error: "slow_down" }, { status: 429, headers: { "retry-after": "5" } }),
	timeout: () => new Response(null, { status: 408 }),
	client: () => Response.json({ error: "invalid_client" }, { status: 401 }),
	busy: () => Response.json({ error: "temporarily_unavailable" }, { status: 400 }),
	malformed: () => Response.json({ token_type: "Bearer" }),
	network: () => Promise.reject(new TypeError("fetch failed")),
	revoked: () => Response.json({ error: "token_revoked" }, { status: 401 }),
	dead: () => Response.json({ error: "invalid_grant" }, { status: 400 }),
} as const
type Row = keyof typeof rows | "lostReply"
const deadRows: ReadonlySet<Row> = new Set(["revoked", "dead"])

const makeProvider = (clock: { now: number }) => {
	let issued = 0
	let valid: string | null = null
	const delivered = new Set<string>()
	const secrets = new Set<string>([clientSecret])
	const provider = {
		next: null as Row | null,
		replays: 0,
		familyDead: false,
		failNextLive: false,
		clientLost: false,
		requestsAt: new Map<number, number>(),
		issue: () => {
			issued += 1
			const tokens = {
				access_token: `private-access-${issued}`,
				refresh_token: `private-refresh-${issued}`,
			}
			valid = tokens.refresh_token
			secrets.add(tokens.access_token).add(tokens.refresh_token)
			return tokens
		},
		connect: () => {
			if (valid !== null) {
				delivered.add(valid)
			}
			provider.familyDead = false
			return { ...provider.issue(), expires_at: null, scope: "read" }
		},
		rotateUnseen: () => {
			if (valid !== null && !provider.familyDead) {
				provider.issue()
			}
		},
		secrets,
		delivered,
		fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const body = new URLSearchParams(await new Request(input, init).text())
			const token = body.get("refresh_token") ?? ""
			if (delivered.has(token)) {
				provider.replays += 1
			}
			provider.requestsAt.set(clock.now, (provider.requestsAt.get(clock.now) ?? 0) + 1)
			const row = provider.next
			if (row === "lostReply") {
				provider.failNextLive = true
			} else if (row !== null) {
				if (deadRows.has(row)) {
					provider.familyDead = true
					valid = null
				}
				return rows[row]()
			}
			if (token !== valid) {
				provider.familyDead = true
				valid = null
				return rows.dead()
			}
			delivered.add(token)
			return Response.json({
				...provider.issue(),
				token_type: "Bearer",
				expires_in: 3600,
				scope: "read",
			})
		},
	}
	return provider
}

const databases: Array<ReturnType<typeof makeCustodyDatabase>> = []
afterEach(() => {
	for (const db of databases.splice(0)) {
		db.close()
	}
})

const makeSystem = () => {
	const db = makeCustodyDatabase()
	databases.push(db)
	const clock = { now: 2000 }
	const provider = makeProvider(clock)
	const pending: Array<Promise<void>> = []
	const open = () => {
		const encryption = testCustodyEncryption()
		const custody = makeSecretCustody(
			db.sql,
			{
				replaced: (id) => {
					grants.replaced(id)
					attempts.erased(id)
				},
				erased: (id) => {
					grants.erased(id)
					attempts.erased(id)
				},
				sealed: () => {
					grants.sealed()
					attempts.sealed()
				},
			},
			encryption,
		)
		const grants = makeOAuthGrantStore(db.sql, custody, encryption)
		const attempts = makeOAuthAuthorizations(db.sql, grants, () => clock.now, encryption)
		const credentials = makeOAuthCredentials(custody, grants, {
			fetch: provider.fetch,
			now: () => clock.now,
			live: async () => {
				if (provider.failNextLive) {
					provider.failNextLive = false
					provider.clientLost = true
					throw new Error("The API Worker is unavailable.")
				}
				return custody.read(credential) !== null
			},
			retain: (promise) => {
				pending.push(promise)
			},
		})
		return { custody, grants, attempts, credentials }
	}
	let parts = open()
	parts.custody.put(credential, exactToken("managed-placeholder", server), "create")
	const epoch = parts.grants.beginAuthorization(credential, profile)
	if (
		epoch === null ||
		!parts.grants.commitAuthorization(credential, epoch, {
			...provider.connect(),
			expires_at: clock.now + 3_600_000,
		})
	) {
		throw new Error("Fixture authorization failed")
	}
	const said: Array<string> = []
	return {
		db,
		provider,
		clock,
		said,
		get parts() {
			return parts
		},
		reopen: () => {
			provider.requestsAt.clear()
			parts = open()
		},
		settle: () => Promise.all(pending.splice(0)),
	}
}
type System = ReturnType<typeof makeSystem>
type Model = { connected: boolean; attempt: number; removed: boolean }

const phase = (system: System) => {
	const read = system.parts.grants.read(credential)
	return read.type === "held" ? read.grant.lifecycle.phase : read.type
}

const command = (
	name: string,
	run: (model: Model, system: System) => Promise<void>,
): fc.AsyncCommand<Model, System> => ({
	check: () => true,
	run: async (model, system) => {
		await run(model, system)
		await system.settle()
		system.provider.failNextLive = false
		if (system.provider.familyDead || system.provider.clientLost) {
			model.connected = false
		}
		if (model.connected && !model.removed) {
			expect(phase(system), "never lost").not.toBe("reauthorize")
		}
		expect(system.provider.replays, "never replayed").toBe(0)
		const held = system.parts.grants.read(credential)
		if (
			held.type === "held" &&
			(held.grant.lifecycle.phase === "ready" || held.grant.lifecycle.phase === "refreshing")
		) {
			expect(
				system.provider.delivered.has(held.grant.refresh_token ?? ""),
				"never keeps a rotated token",
			).toBe(false)
		}
		expect(
			Math.max(0, ...system.provider.requestsAt.values()),
			"never asks more than twice at one instant",
		).toBeLessThanOrEqual(2)
		system.said.push(JSON.stringify(system.parts.credentials.status(credential)))
		for (const message of system.said) {
			for (const secret of system.provider.secrets) {
				expect(message, "never leaked").not.toContain(secret)
			}
		}
		system.said.length = 0
	},
	toString: () => name,
})

const usable = (system: System) => {
	const read = system.parts.grants.read(credential)
	return (
		read.type === "held" &&
		read.grant.lifecycle.phase === "ready" &&
		read.grant.rejected !== true &&
		(read.grant.expires_at === null || read.grant.expires_at > system.clock.now)
	)
}
const call = async (model: Model, system: System, expectLease: boolean) => {
	const { familyDead, clientLost } = system.provider
	const lease = await system.parts.credentials.resolve(credential, server)
	if ("refused" in lease) {
		system.said.push(lease.refused)
	}
	if (
		expectLease &&
		model.connected &&
		!model.removed &&
		familyDead === system.provider.familyDead &&
		clientLost === system.provider.clientLost
	) {
		expect(lease, "still usable").not.toHaveProperty("refused")
	}
}
const callTool = command("callTool", async (model, system) => {
	await call(model, system, usable(system))
})
const callWhenHealthy = command("callWhenHealthy", async (model, system) => {
	system.clock.now += 3_600_000
	system.provider.next = null
	await call(model, system, true)
})
const advance = (ms: number) =>
	command(`advance(${ms})`, async (_, system) => {
		system.clock.now += ms
	})
const script = (row: Row) =>
	command(`next(${row})`, async (_, system) => {
		system.provider.next = row
	})
const serverRejects = command("serverRejects", async (_, system) => {
	const lease = await system.parts.credentials.resolve(credential, server)
	if ("refused" in lease) {
		system.said.push(lease.refused)
	} else {
		lease.rejected?.()
	}
})
const restart = (rotated: boolean) =>
	command(
		`restart(${rotated ? "after the provider rotated" : "mid-refresh"})`,
		async (model, system) => {
			const read = system.parts.grants.read(credential)
			if (read.type === "held" && read.grant.lifecycle.phase === "ready") {
				system.parts.grants.beginRefresh(credential, read.grant.lifecycle.epoch, system.clock.now)
				if (rotated) {
					system.provider.rotateUnseen()
				}
			}
			system.reopen()
		},
	)
const beginReconnect = command("beginReconnect", async (model, system) => {
	model.attempt += 1
	system.parts.attempts.begin(`attempt-${model.attempt}`, credential, prepared, attemptOptions)
})
const abandonReconnect = command("abandonReconnect", async (model, system) => {
	system.parts.attempts.fail(`attempt-${model.attempt}`)
})
const completeReconnect = command("completeReconnect", async (model, system) => {
	const id = `attempt-${model.attempt}`
	const { attempts } = system.parts
	if (
		!(await attempts.stage(
			id,
			attemptOptions.nonce,
			attemptOptions.state,
			"private-code",
			profile.issuer,
			attemptOptions.redirect,
		))
	) {
		return
	}
	const claim = attempts.claim(id, attemptOptions.nonce, attemptOptions.browser)
	if (claim.type !== "exchange") {
		return
	}
	system.provider.requestsAt.clear()
	const tokens = system.provider.connect()
	if (
		attempts.complete(id, credential, claim.epoch, {
			...tokens,
			expires_at: system.clock.now + 3_600_000,
		})
	) {
		model.connected = true
	}
})
const remove = command("deleteCredential", async (model, system) => {
	system.parts.custody.erase(credential)
	model.removed = true
})

const commands = fc.commands(
	[
		fc.constant(callTool),
		fc.constant(callWhenHealthy),
		fc.constantFrom(
			advance(1000),
			advance(30_000),
			advance(61_000),
			advance(3_550_000),
			advance(3_600_000),
		),
		fc.constantFrom(...[...(Object.keys(rows) as Array<Row>), "lostReply" as const].map(script)),
		fc.constant(serverRejects),
		fc.constantFrom(restart(false), restart(true)),
		fc.constant(beginReconnect),
		fc.constant(abandonReconnect),
		fc.constant(completeReconnect),
		fc.constant(remove),
	],
	{ maxCommands: 40 },
)

describe("OAuth sign-in lifecycle in any order", { tags: ["acceptance"] }, () => {
	it("never loses a live grant, never replays a rotated token, never leaks one", async () => {
		await fc.assert(
			fc.asyncProperty(commands, async (sequence) => {
				const system = makeSystem()
				await fc.asyncModelRun(
					() => ({
						model: { connected: true, attempt: 0, removed: false },
						real: system,
					}),
					sequence,
				)
			}),
			{
				seed: Number(process.env.OAUTH_PROPERTY_SEED ?? 20_261_206),
				numRuns: Number(process.env.OAUTH_PROPERTY_RUNS ?? 1000),
				interruptAfterTimeLimit: 90_000,
				markInterruptAsFailure: true,
			},
		)
	}, 120_000)
})
