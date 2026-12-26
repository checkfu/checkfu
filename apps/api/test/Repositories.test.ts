import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { createMachineEgress } from "../src/Workspace/MachineEgress.ts"
import {
	cloneCommand,
	cloneDepthOf,
	enforceRepositoryAccess,
	isReadOnlyGraphqlBody,
	keepClone,
	outputOf,
	ownTokenRepository,
	REPOSITORY_GH_TOKEN_PLACEHOLDER,
	REPOSITORY_TOKEN_MISSING,
	repositoryEnvironment,
	withRepositoryCredentials,
} from "../src/Workspace/Repositories.ts"

const TOKEN = "ghp_repo_secret_123"

describe("GitHub API credentials, PR creation, and GraphQL read_only enforcement", () => {
	const makeEgress = (
		mounts: ReadonlyArray<{
			readonly id: string
			readonly url: string
			readonly access: "read_only" | "read_write"
			readonly requires_token?: true
		}>,
		tokens: Readonly<Record<string, string>>,
		apiBaseUrl: string | null = null,
	) => {
		const calls: Array<{
			readonly method: string
			readonly url: string
			readonly authorization: string | null
			readonly body: string
		}> = []
		const hasToken = (id: string) => tokens[id] !== undefined
		const egress = createMachineEgress({
			allowedHosts: () => null,
			fetch: enforceRepositoryAccess({
				repositories: () => mounts,
				hasToken,
				fetch: withRepositoryCredentials({
					repositories: () => mounts,
					token: (id) => tokens[id],
					baseUrl: null,
					apiBaseUrl,
					fetch: async (request) => {
						calls.push({
							method: request.method,
							url: request.url,
							authorization: request.headers.get("authorization"),
							body:
								request.method === "GET" || request.method === "HEAD" ? "" : await request.text(),
						})
						return new Response(JSON.stringify({ ok: true }), {
							status: 200,
							headers: { "content-type": "application/json" },
						})
					},
				}),
			}),
		})
		return { calls, egress }
	}

	it("reads the token's account but never changes it, even for a read-write mount", async () => {
		const { calls, egress } = makeEgress(
			[{ id: "sesrsc_api", url: "https://github.com/acme/api", access: "read_write" }],
			{ sesrsc_api: TOKEN },
		)
		const user = "https://api.github.com/user"
		expect((await egress(new Request(user))).status).toBe(200)
		const change = new Request(user, { method: "PATCH", body: JSON.stringify({ bio: "changed" }) })
		expect((await egress(change)).status).toBe(403)
		expect(calls.map(({ method }) => method)).toEqual(["GET"])
	})

	it("attaches Bearer token for api.github.com PR creation and rewrites apiBaseUrl", async () => {
		const { calls, egress } = makeEgress(
			[{ id: "sesrsc_api", url: "https://github.com/acme/api", access: "read_write" }],
			{ sesrsc_api: TOKEN },
			"http://127.0.0.1:9999",
		)
		const prResponse = await egress(
			new Request("https://api.github.com/repos/Acme/API/pulls", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${REPOSITORY_GH_TOKEN_PLACEHOLDER}`,
				},
				body: JSON.stringify({ title: "Fix bug", head: "fix", base: "main" }),
			}),
		)
		expect(prResponse.status).toBe(200)

		const gqlMutation = await egress(
			new Request("https://api.github.com/graphql", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					query: 'mutation { createPullRequest(input: { title: "Fix" }) { pullRequest { url } } }',
				}),
			}),
		)
		expect(gqlMutation.status).toBe(200)

		// Unmounted repo receives no token and is not rewritten.
		await egress(new Request("https://api.github.com/repos/other/repo/pulls"))

		expect(calls).toEqual([
			{
				method: "POST",
				url: "http://127.0.0.1:9999/repos/Acme/API/pulls",
				authorization: `Bearer ${TOKEN}`,
				body: JSON.stringify({ title: "Fix bug", head: "fix", base: "main" }),
			},
			{
				method: "POST",
				url: "http://127.0.0.1:9999/graphql",
				authorization: `Bearer ${TOKEN}`,
				body: JSON.stringify({
					query: 'mutation { createPullRequest(input: { title: "Fix" }) { pullRequest { url } } }',
				}),
			},
			{
				method: "GET",
				url: "https://api.github.com/repos/other/repo/pulls",
				authorization: null,
				body: "",
			},
		])
	})

	it("allows REST reads and GraphQL queries on read_only mounts while refusing REST writes and GraphQL mutations/subscriptions", async () => {
		const { calls, egress } = makeEgress(
			[{ id: "sesrsc_ro", url: "https://github.com/acme/api", access: "read_only" }],
			{ sesrsc_ro: TOKEN },
		)

		// REST GET allowed
		expect((await egress(new Request("https://api.github.com/repos/acme/api/pulls"))).status).toBe(
			200,
		)
		// REST POST/PATCH/DELETE refused
		for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
			const res = await egress(
				new Request("https://api.github.com/repos/acme/api/pulls", {
					method,
					...(method === "DELETE" ? {} : { body: "{}" }),
				}),
			)
			expect(res.status, method).toBe(403)
		}

		// GraphQL query (e.g. `gh pr view`) allowed, including fragments and block strings mentioning "mutation"
		const queryBody = JSON.stringify({
			query: `
				fragment PrFields on PullRequest { title body }
				query PullRequestView($note: String = """mutation createPullRequest""") {
					repository(owner: "acme", name: "api") {
						pullRequest(number: 1) { ...PrFields }
					}
				}
			`,
		})
		const okQuery = await egress(
			new Request("https://api.github.com/graphql", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: queryBody,
			}),
		)
		expect(okQuery.status).toBe(200)

		// Shorthand anonymous query and batched queries allowed
		const okBatch = await egress(
			new Request("https://api.github.com/graphql", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify([
					{ query: "{ viewer { login } }" },
					{ query: "query { rateLimit { remaining } }" },
				]),
			}),
		)
		expect(okBatch.status).toBe(200)

		// Mutations, subscriptions, mixed documents, batched mutations, malformed bodies all refused
		const forbiddenBodies = [
			JSON.stringify({ query: "mutation { createPullRequest(input: {}) { clientMutationId } }" }),
			JSON.stringify({ query: "subscription { pullRequestUpdated { id } }" }),
			JSON.stringify({
				query:
					"query Read { viewer { login } } mutation Write { addComment(input: {}) { clientMutationId } }",
			}),
			JSON.stringify([
				{ query: "query { viewer { login } }" },
				{ query: "mutation { closeIssue(input: {}) { clientMutationId } }" },
			]),
			JSON.stringify({ query: "fragment OnlyFragment on User { login }" }),
			JSON.stringify({ query: "type Injected { id: ID }" }),
			JSON.stringify({ query: "query { broken(" }),
			JSON.stringify({}),
			JSON.stringify([]),
			"not json at all",
			"",
		]
		for (const body of forbiddenBodies) {
			const res = await egress(
				new Request("https://api.github.com/graphql", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body,
				}),
			)
			expect(res.status, body).toBe(403)
		}

		expect(calls).toHaveLength(3)
		expect(calls.every((call) => call.authorization === `Bearer ${TOKEN}`)).toBe(true)
	})

	it.each([
		"https://api.github.com/repos/acme/api/pulls",
		"https://api.github.com/repos/Acme/API/pulls",
		"https://api.github.com/REPOS/acme/api/pulls",
		"https://api.github.com/repos/acme/a%70i/pulls",
		"https://api.github.com/%72epos/acme/api/pulls",
		"https://api.github.com/repos/acme%2Fapi/pulls",
		"https://api.github.com//repos/acme/api/pulls",
		"https://api.github.com/repos//acme//api/pulls",
		"https://api.github.com/repos/acme/api/",
		"https://api.github.com/repos/acme/api.git/pulls",
		"https://api.github.com/repositories/123/pulls",
		"https://api.github.com//Repositories/123/pulls",
		"https://api.github.com/repos/x%2F../acme/api/pulls",
		"https://api.github.com/repos/acme/api%ff/pulls",
		"https://api.github.com/agents/repos/acme/api/tasks",
		"https://api.github.com/teams/7/repos/acme/api",
		"https://uploads.github.com/repos/acme/api/releases/1/assets?name=a.zip",
		"https://uploads.github.com/repositories/123/releases/1/assets?name=a.zip",
		"https://github.com//acme/api/git-receive-pack",
		"https://github.com/acme//api.git/git-receive-pack",
		"https://github.com/acme/a%70i/git-receive-pack",
		"https://github.com/acme/api%2Egit/git-receive-pack",
		"https://github.com/acme/api.wiki.git/git-receive-pack",
		"https://api.github.com/orgs/acme/teams/core/repos/acme/api",
		"https://api.github.com/orgs/repos/teams/core/repos/acme/api",
		"https://api.github.com./repos/acme/api/pulls",
		"https://uploads.github.com./repos/acme/api/releases/1/assets?name=a.zip",
		"https://github.com./acme/api/git-receive-pack",
	])("refuses a write to a read_only repository at %s", async (url) => {
		const { calls, egress } = makeEgress(
			[
				{ id: "sesrsc_rw", url: "https://github.com/acme/web", access: "read_write" },
				{ id: "sesrsc_ro", url: "https://github.com/acme/api", access: "read_only" },
			],
			{},
		)
		for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
			const answer = await egress(new Request(url, { method, body: "{}" }))
			expect(answer.status, method).toBe(403)
		}
		expect(calls).toEqual([])
	})

	it.each([
		["GET", "https://api.github.com/repositories/123/pulls"],
		["GET", "https://api.github.com//repos/acme/api/pulls"],
		["HEAD", "https://api.github.com/repos/acme/a%70i"],
		["GET", "https://github.com//acme/api/info/refs?service=git-upload-pack"],
		["POST", "https://github.com//acme/api/git-upload-pack"],
		["POST", "https://github.com/acme/api.wiki.git/git-upload-pack"],
		["POST", "https://api.github.com/gists"],
		["POST", "https://api.github.com/user/repos"],
		["POST", "https://api.github.com/orgs/acme/repos"],
		["POST", "https://api.github.com/repos/acme/web/pulls"],
		["POST", "https://api.github.com/repos/acme/api-internal/pulls"],
		["POST", "https://uploads.github.com/repos/acme/web/releases/1/assets?name=a.zip"],
		["PUT", "https://api.github.com/repos/other/x/contents/repos/acme/api/file"],
		["POST", "https://github.com./acme/api/git-upload-pack"],
		["POST", "https://github.com/acme/web.git/git-receive-pack"],
		["POST", "https://github.com/other/api/git-receive-pack"],
		["POST", "https://git.example/acme/api/git-receive-pack"],
	])("passes on %s %s beside a read_only repository", async (method, url) => {
		const { calls, egress } = makeEgress(
			[
				{ id: "sesrsc_rw", url: "https://github.com/acme/web", access: "read_write" },
				{ id: "sesrsc_ro", url: "https://github.com/acme/api", access: "read_only" },
			],
			{ sesrsc_ro: TOKEN },
		)
		const request = new Request(url, { method, ...(method === "POST" ? { body: "{}" } : {}) })
		expect((await egress(request)).status).toBe(200)
		expect(calls.map((call) => call.url)).toEqual([url])
	})

	it("passes on a write by repository number when every mount is read_write", async () => {
		const { calls, egress } = makeEgress(
			[{ id: "sesrsc_rw", url: "https://github.com/acme/web", access: "read_write" }],
			{},
		)
		const url = "https://api.github.com/repositories/123/pulls"
		expect((await egress(new Request(url, { method: "POST", body: "{}" }))).status).toBe(200)
		expect(calls).toHaveLength(1)
	})

	it.each([
		"https://api.github.com/graphql/",
		"https://api.github.com//GraphQL",
		"https://api.github.com./graphql",
	])("lets a read_only mount send queries and no mutations to %s", async (url) => {
		const { egress } = makeEgress(
			[{ id: "sesrsc_ro", url: "https://github.com/acme/api", access: "read_only" }],
			{},
		)
		const send = async (query: string) =>
			(await egress(new Request(url, { method: "POST", body: JSON.stringify({ query }) }))).status
		expect(await send("query { viewer { login } }")).toBe(200)
		expect(await send("mutation { closeIssue(input: {}) { clientMutationId } }")).toBe(403)
	})

	it("does not attach an ambiguous token to /graphql when two mounted repos have different tokens", async () => {
		const mounts = [
			{ id: "sesrsc_a", url: "https://github.com/acme/a", access: "read_write" as const },
			{ id: "sesrsc_b", url: "https://github.com/acme/b", access: "read_write" as const },
		]
		const tokens = { sesrsc_a: "ghp_a", sesrsc_b: "ghp_b" }
		const { calls, egress } = makeEgress(mounts, tokens)

		await egress(
			new Request("https://api.github.com/graphql", {
				method: "POST",
				body: JSON.stringify({ query: "{ viewer { login } }" }),
			}),
		)
		await egress(new Request("https://api.github.com/repos/acme/b/pulls"))

		expect(calls[0]?.authorization).toBeNull()
		expect(calls[1]?.authorization).toBe("Bearer ghp_b")
		expect(
			ownTokenRepository(
				() => mounts,
				(id) => tokens[id as keyof typeof tokens] !== undefined,
			)(new Request("https://api.github.com/graphql", { method: "POST" })),
		).toBe(false)
	})

	it("sets placeholder GH_TOKEN when a mounted repo has a token without overriding vault GH_TOKEN", () => {
		const repo = {
			id: "sesrsc_api",
			url: "https://github.com/acme/api",
			access: "read_write" as const,
		}
		expect(repositoryEnvironment([repo], (id) => id === "sesrsc_api", {})).toEqual({
			GH_TOKEN: REPOSITORY_GH_TOKEN_PLACEHOLDER,
		})
		expect(repositoryEnvironment([repo], () => false, {})).toEqual({})
		expect(
			repositoryEnvironment([repo], (id) => id === "sesrsc_api", {
				GH_TOKEN: "checkfu-credential-vcrd_vault",
			}),
		).toEqual({
			GH_TOKEN: "checkfu-credential-vcrd_vault",
		})
	})

	it("rejects oversized GraphQL payloads", async () => {
		const oversized = new TextEncoder().encode(
			JSON.stringify({ query: `{ viewer { ${"a".repeat(300 * 1024)} } }` }),
		)
		expect(await isReadOnlyGraphqlBody(oversized)).toBe(false)
	})

	it("preserves redirect manual and caps streamed GraphQL bodies before buffering past 256 KiB", async () => {
		const mounts = [
			{ id: "sesrsc_ro", url: "https://github.com/acme/api", access: "read_only" as const },
		]
		const captured: Array<Request> = []
		const egress = createMachineEgress({
			allowedHosts: () => null,
			fetch: enforceRepositoryAccess({
				repositories: () => mounts,
				hasToken: (id) => id === "sesrsc_ro",
				fetch: withRepositoryCredentials({
					repositories: () => mounts,
					token: (id) => (id === "sesrsc_ro" ? TOKEN : undefined),
					baseUrl: null,
					fetch: async (request) => {
						captured.push(request)
						return new Response(JSON.stringify({ ok: true }), { status: 200 })
					},
				}),
			}),
		})

		const ok = await egress(
			new Request("https://api.github.com/graphql", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ query: "{ viewer { login } }" }),
			}),
		)
		expect(ok.status).toBe(200)
		expect(captured[0]?.redirect).toBe("manual")

		const chunk = new Uint8Array(16 * 1024).fill(0x61)
		let pulledBytes = 0
		let cancelled = false
		let remaining = 64
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (remaining-- <= 0) {
					controller.close()
					return
				}
				pulledBytes += chunk.byteLength
				controller.enqueue(chunk)
			},
			cancel() {
				cancelled = true
			},
		})
		const oversized = await egress(
			new Request("https://api.github.com/graphql", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: stream,
				duplex: "half",
			} as RequestInit),
		)
		expect(oversized.status).toBe(413)
		expect(cancelled).toBe(true)
		expect(pulledBytes).toBeLessThanOrEqual(256 * 1024 + 32 * 1024)
		let headerPulled = 0
		let headerRemaining = 32
		const fastReject = await egress(
			new Request("https://api.github.com/graphql", {
				method: "POST",
				headers: { "content-type": "application/json", "content-length": String(512 * 1024) },
				body: new ReadableStream<Uint8Array>({
					pull(c) {
						if (headerRemaining-- <= 0) {
							c.close()
							return
						}
						headerPulled += 1
						c.enqueue(chunk)
					},
				}),
				duplex: "half",
			} as RequestInit),
		)
		expect(fastReject.status).toBe(413)
		expect(headerPulled * chunk.byteLength).toBeLessThan(256 * 1024)
		expect(captured).toHaveLength(1)
	})

	it("supports default shallow depth 1, custom depth N, and full clone depth", () => {
		const mount = {
			id: "sesrsc_repo",
			url: "https://github.com/acme/api",
			mount_path: "/workspace/api",
			checkout: { type: "branch" as const, name: "main" },
			access: "read_only" as const,
		}
		expect(cloneCommand(mount).at(-1)).toBe("1")
		expect(cloneCommand(mount, { depth: 50 }).at(-1)).toBe("50")
		expect(cloneCommand(mount, { depth: "full" }).at(-1)).toBe("full")
		expect(cloneCommand(mount, { depth: null }).at(-1)).toBe("full")
		expect(() => cloneCommand(mount, { depth: 0 })).toThrow(/Invalid git clone depth/)
		expect(() => cloneCommand(mount, { depth: -3 })).toThrow(RangeError)
		expect(() => cloneCommand(mount, { depth: 1.5 })).toThrow(RangeError)
		// A resource's depth: omitted keeps one commit, 0 is the whole history.
		expect(cloneCommand(mount, { depth: cloneDepthOf(undefined) }).at(-1)).toBe("1")
		expect(cloneCommand(mount, { depth: cloneDepthOf(0) }).at(-1)).toBe("full")
		expect(cloneCommand(mount, { depth: cloneDepthOf(25) }).at(-1)).toBe("25")
	})
})

describe("a repository token the git host refuses", () => {
	it("reaches git as a message naming the refused token and how to replace it", async () => {
		const mount = {
			id: "sesrsc_expired",
			url: "https://github.com/octocat/Hello-World",
			access: "read_only" as const,
		}
		const sent: Array<string | null> = []
		const proxy = withRepositoryCredentials({
			repositories: () => [mount],
			token: () => TOKEN,
			baseUrl: null,
			fetch: (request) => {
				sent.push(request.headers.get("authorization"))
				return Promise.resolve(
					new Response("Invalid username or token.\n", {
						status: 401,
						headers: { "www-authenticate": 'Basic realm="GitHub"' },
					}),
				)
			},
		})
		const server = createServer((incoming, outgoing) => {
			void proxy(
				new Request(`https://github.com${incoming.url ?? "/"}`, {
					method: incoming.method ?? "GET",
				}),
			).then(async (response) => {
				outgoing.writeHead(response.status, Object.fromEntries(response.headers))
				outgoing.end(await response.text())
			})
		})
		await new Promise<void>((listening) => {
			server.listen(0, "127.0.0.1", listening)
		})
		const { port } = server.address() as AddressInfo
		const directory = await mkdtemp(join(tmpdir(), "refused-token-"))
		try {
			const failure = await promisify(execFile)(
				"git",
				[
					"clone",
					"-q",
					`http://127.0.0.1:${port}/octocat/Hello-World.git`,
					join(directory, "repo"),
				],
				{ env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" } },
			).then(
				() => undefined,
				(error: unknown) => error as { readonly stderr: string },
			)
			expect(failure?.stderr).toContain(
				"GitHub refused the repository token for octocat/hello-world (401). Replace it with sessions.resources.update and run the turn again.",
			)
			expect(failure?.stderr).not.toContain("could not read Username")
			expect(sent).toEqual([`Basic ${btoa(`x-access-token:${TOKEN}`)}`])
		} finally {
			server.close()
			await rm(directory, { recursive: true, force: true })
		}
	})
})

describe("A clone in a session without its token", () => {
	const machine = {
		command: async ([file = "", ...args]: ReadonlyArray<string>) => {
			const { stdout } = await promisify(execFile)(file, args)
			return {
				content: [{ type: "text" as const, text: stdout.trimEnd() || "(no output)" }],
				isError: false,
			}
		},
	}

	it("is kept when it is there, and names the missing token when it is not", async () => {
		const directory = await mkdtemp(join(tmpdir(), "checkfu-clone-"))
		try {
			const mount = { mount_path: directory }
			const missing = await keepClone(machine, mount, undefined)
			expect(missing.isError).toBe(true)
			expect(outputOf(missing)).toBe(REPOSITORY_TOKEN_MISSING)
			await mkdir(join(directory, ".git"))
			expect((await keepClone(machine, mount, undefined)).isError).toBe(false)
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	})

	it("is reported with the machine's own error when the machine could not look", async () => {
		const stopped = {
			content: [{ type: "text" as const, text: "[Stopped after 30 seconds.]" }],
			isError: true,
		}
		const checked = await keepClone(
			{ command: () => Promise.resolve(stopped) },
			{ mount_path: "/workspace/api" },
			undefined,
		)
		expect(checked).toEqual(stopped)
	})
})
