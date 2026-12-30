import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import { NOT_FOUND_EXIT_CODE, USAGE_EXIT_CODE } from "../src/Errors.ts"
import { makeTestServer } from "./helpers/CliHarness.ts"
import type { CliRunOptions, CliRunResult } from "./helpers/CliHarness.ts"

const TOKEN = "123456:telegram-project-token-do-not-print"
const SLACK_TOKEN = "xoxb-slack-project-token-do-not-print"
const SIGNING_SECRET = "slack-signing-secret-do-not-print"
const SECRETS = [TOKEN, SLACK_TOKEN, SIGNING_SECRET]
const ORIGIN = "https://checkfu.example.com"

interface Recorded {
	readonly method: string
	readonly path: string
	readonly body: string | undefined
}

interface ChannelInput {
	readonly type?: string
	readonly agent_id?: string
	readonly environment_id?: string
	readonly application_id?: string
	readonly agent_updates?: string
	readonly senders?: { readonly type: string; readonly ids?: ReadonlyArray<string> }
	readonly sender_vaults?: { readonly type: string } | null
	readonly connection_requests?: { readonly type: string } | null
	readonly credential?: { readonly vault_id: string; readonly credential_id: string }
	readonly signing_secret?: string
}

interface Channel extends Omit<ChannelInput, "signing_secret"> {
	readonly id: string
	readonly has_session_inputs?: boolean
	readonly bot_user_id: string
	readonly path: string
	readonly receiver_url: string
	readonly registration: { readonly status: string }
	readonly setup: {
		readonly steps: ReadonlyArray<string>
		readonly values: Readonly<Record<string, string>>
	}
}

interface LockedChannel {
	readonly kind: string
	readonly id: string
	readonly token_env: string
	readonly signing_secret_env?: string
	readonly credential: { readonly vault_id: string; readonly credential_id: string }
}

interface Lock {
	readonly version: number
	readonly resources: Readonly<Record<string, LockedChannel>>
}

const errorEnvelope = (type: string, message: string, status: number, code?: string) =>
	Response.json(
		{
			type: "error",
			error: { type, message, ...(code === undefined ? {} : { code }) },
			request_id: "req_project_channels",
		},
		{ status },
	)

// The inbound channel service and the vendor token check need the network, so these routes are
// answered here; vaults, agents and environments go to the in-memory API.
const fakeChannels = () => {
	const recorded: Array<Recorded> = []
	const channels = new Map<string, Channel>()
	const senders = new Map<string, ReadonlyArray<string>>()
	let created = 0
	const intercept: NonNullable<CliRunOptions["interceptFetch"]> = async (next, request) => {
		const url = new URL(request.url)
		const body = request.method === "GET" ? undefined : await request.clone().text()
		recorded.push({ method: request.method, path: url.pathname, body })
		const catalog = /^\/v1\/vaults\/([^/]+)\/catalog_credentials$/u.exec(url.pathname)
		if (catalog !== null && request.method === "POST") {
			const input = JSON.parse(body ?? "{}") as { readonly token: string }
			const headers = new Headers({ "content-type": "application/json" })
			const key = request.headers.get("idempotency-key")
			if (key !== null) {
				headers.set("idempotency-key", key)
			}
			const authorization = request.headers.get("authorization")
			if (authorization !== null) {
				headers.set("authorization", authorization)
			}
			return next(
				new Request(`${url.origin}/v1/vaults/${catalog[1]}/credentials`, {
					method: "POST",
					headers,
					body: JSON.stringify({
						auth: {
							type: "static_secret",
							token: input.token,
							scope: { match: "prefix", targets: ["https://api.telegram.org/"] },
							send: { type: "path_prefix", prefix: "/bot{token}" },
						},
					}),
				}),
			)
		}
		if (url.pathname === "/v1/inbound_channels" && request.method === "GET") {
			return Response.json({ data: Array.from(channels.values()), next_page: null })
		}
		if (url.pathname === "/v1/inbound_channels" && request.method === "POST") {
			const { signing_secret: _secret, ...input } = JSON.parse(body ?? "{}") as ChannelInput
			created += 1
			const id = `inc_${String(created).padStart(24, "0")}`
			const path = `/v1/incoming/${id}`
			const manual = input.type !== "telegram"
			const channel: Channel = {
				agent_updates: "follow",
				...input,
				id,
				bot_user_id: "B0123",
				path,
				receiver_url: `${ORIGIN}${path}`,
				registration: { status: manual ? "manual" : "registered" },
				setup: manual
					? {
							steps: [`Paste ${ORIGIN}${path} as the Request URL.`],
							values: { receiver_url: `${ORIGIN}${path}` },
						}
					: { steps: [], values: {} },
			}
			channels.set(id, channel)
			return Response.json(channel, { status: 201 })
		}
		const linked = /^\/v1\/inbound_channels\/(inc_[0-9a-f]{24})\/identities$/u.exec(url.pathname)
		if (linked !== null) {
			return Response.json({
				data: (senders.get(linked[1] ?? "") ?? []).map((sender) => ({
					type: "channel_identity",
					id: `chi_${sender.padStart(48, "0")}`,
					channel_id: linked[1],
					sender,
					vault_ids: [],
					created_at: "2026-12-26T10:00:00.000Z",
				})),
				next_page: null,
			})
		}
		const one = /^\/v1\/inbound_channels\/(inc_[0-9a-f]{24})$/u.exec(url.pathname)
		if (one !== null) {
			const id = one[1] ?? ""
			const channel = channels.get(id)
			if (channel === undefined) {
				return errorEnvelope("not_found_error", "Incoming channel not found.", 404)
			}
			if (request.method === "GET") {
				return Response.json(channel)
			}
			if (request.method === "POST") {
				const {
					sender_vaults = channel.sender_vaults,
					connection_requests = channel.connection_requests,
					...input
				} = JSON.parse(body ?? "{}") as ChannelInput
				const { sender_vaults: _vaults, connection_requests: _requests, ...kept } = channel
				const updated: Channel = {
					...kept,
					...input,
					...(sender_vaults ? { sender_vaults } : {}),
					...(connection_requests ? { connection_requests } : {}),
				}
				channels.set(id, updated)
				return Response.json(updated)
			}
			if (request.method === "DELETE") {
				channels.delete(id)
				return Response.json({ id, type: "inbound_channel_deleted" })
			}
		}
		return next(request)
	}
	return {
		intercept,
		channels,
		senders,
		calls: (method: string, path: RegExp) =>
			recorded.filter((entry) => entry.method === method && path.test(entry.path)),
		edit: (id: string, fields: Partial<Channel>) => {
			const channel = channels.get(id)
			if (channel !== undefined) {
				channels.set(id, { ...channel, ...fields })
			}
		},
	}
}

const env = (extra: Record<string, string> = {}) => ({
	CHECKFU_API_KEY: "ck_cli_test_secret",
	CHECKFU_BASE_URL: "http://localhost:1337",
	...extra,
})

interface Row {
	readonly file: string
	readonly action: string
	readonly id?: string
	readonly reason?: string
	readonly fields?: ReadonlyArray<string>
}

const rows = (result: CliRunResult) => {
	expect(result.exitCode, result.stderr).toBe(0)
	return JSON.parse(result.stdout) as ReadonlyArray<Row>
}

const row = (result: CliRunResult, file: string) =>
	rows(result).find((entry) => entry.file === file)

const project = Effect.gen(function* () {
	const fs = yield* FileSystem.FileSystem
	const path = yield* Path.Path
	const root = yield* fs.makeTempDirectoryScoped()
	const write = (file: string, text: string) =>
		Effect.gen(function* () {
			const target = path.join(root, file)
			yield* fs.makeDirectory(path.dirname(target), { recursive: true })
			yield* fs.writeFileString(target, text)
		})
	yield* write(
		"agents/support.md",
		"---\nname: Support\nmodel: gpt-6.2-sol\n---\nAnswer politely.\n",
	)
	yield* write("environments/cloud.yaml", "name: Cloud\n")
	yield* write(
		"channels/support.yaml",
		"channel: telegram\nagent: ../agents/support.md\ntoken_env: TELEGRAM_BOT_TOKEN\n",
	)
	const lockFile = path.join(root, "checkfu-lock.json")
	return {
		root,
		lockFile,
		write,
		remove: (file: string) => fs.remove(path.join(root, file)),
		lock: fs.readFileString(lockFile),
	}
})

