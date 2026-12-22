import { execFileSync } from "node:child_process"
import { mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { startToolPauseFixture, toolPauseExample } from "./ToolPauseFixture.ts"
import { AUTH_HEADERS, REPO_ROOT, userMessage, parseResponseJson } from "./WorkerdStack.ts"

const git = (...args: ReadonlyArray<string>) =>
	execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" }).trim()
const path = (root: string, name: string) => JSON.stringify(join(root, "apps/api", name + ".ts"))
const stableTag = /^v\d+\.\d+\.\d+$/u

it(
	"recovers the same pending turn and settlement across both Worker version pairings",
	{ tags: ["acceptance"], timeout: 840_000 },
	async ({ signal }) => {
		const previousTag =
			process.env["CHECKFU_UPGRADE_FROM_TAG"] ||
			git("tag", "--merged", "HEAD^", "--sort=-version:refname")
				.split("\n")
				.find((tag) => stableTag.test(tag))
		if (!previousTag || !stableTag.test(previousTag)) {
			throw new Error("Expected a previous stable release tag.")
		}
		const previous = git("rev-parse", `refs/tags/${previousTag}^{commit}`)
		const candidate = git("rev-parse", "HEAD")
		expect(candidate).not.toBe(previous)
		const folder = await mkdtemp(join(tmpdir(), "worker-skew-"))
		const released = join(folder, "released")
		try {
			git("worktree", "add", "--detach", released, previous)
			execFileSync("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], {
				cwd: released,
				stdio: "inherit",
			})
			// Alchemy plans both stacks in one process. Share matching third-party runtimes so
			// Effect's Redacted registry can read configuration across the two revisions.
			const store = "node_modules/.bun"
			const installed = new Set(await readdir(join(REPO_ROOT, store)))
			for (const name of await readdir(join(released, store))) {
				if (!/^(?:effect|alchemy|@alchemy\.run\+cloudflare)@/u.test(name)) {
					continue
				}
				if (!installed.has(name)) {
					throw new Error("Incompatible planning dependency: " + name)
				}
				const target = join(released, store, name)
				await rename(target, join(folder, name))
				await symlink(join(REPO_ROOT, store, name), target, "dir")
			}
			const pairing = async (oldHost: boolean) => {
				const api = oldHost ? REPO_ROOT : released
				const host = oldHost ? released : REPO_ROOT
				const roles = {
					api: git("-C", api, "rev-parse", "HEAD"),
					sessionHost: git("-C", host, "rev-parse", "HEAD"),
					tenant: git("-C", host, "rev-parse", "HEAD"),
				}
				expect(roles).toEqual({
					api: oldHost ? candidate : previous,
					sessionHost: oldHost ? previous : candidate,
					tenant: oldHost ? previous : candidate,
				})
				const config = join(folder, oldHost ? "OldHost.stack.ts" : "OldApi.stack.ts")
				await writeFile(
					config,
					`
    import * as Cloudflare from ${JSON.stringify(import.meta.resolve("@alchemy.run/cloudflare"))}
    import * as Alchemy from ${JSON.stringify(import.meta.resolve("alchemy"))}
    import * as Effect from ${JSON.stringify(import.meta.resolve("effect/Effect"))}
    import ApiLive from ${path(api, "src/ApiWorker")}
    import HostLive from ${path(host, "src/Harness/SessionHostWorker")}
    import TenantLive from ${path(host, "src/Tenant/TenantWorker")}
    import RepoLive from ${path(api, "src/Repo/RepoWorker")}
    import ProbeLive,{MixedProbe} from ${path(REPO_ROOT, "test/workerd/MixedVersionProbe")}
    export default Alchemy.Stack("MixedVersions",{providers:Cloudflare.providers(),state:Alchemy.localState()},Effect.gen(function*(){
     if(!(yield* Alchemy.AlchemyContext).dev)return yield* Effect.die(new Error("Local test only"))
     const probe=yield* MixedProbe
     return {url:probe.url}
    }).pipe(Effect.provide([ProbeLive,HostLive,TenantLive,ApiLive,RepoLive])))
   `,
				)
				return { config, roles }
			}
			const oldHost = await pairing(true)
			const oldApi = await pairing(false)
			const completed = new Set<string>()
			for (const [first, second] of [
				[oldHost, oldApi],
				[oldApi, oldHost],
			] as const) {
				const fixture = await startToolPauseFixture(signal, first.config)
				try {
					process.stdout.write(`Mixed Worker revisions ${JSON.stringify(first.roles)}\n`)
					const { id } = await fixture.createSession()
					const probe = async (action: string) => {
						const root = fixture.probeAddress()
						if (!root) {
							throw new Error("The mixed Worker probe did not start.")
						}
						const response = await fetch(`${root}/${action}?session=${id}`, {
							method: "POST",
							headers: AUTH_HEADERS,
							signal,
						})
						expect(response.status).toBe(200)
						return parseResponseJson<{ readonly pending?: number }>(
							"POST",
							action,
							response.status,
							await response.text(),
						)
					}
					const send = async (event: unknown) => {
						const response = await fixture.apiFetch(`/v1/sessions/${id}/events`, {
							method: "POST",
							body: { events: [event] },
						})
						expect(response.status).toBe(200)
						await response.body?.cancel()
					}
					await send(userMessage(toolPauseExample.task))
					await expect.poll(() => fixture.calls.length, { timeout: 45_000 }).toBe(1)
					const request_id = "req_mixed_" + id
					expect(await probe("admit")).toEqual({ request_id, admitted: true, turn: 1 })
					fixture.requestTool()
					const events = () => fixture.listAllEvents(id)
					await expect
						.poll(
							async () =>
								(await events()).find((event) => event.stop_reason?.type === "requires_action"),
							{ timeout: 30_000 },
						)
						.toBeDefined()
					const tool = (await events()).find((event) => event.type === "agent.custom_tool_use")
					if (!tool?.tool_use_id) {
						throw new Error("The turn did not pause for its tool result.")
					}
					expect(await probe("updating")).toEqual({ request_id, updating: true })
					// Let the pause and provider accounting finish. Otherwise their already-due
					// alarm can drain the new settlement before the process is killed.
					await expect
						.poll(() => probe("status"), { timeout: 30_000 })
						.toMatchObject({ request_id, pending: 0, entries: [] })
					expect(await probe("settle")).toMatchObject({ request_id, pending: 1, entries: [] })
					await fixture.restart(second.config)
					process.stdout.write(`Restarted Worker revisions ${JSON.stringify(second.roles)}\n`)
					await expect
						.poll(() => probe("status"), { timeout: 90_000 })
						.toMatchObject({
							request_id,
							pending: 0,
							entries: [{ id: request_id, total_tokens: 15 }],
						})
					fixture.finishReply()
					await send({
						type: "user.custom_tool_result",
						custom_tool_use_id: tool.tool_use_id,
						content: [{ type: "text", text: toolPauseExample.result }],
					})
					await expect
						.poll(async () => (await events()).filter((event) => event.type === "agent.message"), {
							timeout: 45_000,
						})
						.toMatchObject([{ content: [{ text: toolPauseExample.reply }] }])
					const history = await events()
					expect(history.filter((event) => event.type === "user.custom_tool_result")).toMatchObject(
						[{ custom_tool_use_id: tool.tool_use_id }],
					)
					expect(history.filter((event) => event.type === "agent.custom_tool_use")).toMatchObject([
						{ id: tool.id },
					])
					expect(await probe("status")).toMatchObject({ entries: [{ id: request_id }] })
					completed.add(first.roles.api)
				} finally {
					await fixture.close()
				}
			}
			expect(completed).toEqual(new Set([previous, candidate]))
		} finally {
			try {
				git("worktree", "remove", "--force", released)
			} finally {
				await rm(folder, { recursive: true, force: true })
			}
		}
	},
)