const expectNoSecrets = (...texts: ReadonlyArray<string>) => {
	for (const text of texts) {
		for (const secret of SECRETS) {
			expect(text).not.toContain(secret)
		}
	}
}

const layer = Layer.merge(NodeFileSystem.layer, Path.layer)

describe("checkfu apply with channel files", () => {
	it.live(
		"exports linked channels without secrets and preserves existing credentials on prune",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const fake = fakeChannels()
					const files = yield* project
					yield* files.write(
						"channels/second.yaml",
						"channel: slack\nagent: ../agents/support.md\napplication_id: A0123456789\ntoken_env: BOT\nsigning_secret_env: SECRET\n",
					)
					const options = {
						fileSystem: NodeFileSystem.layer,
						env: env(),
						interceptFetch: fake.intercept,
					}
					rows(
						yield* cli.run(["apply", "--lock-file", files.lockFile, "--yes", files.root], {
							...options,
							env: env({ TELEGRAM_BOT_TOKEN: TOKEN, BOT: SLACK_TOKEN, SECRET: SIGNING_SECRET }),
						}),
					)
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const target = yield* fs.makeTempDirectoryScoped()
					// A channel finished in the dashboard learns its application ID on first delivery.
					for (const [id, { application_id: _application, ...channel }] of fake.channels) {
						if (channel.type === "slack") {
							fake.channels.set(id, { ...channel, has_session_inputs: true })
						}
					}
					const exported = yield* cli.run(
						["export", "--path", target, "--include", "agents,environments,channels"],
						options,
					)
					expect(rows(exported)).toHaveLength(4)
					expect(exported.stderr).toContain("./channels/slack.yaml")
					expect(exported.stderr).toContain("mounted resources")
					expect(exported.stderr).toContain("./channels/telegram.yaml")
					expect(exported.stderr).toContain("cannot report")
					const read = (file: string) => fs.readFileString(path.join(target, file))
					const locked = yield* read("checkfu-lock.json")
					const yaml = yield* read("channels/slack.yaml")
					expectNoSecrets(
						exported.stdout,
						exported.stderr,
						locked,
						yaml,
						yield* read("channels/telegram.yaml"),
					)
					expect(yaml).toContain("agent: ../agents/support.yaml")
					expect(yaml).toContain("environment: ../environments/cloud.yaml")
					expect(yaml).toContain("signing_secret_env: SLACK_SIGNING_SECRET")
					expect(yaml).toContain("token_env: SLACK_TOKEN")
					expect(
						(JSON.parse(locked) as Lock).resources["./channels/slack.yaml"]?.credential,
					).toEqual(
						(JSON.parse(yield* files.lock) as Lock).resources["./channels/second.yaml"]?.credential,
					)
					const preview = rows(
						yield* cli.run(
							["apply", "--lock-file", path.join(target, "checkfu-lock.json"), "--dry-run", target],
							options,
						),
					)
					expect(preview.map(({ action }) => action)).toEqual(Array(4).fill("unchanged"))
					yield* fs.remove(path.join(target, "channels/slack.yaml"))
					expect(
						row(
							yield* cli.run(
								[
									"apply",
									"--lock-file",
									path.join(target, "checkfu-lock.json"),
									"--yes",
									"--prune",
									target,
								],
								options,
							),
							"./channels/slack.yaml",
						),
					).toMatchObject({ action: "revoke" })
					expect(fake.calls("DELETE", /\/credentials\/[^/]+$/u)).toHaveLength(0)
				}).pipe(Effect.provide(layer)),
			),
	)
	it.live(
		"exports same-type channels by ID, leaves out one no file can hold, and refuses an older response",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const fake = fakeChannels()
					const files = yield* project
					yield* files.write(
						"channels/another.yaml",
						"channel: telegram\nagent: ../agents/support.md\ntoken_env: SECOND\n",
					)
					const options = {
						fileSystem: NodeFileSystem.layer,
						env: env(),
						interceptFetch: fake.intercept,
					}
					rows(
						yield* cli.run(["apply", "--lock-file", files.lockFile, "--yes", files.root], {
							...options,
							env: env({ TELEGRAM_BOT_TOKEN: TOKEN, SECOND: SLACK_TOKEN }),
						}),
					)
					const fs = yield* FileSystem.FileSystem
					const path = yield* Path.Path
					const target = yield* fs.makeTempDirectoryScoped()
					const run = (root: string) =>
						cli.run(["export", "--path", root, "--include", "channels"], options)
					expect(rows(yield* run(target)).map(({ file }) => file)).toEqual([
						"./channels/telegram.yaml",
						"./channels/telegram-2.yaml",
					])
					const yaml = yield* fs.readFileString(path.join(target, "channels/telegram-2.yaml"))
					expect(yaml).toContain("token_env: TELEGRAM_2_TOKEN")
					expect(yaml).not.toContain("../")
					const preview = rows(
						yield* cli.run(
							["apply", "--lock-file", path.join(target, "checkfu-lock.json"), "--dry-run", target],
							options,
						),
					)
					expect(preview.map(({ action }) => action)).toEqual(["unchanged", "unchanged"])
					const [first = "", ...others] = fake.channels.keys()
					const { credential: _credential, ...pending } = fake.channels.get(first) as Channel
					for (const [left, reason] of [
						[{ ...pending, registration: { status: "pending" } }, "its setup is not finished"],
						[{ ...pending, type: "custom" }, "a project file cannot describe a custom channel"],
					] as const) {
						fake.channels.set(first, left)
						const partial = yield* run(yield* fs.makeTempDirectoryScoped())
						expect(rows(partial).map(({ id }) => id)).toEqual(others)
						expect(partial.stderr).toContain(`Skipped channel ${first}: ${reason}.`)
					}
					fake.channels.set(first, pending)
					const empty = yield* fs.makeTempDirectoryScoped()
					const refused = yield* run(empty)
					expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
					expect(refused.stderr).toContain("has no credential reference")
					expect(yield* fs.readDirectory(empty)).toEqual([])
				}).pipe(Effect.provide(layer)),
			),
	)
	for (const cut of ["reply", "lock write"]) {
		it.live(`replays a stored channel credential after losing its ${cut}`, () =>
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const files = yield* project
					const fake = fakeChannels()
					const stored = new Set<string>()
					const fs = yield* FileSystem.FileSystem
					let lost = true
					const apply = () =>
						cli.run(["apply", "--lock-file", files.lockFile, "--yes", files.root], {
							fileSystem: Layer.succeed(FileSystem.FileSystem, {
								...fs,
								rename: (from, to) =>
									fs.rename(
										from,
										lost &&
											cut === "lock write" &&
											stored.size > 0 &&
											to.endsWith("checkfu-lock.json")
											? files.root
											: to,
									),
							}),
							env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
							interceptFetch: async (next, request) => {
								const response = await fake.intercept(next, request)
								if (new URL(request.url).pathname.endsWith("/catalog_credentials") && response.ok) {
									stored.add(((await response.clone().json()) as { readonly id: string }).id)
									if (lost && cut === "reply") {
										return new Response("lost receipt", { status: 502 })
									}
								}
								return response
							},
						})
					expect((yield* apply()).exitCode).not.toBe(0)
					expectNoSecrets(yield* files.lock)
					expect(stored.size).toBe(1)
					expect(fake.channels.size).toBe(0)
					lost = false
					const id = row(yield* apply(), "./channels/support.yaml")?.id
					expect(stored.size).toBe(1)
					expect([...stored]).toEqual([fake.channels.get(id ?? "")?.credential?.credential_id])
				}).pipe(Effect.provide(layer)),
			),
		)
	}
	for (const rotate of [false, true]) {
		it.live(
			`recovers both creates after losing the final channel lock write (rotate=${rotate})`,
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const fs = yield* FileSystem.FileSystem
						const cli = yield* makeTestServer()
						const fake = fakeChannels()
						const files = yield* project
						const file = "./channels/support.yaml"
						let cut = false
						let failSave = false
						const receipts = new Map<string, { body: string; response: Response }>()
						const credentials = new Set<string>()
						let botToken = TOKEN
						const apply = (...args: Array<string>) =>
							cli.run(["apply", "--lock-file", files.lockFile, "--yes", ...args, files.root], {
								fileSystem: Layer.succeed(FileSystem.FileSystem, {
									...fs,
									rename: (from, to) =>
										fs.rename(from, failSave && to.endsWith("checkfu-lock.json") ? files.root : to),
								}),
								env: env({ TELEGRAM_BOT_TOKEN: botToken }),
								interceptFetch: async (next, request) => {
									const path = new URL(request.url).pathname
									if (
										request.method !== "POST" ||
										!(path.endsWith("/catalog_credentials") || path === "/v1/inbound_channels")
									) {
										return fake.intercept(next, request)
									}
									const key = request.headers.get("idempotency-key")
									if (!key) {
										throw new Error("Missing request key")
									}
									if (path.endsWith("/catalog_credentials")) {
										const response = await fake.intercept(next, request)
										if (response.ok) {
											credentials.add(
												((await response.clone().json()) as { readonly id: string }).id,
											)
										}
										return response
									}
									const body = await request.clone().text()
									const existing = receipts.get(key)
									if (existing) {
										return existing.body === body
											? existing.response.clone()
											: errorEnvelope("conflict_error", "Changed channel request", 409)
									}
									const response = await fake.intercept(next, request)
									receipts.set(key, { body, response: response.clone() })
									if (cut && path === "/v1/inbound_channels") {
										failSave = true
									}
									return response
								},
							})
						const yaml = yield* fs.readFileString(files.root + "/channels/support.yaml")
						if (rotate) {
							yield* files.write("channels/support.yaml", yaml + "agent_updates: keep\n")
						}
						const prior = rotate ? row(yield* apply(), file)?.id : undefined
						yield* files.write("channels/support.yaml", yaml)
						cut = true
						const interrupted = yield* apply(...(rotate ? ["--rotate-secrets"] : []))
						expect(interrupted.stderr).toContain("Could not write")
						expect(fake.channels.size).toBe(1)
						const pending = yield* files.lock
						expectNoSecrets(pending, interrupted.stderr)
						failSave = cut = false
						yield* files.write("channels/support.yaml", yaml + "agent_updates: keep\n")
						const changed = yield* apply("--dry-run", "--force")
						yield* files.write("channels/support.yaml", yaml)
						botToken = TOKEN + "-changed"
						const refused = yield* apply()
						expect(refused.exitCode).not.toBe(0)
						expect(yield* files.lock).toBe(pending)
						botToken = TOKEN
						const recovered = row(yield* apply(), file)
						expect(fake.channels.size).toBe(1)
						expect(receipts.size).toBe(rotate ? 2 : 1)
						expect(credentials.size).toBe(rotate ? 2 : 1)
						expect(changed.stdout + changed.stderr).toContain("awaiting confirmation")
						expect((JSON.parse(pending) as Lock).resources[file]?.id).toBe(prior)
						expect(recovered?.id).not.toBe(prior)
						expect(fake.channels.get(recovered?.id ?? "")?.agent_updates).toBe(
							rotate ? "keep" : "follow",
						)
						expect([...fake.channels.keys()]).toEqual([recovered?.id])
						expect(yield* files.lock).not.toContain("pending_creates")
						expect(row(yield* apply(), file)?.action).toBe("unchanged")
					}).pipe(Effect.provide(layer)),
				),
		)
	}
	it.live(
		"recovers a lost create reply and retains the managed credential until cleanup is confirmed",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const fake = fakeChannels()
					const files = yield* project
					const file = "./channels/support.yaml"
					let failed = false
					const apply = (args: ReadonlyArray<string>) =>
						cli.run(["apply", "--lock-file", files.lockFile, "--yes", ...args, files.root], {
							fileSystem: NodeFileSystem.layer,
							env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
							interceptFetch: async (next, request) => {
								const path = new URL(request.url).pathname
								const reply = await fake.intercept(next, request)
								if (request.method === "POST" && path === "/v1/inbound_channels") {
									return new Response("lost reply", { status: 502 })
								}
								if (request.method === "DELETE" && path.includes("/credentials/") && !failed) {
									failed = true
									return errorEnvelope("conflict_error", TOKEN, 409)
								}
								return reply
							},
						})
					const created = yield* apply([])
					expectNoSecrets(created.stdout, created.stderr)
					expect(row(created, file)?.action).toBe("create")
					const locked = (JSON.parse(yield* files.lock) as Lock).resources[file]
					expect(locked?.id).toBeDefined()
					expect(row(yield* apply([]), file)?.action).toBe("unchanged")
					expect(fake.calls("POST", /inbound_channels$/u)).toHaveLength(1)
					yield* files.remove("channels/support.yaml")
					const refused = yield* apply(["--prune"])
					expect(refused.exitCode).not.toBe(0)
					expectNoSecrets(refused.stdout, refused.stderr, yield* files.lock)
					expect(refused.stderr).toContain(locked?.credential.credential_id)
					expect((JSON.parse(yield* files.lock) as Lock).resources[file]).toEqual(locked)
					rows(yield* apply(["--prune"]))
					expect((JSON.parse(yield* files.lock) as Lock).resources[file]).toBeUndefined()
					expect(fake.calls("DELETE", /\/credentials\/[^/]+$/u)).toHaveLength(2)
				}).pipe(Effect.provide(layer)),
			),
	)
	it.live("finishes cleanup of a rejected channel when its final save fails", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const fs = yield* FileSystem.FileSystem
				const cli = yield* makeTestServer()
				const files = yield* project
				const fake = fakeChannels()
				let reject = true
				let removed = false
				const apply = () =>
					cli.run(["apply", "--lock-file", files.lockFile, "--yes", files.root], {
						fileSystem: Layer.succeed(FileSystem.FileSystem, {
							...fs,
							rename: (from, to) =>
								fs.rename(
									from,
									removed && reject && to.endsWith("checkfu-lock.json") ? files.root : to,
								),
						}),
						env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
						interceptFetch: async (next, request) => {
							const path = new URL(request.url).pathname
							if (reject && request.method === "POST" && path === "/v1/inbound_channels") {
								return errorEnvelope(
									"not_found_error",
									"Active agent or environment not found.",
									404,
								)
							}
							const response = await fake.intercept(next, request)
							if (request.method === "DELETE" && path.includes("/credentials/") && response.ok) {
								removed = true
							}
							return response
						},
					})
				expect((yield* apply()).stderr).toContain("Could not write")
				expect(removed).toBe(true)
				expectNoSecrets(yield* files.lock)
				reject = false
				const channel = row(yield* apply(), "./channels/support.yaml")
				expect([...fake.channels.keys()]).toEqual([channel?.id])
				expect(yield* files.lock).not.toContain("pending_creates")
			}).pipe(Effect.provide(layer)),
		),
	)
	it.live("shows the API's refusal and removes the stored token when the agent is gone", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fake = fakeChannels()
				const files = yield* project
				const result = yield* cli.run(
					["apply", "--lock-file", files.lockFile, "--yes", files.root],
					{
						fileSystem: NodeFileSystem.layer,
						env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
						interceptFetch: (next, request) =>
							request.method === "POST" && new URL(request.url).pathname === "/v1/inbound_channels"
								? Promise.resolve(
										errorEnvelope("not_found_error", "Active agent or environment not found.", 404),
									)
								: fake.intercept(next, request),
					},
				)
				expect(result.exitCode).toBe(NOT_FOUND_EXIT_CODE)
				expectNoSecrets(result.stdout, result.stderr)
				expect(result.stderr).toContain("Active agent or environment not found.")
				expect(result.stderr).toContain("fix the field named above and apply again.")
				expect(result.stderr).not.toContain("Check inbound channels for credential")
				expect(fake.calls("DELETE", /\/credentials\/[^/]+$/u)).toHaveLength(1)
			}).pipe(Effect.provide(layer)),
		),
	)
	it.live("asks for another token only when the vendor refused the one it was given", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fake = fakeChannels()
				const files = yield* project
				for (const [message, code, copy] of [
					["Unauthorized", "credential_refused", true],
					["The service could not be reached for a credential check.", undefined, false],
				] as const) {
					const result = yield* cli.run(
						["apply", "--lock-file", files.lockFile, "--yes", files.root],
						{
							fileSystem: NodeFileSystem.layer,
							env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
							interceptFetch: (next, request) =>
								new URL(request.url).pathname.endsWith("/catalog_credentials")
									? Promise.resolve(errorEnvelope("invalid_request_error", message, 400, code))
									: fake.intercept(next, request),
						},
					)
					expect(result.exitCode).not.toBe(0)
					expectNoSecrets(result.stdout, result.stderr)
					expect(result.stderr).toContain(message)
					expect(result.stderr.includes("Copy it again from Telegram and apply again.")).toBe(copy)
				}
				expect(fake.calls("POST", /^\/v1\/inbound_channels$/u)).toEqual([])
			}).pipe(Effect.provide(layer)),
		),
	)
	it.live("creates, keeps, updates, replaces and revokes a channel from its file", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fake = fakeChannels()
				const files = yield* project
				const apply = (args: ReadonlyArray<string>, extra: Record<string, string> = {}) =>
					cli.run(["apply", "--lock-file", files.lockFile, "--yes", ...args, files.root], {
						fileSystem: NodeFileSystem.layer,
						env: env({ TELEGRAM_BOT_TOKEN: TOKEN, ...extra }),
						interceptFetch: fake.intercept,
					})
				const file = "./channels/support.yaml"

				const first = yield* apply([])
				expectNoSecrets(first.stdout, first.stderr)
				const created = row(first, file)
				expect(created).toMatchObject({ action: "create", id: expect.stringMatching(/^inc_/u) })
				const agent = row(first, "./agents/support.md")
				const environment = row(first, "./environments/cloud.yaml")
				expect(first.stderr).toContain(`${file}: Telegram channel ${created?.id}`)
				expect(first.stderr).toContain("Registration: registered")
				const [stored] = fake.calls("POST", /catalog_credentials$/u)
				expect(JSON.parse(stored?.body ?? "{}")).toEqual({
					service: "telegram",
					credential: "bot_token",
					token: TOKEN,
				})
				const [createBody] = fake.calls("POST", /^\/v1\/inbound_channels$/u)
				expect(JSON.parse(createBody?.body ?? "{}")).toEqual({
					type: "telegram",
					agent_id: agent?.id,
					environment_id: environment?.id,
					credential: {
						vault_id: expect.stringMatching(/.+/u),
						credential_id: expect.stringMatching(/.+/u),
					},
				})
				const lock = JSON.parse(yield* files.lock) as Lock
				expect(lock.version).toBe(3)
				expect(lock.resources[file]).toMatchObject({
					kind: "channel",
					id: created?.id,
					token_env: "TELEGRAM_BOT_TOKEN",
					credential: { vault_id: expect.any(String), credential_id: expect.any(String) },
				})
				expectNoSecrets(yield* files.lock)

				const again = yield* apply([])
				expect(row(again, file)).toMatchObject({ action: "unchanged", id: created?.id })
				expect(again.stderr).toBe("")
				expect(fake.calls("POST", /catalog_credentials$/u)).toHaveLength(1)
				expect(fake.calls("POST", /^\/v1\/inbound_channels$/u)).toHaveLength(1)

				const agentFile = "./agents/support.md"
				const dashboardEdit = yield* cli.run(
					["agents", "update", "--agent-id", row(again, agentFile)?.id ?? ""],
					{ stdin: JSON.stringify({ version: 1, description: "Edited in the Dashboard" }) },
				)
				expect(dashboardEdit.exitCode, dashboardEdit.stderr).toBe(0)
				const drifted = yield* apply(["--dry-run"])
				expect(row(drifted, agentFile)).toMatchObject({ action: "blocked" })
				expect(row(drifted, file)).toMatchObject({ action: "unchanged", id: created?.id })
				yield* apply(["--force"])

				yield* files.write(
					"channels/support.yaml",
					"channel: telegram\nagent: ../agents/support.md\ntoken_env: TELEGRAM_BOT_TOKEN\nsenders:\n  type: listed\n  ids: ['42']\n",
				)
				const preview = yield* cli.run(
					["apply", "--lock-file", files.lockFile, "--dry-run", files.root],
					{
						fileSystem: NodeFileSystem.layer,
						env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
						interceptFetch: fake.intercept,
					},
				)
				expect(
					(JSON.parse(preview.stdout) as ReadonlyArray<Row & { changes?: unknown }>).find(
						(entry) => entry.file === file,
					),
				).toMatchObject({
					action: "update",
					fields: ["senders"],
					changes: { senders: { from: { type: "any" }, to: { type: "listed", ids: ["42"] } } },
				})
				const updated = yield* apply([])
				expect(row(updated, file)).toMatchObject({ action: "update", id: created?.id })
				const [update] = fake.calls("POST", /^\/v1\/inbound_channels\/inc_/u)
				expect(JSON.parse(update?.body ?? "{}")).toEqual({
					senders: { type: "listed", ids: ["42"] },
				})
				expect(fake.calls("POST", /catalog_credentials$/u)).toHaveLength(1)
				expect(row(yield* apply([]), file)).toMatchObject({ action: "unchanged" })

				yield* files.write(
					"channels/support.yaml",
					"channel: slack\nagent: ../agents/support.md\napplication_id: A0123456789\ntoken_env: SLACK_BOT_TOKEN\nsigning_secret_env: SLACK_SIGNING_SECRET\n",
				)
				const secrets = { SLACK_BOT_TOKEN: SLACK_TOKEN, SLACK_SIGNING_SECRET: SIGNING_SECRET }
				const replacing = yield* cli.run(
					["apply", "--lock-file", files.lockFile, "--dry-run", files.root],
					{
						fileSystem: NodeFileSystem.layer,
						env: env(secrets),
						interceptFetch: fake.intercept,
					},
				)
				const planned = row(replacing, file)
				expect(planned).toMatchObject({ action: "create" })
				expect(planned?.reason).toContain(`Replace ${created?.id}`)
				expect(planned?.reason).toContain("channel, application_id, token_env, signing_secret_env")
				const replaced = yield* apply([], secrets)
				expectNoSecrets(replaced.stdout, replaced.stderr)
				const replacement = row(replaced, file)
				expect(replacement?.id).not.toBe(created?.id)
				expect(fake.channels.has(created?.id ?? "")).toBe(false)
				expect(fake.calls("DELETE", /\/credentials\/[^/]+$/u)).toHaveLength(1)
				expect(replaced.stderr).toContain("Registration: manual")
				expect(replaced.stderr).toContain("Still to do at Slack:")
				const [, slackBody] = fake.calls("POST", /^\/v1\/inbound_channels$/u)
				expect(JSON.parse(slackBody?.body ?? "{}")).toMatchObject({
					type: "slack",
					application_id: "A0123456789",
					signing_secret: SIGNING_SECRET,
				})
				const replacedLock = yield* files.lock
				expectNoSecrets(replacedLock)
				expect((JSON.parse(replacedLock) as Lock).resources[file]).toMatchObject({
					id: replacement?.id,
					token_env: "SLACK_BOT_TOKEN",
					signing_secret_env: "SLACK_SIGNING_SECRET",
				})

				const text =
					"channel: slack\nagent: ../agents/support.md\napplication_id: A0123456789\ntoken_env: SLACK_BOT_TOKEN\nsigning_secret_env: SLACK_SIGNING_SECRET\n"
				yield* files.remove("channels/support.yaml")
				yield* files.write("channels/desk.yaml", text)
				const moved = yield* apply(["--prune"], secrets)
				expect(moved.exitCode).toBe(USAGE_EXIT_CODE)
				expect(moved.stderr).toContain(
					`${file}: The file is missing, but ./channels/desk.yaml is new and may be the same resource.`,
				)
				expect(fake.channels.has(replacement?.id ?? "")).toBe(true)
				yield* files.remove("channels/desk.yaml")
				yield* files.write("channels/support.yaml", text)

				yield* files.remove("channels/support.yaml")
				expect(row(yield* apply([]), file)).toMatchObject({ action: "skipped" })
				expect(fake.channels.has(replacement?.id ?? "")).toBe(true)
				const pruned = yield* apply(["--prune"])
				expect(row(pruned, file)).toMatchObject({ action: "revoke", id: replacement?.id })
				expect(fake.channels.size).toBe(0)
				expect(fake.calls("DELETE", /\/credentials\/[^/]+$/u)).toHaveLength(2)
				expect((JSON.parse(yield* files.lock) as Lock).resources[file]).toBeUndefined()
			}).pipe(Effect.provide(layer)),
		),
	)

	for (const field of ["agent", "environment"] as const) {
		it.live(`checks the literal ${field} before revoking a channel`, () =>
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const fake = fakeChannels()
					const files = yield* project
					const apply = (...args: Array<string>) =>
						cli.run(["apply", "--lock-file", files.lockFile, "--yes", ...args, files.root], {
							fileSystem: NodeFileSystem.layer,
							env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
							interceptFetch: fake.intercept,
						})
					const first = row(yield* apply(), "./channels/support.yaml")
					const before = yield* files.lock
					const missing = field === "agent" ? "agent_missing" : "env_missing"
					const target =
						field === "agent"
							? "agent: " + missing
							: "agent: ../agents/support.md\nenvironment: " + missing
					yield* files.write(
						"channels/support.yaml",
						`channel: telegram\n${target}\ntoken_env: TELEGRAM_BOT_TOKEN\n`,
					)
					const result = yield* apply("--rotate-secrets", "--force")
					expect(result.exitCode).not.toBe(0)
					expect(result.stderr).toContain(missing)
					expect(yield* files.lock).toBe(before)
					expect([...fake.channels.keys()]).toEqual([first?.id])
					expect(fake.calls("DELETE", /./u)).toHaveLength(0)
					expect(fake.calls("POST", /catalog_credentials$/u)).toHaveLength(1)
				}).pipe(Effect.provide(layer)),
			),
		)
	}

	for (const policy of ["keep", "follow"]) {
		it.live(
			`corrects a permanently refused replacement with a write-only target scope and ${policy} policy`,
			() =>
				Effect.scoped(
					Effect.gen(function* () {
						const cli = yield* makeTestServer()
						const fake = fakeChannels()
						const files = yield* project
						const file = "./channels/support.yaml"
						const fs = yield* FileSystem.FileSystem
						const yaml = yield* fs.readFileString(files.root + "/channels/support.yaml")
						let refusals = 0
						let cleaned = false
						let allowCleanup = false
						let rejectedCredential = ""
						const apply = (...args: Array<string>) =>
							cli.run(["apply", "--lock-file", files.lockFile, "--yes", ...args, files.root], {
								fileSystem: NodeFileSystem.layer,
								env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
								interceptFetch: async (next, request) => {
									const path = new URL(request.url).pathname
									if (request.method === "GET" && path === "/v1/agents/agent_missing") {
										return errorEnvelope("permission_error", "This key cannot read agents.", 403)
									}
									if (request.method === "POST" && path === "/v1/inbound_channels") {
										const body = (await request.clone().json()) as ChannelInput
										if (body.agent_id === "agent_missing") {
											refusals++
											rejectedCredential = body.credential?.credential_id ?? ""
											return errorEnvelope("not_found_error", "Agent not found.", 404)
										}
									}
									if (
										request.method === "DELETE" &&
										rejectedCredential &&
										path.endsWith(rejectedCredential)
									) {
										if (!allowCleanup) {
											return errorEnvelope("conflict_error", "Cleanup blocked.", 409)
										}
										cleaned = true
									}
									return fake.intercept(next, request)
								},
							})
						yield* files.write("channels/support.yaml", yaml + "agent_updates: keep\n")
						yield* files.write(
							"agents/alternate.md",
							"---\nname: Alternate\nmodel: gpt-6.2-sol\n---\nAnswer politely.\n",
						)
						const previous = row(yield* apply(), file)
						yield* files.write(
							"channels/support.yaml",
							yaml.replace("../agents/support.md", "agent_missing"),
						)
						expect((yield* apply("--rotate-secrets")).exitCode).not.toBe(0)
						expect(refusals).toBe(1)
						expect(fake.channels.size).toBe(0)
						const interrupted = yield* files.lock
						expect((JSON.parse(interrupted) as Lock).resources[file]?.id).toBe(previous?.id)
						const corrected = yaml.replace("support.md", "alternate.md")
						yield* files.write(
							"channels/support.yaml",
							policy === "keep" ? corrected : corrected + "agent_updates: follow\n",
						)
						expect((yield* apply()).exitCode).not.toBe(0)
						expect(cleaned).toBe(false)
						expect(yield* files.lock).toBe(interrupted)
						expect(fake.calls("POST", /catalog_credentials$/u)).toHaveLength(2)
						allowCleanup = true
						const recovered = row(yield* apply(), file)
						expect(cleaned).toBe(true)
						const replacement = fake.channels.get(recovered?.id ?? "")
						expect(replacement?.agent_updates).toBe(policy)
						expect(replacement?.agent_id).toBe(
							(JSON.parse(interrupted) as Lock).resources["./agents/alternate.md"]?.id,
						)
						expect(fake.channels.get(recovered?.id ?? "")?.credential?.credential_id).not.toBe(
							rejectedCredential,
						)
						expect(fake.channels.size).toBe(1)
						expect(yield* files.lock).not.toContain("pending_creates")
						expect(row(yield* apply(), file)?.action).toBe("unchanged")
					}).pipe(Effect.provide(layer)),
				),
		)
	}
	for (const cut of ["lost revoke reply", "old credential cleanup", "replacement refusal"]) {
		it.live(`resumes rotation with the previous update policy after ${cut}`, () =>
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const fake = fakeChannels()
					const files = yield* project
					const file = "./channels/support.yaml"
					const fs = yield* FileSystem.FileSystem
					const yaml = yield* fs.readFileString(files.root + "/channels/support.yaml")
					yield* files.write("channels/support.yaml", yaml + "agent_updates: keep\n")
					const prior = row(
						yield* cli.run(["apply", "--lock-file", files.lockFile, "--yes", files.root], {
							fileSystem: NodeFileSystem.layer,
							env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
							interceptFetch: fake.intercept,
						}),
						file,
					)?.id
					const oldCredential = fake.channels.get(prior ?? "")?.credential?.credential_id
					expect(oldCredential).toBeDefined()
					yield* files.write("channels/support.yaml", yaml)
					let inUse = false
					const apply = (failing = false) =>
						cli.run(
							[
								"apply",
								"--lock-file",
								files.lockFile,
								"--yes",
								...(failing ? ["--rotate-secrets"] : []),
								files.root,
							],
							{
								fileSystem: NodeFileSystem.layer,
								env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
								interceptFetch: async (next, request) => {
									const path = new URL(request.url).pathname
									if (request.method === "DELETE" && path.includes("/credentials/")) {
										for (const channel of fake.channels.values()) {
											if (channel.credential && path.endsWith(channel.credential.credential_id)) {
												inUse = true
											}
										}
										if (
											failing &&
											cut === "old credential cleanup" &&
											oldCredential &&
											path.endsWith(oldCredential)
										) {
											return errorEnvelope("conflict_error", "Cleanup paused.", 409)
										}
									}
									if (
										failing &&
										cut === "replacement refusal" &&
										request.method === "POST" &&
										path === "/v1/inbound_channels"
									) {
										return errorEnvelope("invalid_request_error", "Replacement rejected.", 400)
									}
									const response = await fake.intercept(next, request)
									if (
										failing &&
										cut === "lost revoke reply" &&
										request.method === "DELETE" &&
										path.startsWith("/v1/inbound_channels/")
									) {
										return new Response("lost reply", { status: 502 })
									}
									return response
								},
							},
						)
					expect((yield* apply(true)).exitCode).not.toBe(0)
					expect(fake.channels.size).toBe(0)
					const interrupted = yield* files.lock
					expectNoSecrets(interrupted)
					expect((JSON.parse(interrupted) as Lock).resources[file]?.id).toBe(prior)
					const recovered = row(yield* apply(), file)
					expect(recovered?.id).not.toBe(prior)
					expect(fake.channels.get(recovered?.id ?? "")?.agent_updates).toBe("keep")
					expect(fake.channels.size).toBe(1)
					expect(inUse).toBe(false)
					expect(
						fake
							.calls("DELETE", /\/credentials\//u)
							.some(({ path }) => path.endsWith("/" + oldCredential)),
					).toBe(true)
					expect(yield* files.lock).not.toContain("pending_creates")
					expect(row(yield* apply(), file)?.action).toBe("unchanged")
				}).pipe(Effect.provide(layer)),
			),
		)
	}
	it.live("removes the unattached replacement when revocation is interrupted", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fake = fakeChannels()
				const files = yield* project
				const revoking = Promise.withResolvers<void>()
				const apply = (args: ReadonlyArray<string>) =>
					cli.run(["apply", "--lock-file", files.lockFile, "--yes", ...args, files.root], {
						fileSystem: NodeFileSystem.layer,
						env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
						interceptFetch: (next, req) => {
							if (
								req.method === "DELETE" &&
								new URL(req.url).pathname.startsWith("/v1/inbound_channels/")
							) {
								revoking.resolve()
								return new Promise<Response>((_, reject) => {
									req.signal.addEventListener("abort", () => reject(req.signal.reason), {
										once: true,
									})
								})
							}
							return fake.intercept(next, req)
						},
					})
				rows(yield* apply([]))
				const before = yield* files.lock
				const rotating = yield* Effect.forkChild(apply(["--rotate-secrets"]))
				yield* Effect.promise(() => revoking.promise)
				yield* Fiber.interrupt(rotating)
				expect(yield* files.lock).toBe(before)
				expect(fake.calls("POST", /inbound_channels$/u)).toHaveLength(1)
				expect(fake.calls("DELETE", /\/credentials\/[^/]+$/u)).toHaveLength(1)
			}).pipe(Effect.provide(layer)),
		),
	)
	it.live("replaces a channel only when asked to store its token again", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fake = fakeChannels()
				const files = yield* project
				let refuseRevoke = true
				const apply = (args: ReadonlyArray<string>) =>
					cli.run(["apply", "--lock-file", files.lockFile, "--yes", ...args, files.root], {
						fileSystem: NodeFileSystem.layer,
						env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
						interceptFetch: (next, request) => {
							if (
								refuseRevoke &&
								request.method === "DELETE" &&
								new URL(request.url).pathname.startsWith("/v1/inbound_channels/")
							) {
								return Promise.resolve(errorEnvelope("conflict_error", "Channel is in use.", 409))
							}
							return fake.intercept(next, request)
						},
					})
				const file = "./channels/support.yaml"
				const first = row(yield* apply([]), file)
				expect(fake.channels.get(first?.id ?? "")?.agent_updates).toBe("follow")
				expect(row(yield* apply([]), file)).toMatchObject({ action: "unchanged" })
				const before = yield* files.lock
				const refused = yield* apply(["--rotate-secrets"])
				expect(refused.stderr).toContain("cannot report mounted resources")
				expect(refused.exitCode).not.toBe(0)
				expectNoSecrets(refused.stdout, refused.stderr, before)
				expect(yield* files.lock).toBe(before)
				expect(fake.channels.size).toBe(1)
				const deletes = fake.calls("DELETE", /\/credentials\/[^/]+$/u)
				expect(deletes).toHaveLength(1)
				expect(deletes[0]?.path).not.toContain(
					(JSON.parse(before) as Lock).resources[file]?.credential.credential_id,
				)
				refuseRevoke = false
				fake.edit(first?.id ?? "", { has_session_inputs: false })
				const rotated = row(yield* apply(["--rotate-secrets"]), file)
				expect(rotated?.action).toBe("create")
				expect(rotated?.reason).toContain("--rotate-secrets")
				expect(rotated?.id).not.toBe(first?.id)
				expect(fake.calls("POST", /catalog_credentials$/u)).toHaveLength(3)
			}).pipe(Effect.provide(layer)),
		),
	)

	it.live("turns sender vaults and connect links on and off without replacing the channel", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fake = fakeChannels()
				const files = yield* project
				const options = {
					fileSystem: NodeFileSystem.layer,
					env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
					interceptFetch: fake.intercept,
				}
				const args = ["apply", "--lock-file", files.lockFile]
				const apply = cli.run([...args, "--yes", files.root], options)
				const file = "./channels/support.yaml"
				const plain =
					"channel: telegram\nagent: ../agents/support.md\ntoken_env: TELEGRAM_BOT_TOKEN\n"
				const created = row(yield* apply, file)

				yield* files.write(
					"channels/support.yaml",
					`${plain}sender_vaults:\n  type: create\nconnection_requests:\n  type: reply\n`,
				)
				const preview = yield* cli.run([...args, "--dry-run", files.root], options)
				expect(row(preview, file)).toMatchObject({
					action: "update",
					changes: {
						sender_vaults: { from: null, to: { type: "create" } },
						connection_requests: { from: null, to: { type: "reply" } },
					},
				})
				expect(row(yield* apply, file)).toMatchObject({ action: "update", id: created?.id })
				expect(fake.channels.get(created?.id ?? "")).toMatchObject({
					sender_vaults: { type: "create" },
					connection_requests: { type: "reply" },
				})
				expect(row(yield* apply, file)).toMatchObject({ action: "unchanged" })

				yield* files.write("channels/support.yaml", plain)
				expect(row(yield* apply, file)).toMatchObject({
					action: "update",
					id: created?.id,
					fields: ["sender_vaults", "connection_requests"],
				})
				expect(
					fake
						.calls("POST", /^\/v1\/inbound_channels\/inc_/u)
						.map(({ body }) => JSON.parse(body ?? "{}") as unknown),
				).toEqual([
					{ sender_vaults: { type: "create" }, connection_requests: { type: "reply" } },
					{ sender_vaults: null, connection_requests: null },
				])
				expect(row(yield* apply, file)).toMatchObject({ action: "unchanged" })
				expect(fake.calls("POST", /^\/v1\/inbound_channels$/u)).toHaveLength(1)
			}).pipe(Effect.provide(layer)),
		),
	)

	it.live(
		"sets what open conversations run, and leaves it alone when the file does not name it",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const cli = yield* makeTestServer()
					const fake = fakeChannels()
					const files = yield* project
					const options = {
						fileSystem: NodeFileSystem.layer,
						env: env({ TELEGRAM_BOT_TOKEN: TOKEN, NEW_TOKEN: TOKEN }),
						interceptFetch: fake.intercept,
					}
					const args = ["apply", "--lock-file", files.lockFile]
					const apply = cli.run([...args, "--yes", files.root], options)
					const file = "./channels/support.yaml"
					const plain =
						"channel: telegram\nagent: ../agents/support.md\ntoken_env: TELEGRAM_BOT_TOKEN\n"
					yield* files.write("channels/support.yaml", `${plain}agent_updates: keep\n`)
					const first = row(yield* apply, file)?.id ?? ""
					expect(fake.channels.get(first)?.agent_updates).toBe("keep")

					yield* files.write("channels/support.yaml", plain)
					expect(row(yield* apply, file)).toMatchObject({ action: "unchanged" })
					expect(fake.channels.get(first)?.agent_updates).toBe("keep")

					const rotate = cli.run([...args, "--yes", "--rotate-secrets", files.root], options)
					const rotated = row(yield* rotate, file)
					expect(rotated?.action).toBe("create")
					expect(fake.channels.get(rotated?.id ?? "")?.agent_updates).toBe("keep")
					const renamed = plain.replace("TELEGRAM_BOT_TOKEN", "NEW_TOKEN")
					yield* files.write("channels/support.yaml", renamed)
					const id = row(yield* apply, file)?.id ?? ""
					expect(fake.channels.get(id)?.agent_updates).toBe("keep")
					yield* files.write("channels/support.yaml", `${renamed}agent_updates: follow\n`)
					const preview = yield* cli.run([...args, "--dry-run", files.root], options)
					expect(row(preview, file)).toMatchObject({
						action: "update",
						changes: { agent_updates: { from: "keep", to: "follow" } },
					})
					expect(row(yield* apply, file)).toMatchObject({
						action: "update",
						id,
						fields: ["agent_updates"],
					})
					expect(
						fake
							.calls("POST", /^\/v1\/inbound_channels\/inc_/u)
							.map(({ body }) => JSON.parse(body ?? "{}") as unknown),
					).toEqual([{ agent_updates: "follow" }])
					expect(row(yield* apply, file)).toMatchObject({ action: "unchanged" })
					yield* files.write("channels/support.yaml", `${plain}agent_updates: keep\n`)
					expect(fake.channels.get(row(yield* apply, file)?.id ?? "")?.agent_updates).toBe("keep")
					expect(
						fake
							.calls("POST", /^\/v1\/inbound_channels$/u)
							.map(({ body }) => (JSON.parse(body ?? "{}") as ChannelInput).agent_updates),
					).toEqual(["keep", "keep", "keep", "keep"])
				}).pipe(Effect.provide(layer)),
			),
	)

	it.live("refuses to overwrite a channel changed outside the project without --force", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fake = fakeChannels()
				const files = yield* project
				const apply = (args: ReadonlyArray<string>) =>
					cli.run(["apply", "--lock-file", files.lockFile, "--yes", ...args, files.root], {
						fileSystem: NodeFileSystem.layer,
						env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
						interceptFetch: fake.intercept,
					})
				const file = "./channels/support.yaml"
				const created = row(yield* apply([]), file)
				fake.edit(created?.id ?? "", { senders: { type: "linked" } })
				const refused = yield* apply([])
				expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
				expect(refused.stderr).toContain("Remote configuration changed")
				const forced = row(yield* apply(["--force"]), file)
				expect(forced).toMatchObject({ action: "update", fields: ["senders"] })
				expect(fake.channels.get(created?.id ?? "")?.senders).toEqual({ type: "any" })
			}).pipe(Effect.provide(layer)),
		),
	)

	it.live("keeps an agent a channel still answers with when its file is pruned", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fake = fakeChannels()
				const files = yield* project
				const apply = (args: ReadonlyArray<string>) =>
					cli.run(["apply", "--lock-file", files.lockFile, ...args, files.root], {
						fileSystem: NodeFileSystem.layer,
						env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
						interceptFetch: fake.intercept,
					})
				const agent = row(yield* apply(["--yes"]), "./agents/support.md")
				yield* files.write(
					"channels/support.yaml",
					`channel: telegram\nagent: ${agent?.id}\ntoken_env: TELEGRAM_BOT_TOKEN\n`,
				)
				expect(row(yield* apply(["--yes"]), "./channels/support.yaml")).toMatchObject({
					action: "unchanged",
				})
				yield* files.remove("agents/support.md")
				expect(row(yield* apply(["--prune", "--dry-run"]), "./agents/support.md")).toMatchObject({
					action: "blocked",
					reason: expect.stringContaining("Channels ./channels/support.yaml use it"),
				})
			}).pipe(Effect.provide(layer)),
		),
	)

	it.live("keeps an agent and an environment that a channel outside the project uses", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fake = fakeChannels()
				const files = yield* project
				let list: ((request: Request) => Response | undefined) | undefined
				const apply = (args: ReadonlyArray<string>) =>
					cli.run(["apply", "--lock-file", files.lockFile, ...args, files.root], {
						fileSystem: NodeFileSystem.layer,
						env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
						interceptFetch: async (next, request) =>
							list?.(request) ?? (await fake.intercept(next, request)),
					})
				yield* apply(["--yes"])
				const [own] = fake.channels.values()
				if (own === undefined) {
					throw new Error("The project's channel was not created.")
				}
				const outside = { ...own, id: "inc_00000000000000000000beef" }
				fake.channels.set(outside.id, outside)
				yield* files.remove("agents/support.md")
				yield* files.remove("environments/cloud.yaml")
				yield* files.remove("channels/support.yaml")
				const pages: Array<string | null> = []
				list = (request) => {
					const url = new URL(request.url)
					if (url.pathname !== "/v1/inbound_channels") {
						return undefined
					}
					const page = url.searchParams.get("page")
					pages.push(page)
					return Response.json(
						page === null
							? { data: [own], next_page: own.id }
							: { data: [outside], next_page: null },
					)
				}
				const agent = "./agents/support.md"
				const environment = "./environments/cloud.yaml"
				const planned = yield* apply(["--prune", "--dry-run"])
				for (const file of [agent, environment]) {
					expect(row(planned, file)).toMatchObject({
						action: "blocked",
						reason: expect.stringContaining(`Channels ${outside.id} use it`),
					})
				}
				expect(row(planned, "./channels/support.yaml")).toMatchObject({ action: "revoke" })
				expect(pages).toEqual([null, own.id])

				const refuse = (capabilities: ReadonlyArray<string>) => (request: Request) => {
					const { pathname } = new URL(request.url)
					return pathname === "/v1/inbound_channels"
						? errorEnvelope("permission_error", "This key cannot read channels.", 403)
						: pathname === "/v1/capabilities"
							? Response.json({ type: "capabilities", capabilities, limits: {}, revision: null })
							: undefined
				}
				list = refuse(["channels"])
				const unread = yield* apply(["--prune", "--dry-run"])
				for (const file of [agent, environment]) {
					expect(row(unread, file)).toMatchObject({
						action: "blocked",
						reason: expect.stringMatching(
							/channels could not be read.*This key cannot read channels/u,
						),
					})
				}
				list = refuse([])
				const without = yield* apply(["--prune", "--dry-run"])
				for (const file of [agent, environment]) {
					expect(row(without, file)).toMatchObject({ action: "archive" })
				}
			}).pipe(Effect.provide(layer)),
		),
	)

	it.live("keeps the subagents of an agent that stays, also of one outside the project", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fake = fakeChannels()
				const files = yield* project
				let readable = true
				const run = (args: ReadonlyArray<string>) =>
					cli.run(args, {
						fileSystem: NodeFileSystem.layer,
						env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
						interceptFetch: async (next, request) => {
							const { pathname } = new URL(request.url)
							return pathname === "/v1/agents" && request.method === "GET" && !readable
								? errorEnvelope("permission_error", "This key cannot read agents.", 403)
								: await fake.intercept(next, request)
						},
					})
				const apply = (args: ReadonlyArray<string>) =>
					run(["apply", "--lock-file", files.lockFile, ...args, files.root])
				yield* files.remove("channels/support.yaml")
				yield* files.write(
					"agents/helper.md",
					"---\nname: Helper\nmodel: gpt-6.2-sol\n---\nHelp.\n",
				)
				yield* files.write(
					"agents/support.md",
					"---\nname: Support\nmodel: gpt-6.2-sol\nsubagents:\n  agents:\n    - agent_id: ./helper.md\n---\nAnswer.\n",
				)
				const support = row(yield* apply(["--yes"]), "./agents/support.md")
				yield* files.remove("agents/helper.md")
				yield* files.remove("agents/support.md")
				expect(row(yield* apply(["--prune", "--dry-run"]), "./agents/helper.md")).toMatchObject({
					action: "archive",
				})
				const created = yield* run([
					"agents",
					"create",
					"--name",
					"Outside",
					"--model",
					"gpt-6.2-sol",
					"--subagents",
					JSON.stringify({ agents: [{ agent_id: support?.id }] }),
				])
				expect(created.exitCode, created.stderr).toBe(0)
				const outside = (JSON.parse(created.stdout) as { readonly id: string }).id
				const planned = yield* apply(["--prune", "--dry-run"])
				expect(row(planned, "./agents/support.md")).toMatchObject({
					action: "blocked",
					reason: expect.stringContaining(`Agents ${outside} use it as a subagent`),
				})
				expect(row(planned, "./agents/helper.md")).toMatchObject({
					action: "blocked",
					reason: expect.stringContaining("Agents ./agents/support.md use it as a subagent"),
				})
				expect(row(planned, "./environments/cloud.yaml")).toMatchObject({ action: "unchanged" })
				readable = false
				expect(row(yield* apply(["--prune", "--dry-run"]), "./agents/support.md")).toMatchObject({
					action: "blocked",
					reason: expect.stringMatching(/agents could not be read.*This key cannot read agents/u),
				})
			}).pipe(Effect.provide(layer)),
		),
	)

	it.live("names the sender links a replaced channel loses", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fake = fakeChannels()
				const files = yield* project
				const plan = (args: ReadonlyArray<string>) =>
					cli.run(["apply", "--lock-file", files.lockFile, ...args, files.root], {
						fileSystem: NodeFileSystem.layer,
						env: env({ TELEGRAM_BOT_TOKEN: TOKEN, OTHER_TOKEN: TOKEN }),
						interceptFetch: fake.intercept,
					})
				const file = "./channels/support.yaml"
				const id = row(yield* plan(["--yes"]), file)?.id ?? ""
				const rotate = ["--rotate-secrets", "--dry-run"]
				expect(row(yield* plan(rotate), file)?.reason).toContain("mounted resources")
				expect(row(yield* plan(rotate), file)?.reason).toContain(
					"Its open pairing codes stop working.",
				)
				fake.senders.set(id, ["42", "43"])
				expect(row(yield* plan(rotate), file)?.reason).toContain(
					"Its 2 linked senders lose their link and its open pairing codes stop working.",
				)
				fake.edit(id, { has_session_inputs: true })
				expect(row(yield* plan(["--dry-run"]), file)?.action).toBe("unchanged")
				expect(row(yield* plan(rotate), file)?.action).toBe("blocked")
				fake.edit(id, { has_session_inputs: false })
				expect(row(yield* plan(rotate), file)?.action).toBe("create")
				expect(row(yield* plan(rotate), file)?.reason).not.toContain("mounted resources")
				yield* files.write(
					"channels/support.yaml",
					"channel: telegram\nagent: ../agents/support.md\ntoken_env: OTHER_TOKEN\n",
				)
				expect(row(yield* plan(["--dry-run"]), file)?.reason).toContain("Its 2 linked senders")
				fake.edit(id, { has_session_inputs: true })
				const before = yield* files.lock
				const posts = fake.calls("POST", /./u).length
				for (const flags of [[], ["--rotate-secrets", "--force"]]) {
					const preview = row(yield* plan(["--dry-run", ...flags]), file)
					expect(preview?.action).toBe("blocked")
					expect(preview?.reason).toContain("mounted resources")
					const refused = yield* plan(["--yes", ...flags])
					expect(refused.exitCode).toBe(USAGE_EXIT_CODE)
					expectNoSecrets(refused.stdout, refused.stderr)
				}
				expect(fake.calls("DELETE", /./u)).toHaveLength(0)
				expect(fake.calls("POST", /./u)).toHaveLength(posts)
				expect(yield* files.lock).toBe(before)
			}).pipe(Effect.provide(layer)),
		),
	)

	it.live("names the unset environment variable and changes nothing", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fake = fakeChannels()
				const files = yield* project
				const options = {
					fileSystem: NodeFileSystem.layer,
					env: env(),
					interceptFetch: fake.intercept,
				}
				const preview = yield* cli.run(
					["apply", "--lock-file", files.lockFile, "--dry-run", files.root],
					options,
				)
				expect(row(preview, "./channels/support.yaml")).toMatchObject({
					action: "blocked",
					reason: expect.stringContaining("TELEGRAM_BOT_TOKEN (token_env) is not set"),
				})
				const result = yield* cli.run(
					["apply", "--lock-file", files.lockFile, "--yes", files.root],
					options,
				)
				expect(result.exitCode).toBe(USAGE_EXIT_CODE)
				expect(result.stderr).toContain("TELEGRAM_BOT_TOKEN (token_env) is not set")
				expect(fake.calls("POST", /./u)).toEqual([])
			}).pipe(Effect.provide(layer)),
		),
	)

	it.live("refuses a token written in the file, an unknown channel and a missing agent file", () =>
		Effect.scoped(
			Effect.gen(function* () {
				const cli = yield* makeTestServer()
				const fake = fakeChannels()
				const files = yield* project
				const preview = () =>
					cli.run(["apply", "--lock-file", files.lockFile, "--dry-run", files.root], {
						fileSystem: NodeFileSystem.layer,
						env: env({ TELEGRAM_BOT_TOKEN: TOKEN }),
						interceptFetch: fake.intercept,
					})

				yield* files.write(
					"channels/support.yaml",
					`channel: telegram\nagent: ../agents/support.md\ntoken: "${TOKEN}"\n`,
				)
				const inline = yield* preview()
				expect(inline.exitCode).toBe(USAGE_EXIT_CODE)
				expect(inline.stderr).toContain("token_env")
				expectNoSecrets(inline.stdout, inline.stderr)

				yield* files.write(
					"channels/support.yaml",
					"channel: carrier-pigeon\nagent: ../agents/support.md\ntoken_env: TELEGRAM_BOT_TOKEN\n",
				)
				expect(row(yield* preview(), "./channels/support.yaml")).toMatchObject({
					action: "blocked",
					reason: expect.stringContaining("carrier-pigeon is not a catalog channel"),
				})

				yield* files.write(
					"channels/support.yaml",
					"channel: telegram\nagent: ../agents/sales.md\ntoken_env: TELEGRAM_BOT_TOKEN\n",
				)
				const missing = yield* preview()
				expect(missing.exitCode).toBe(USAGE_EXIT_CODE)
				expect(missing.stderr).toContain(
					"agent must reference an existing agent file inside the project (../agents/sales.md)",
				)

				yield* files.write("environments/staging.yaml", "name: Staging\n")
				yield* files.write(
					"channels/support.yaml",
					"channel: telegram\nagent: ../agents/support.md\ntoken_env: TELEGRAM_BOT_TOKEN\n",
				)
				const ambiguous = yield* preview()
				expect(ambiguous.exitCode).toBe(USAGE_EXIT_CODE)
				expect(ambiguous.stderr).toContain(
					"The project has 2 environments (./environments/cloud.yaml, ./environments/staging.yaml), counting those its lockfile tracks",
				)
			}).pipe(Effect.provide(layer)),
		),
	)
})
