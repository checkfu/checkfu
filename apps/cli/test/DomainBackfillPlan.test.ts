import { CloudflareEnvironment } from "@alchemy.run/cloudflare/CloudflareEnvironment"
import { Backfill, BackfillProvider } from "@alchemy.run/domain/Cloudflare/Backfill"
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Alchemy from "alchemy"
import * as Alchemist from "alchemy/Alchemist"
import * as Provider from "alchemy/Provider"
import { Resource } from "alchemy/Resource"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import { expect, it, vi } from "vitest"

type Worker = Resource<
	"BackfillRehearsal.Worker",
	{ revision: string },
	{ workerName: string; versionId: string }
>
const Worker = Resource<Worker>("BackfillRehearsal.Worker")

it("starts a changed backfill after its Worker and leaves a code-only update alone", async () => {
	const accountId = "00000000000000000000000000000000"
	const workflowName = "reading-index"
	const root = `/client/v4/accounts/${accountId}/workflows/${workflowName}/instances`
	const apiToken = Redacted.make("fixture-token")
	const api = Layer.mergeAll(
		fromApiToken({ apiToken, accountId }),
		Layer.succeed(
			CloudflareEnvironment,
			Effect.succeed({
				type: "apiToken",
				apiToken,
				accountId,
				source: { type: "env" },
			}),
		),
		FetchHttpClient.layer,
	)
	const state = Alchemy.inMemoryState()
	const started: Array<{ revision: string | null; targets: ReadonlyArray<string> }> = []
	let deployed: string | null = null
	const reply = (result: unknown) =>
		Response.json({ success: true, result, errors: [], messages: [] })
	const instant = "2026-12-03T00:00:00Z"
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init)
		const { hostname, pathname } = new URL(request.url)
		expect(hostname).toBe("api.cloudflare.com")
		if (pathname === root && request.method === "POST") {
			const body = (await request.json()) as {
				instance_id: string
				params: { targets: Array<string> }
			}
			started.push({ revision: deployed, targets: body.params.targets })
			return reply({
				id: body.instance_id,
				workflow_id: "workflow",
				version_id: "workflow-version",
				status: "queued",
			})
		}
		if (pathname.startsWith(`${root}/`) && request.method === "GET") {
			return reply({
				end: instant,
				error: { name: "", message: "" },
				output: "complete",
				params: {},
				queued: instant,
				rollback: { error: { name: "", message: "" }, outcome: "complete" },
				start: instant,
				status: "complete",
				step_count: 0,
				steps: [],
				success: true,
				trigger: { source: "api" },
				version_id: "workflow-version",
			})
		}
		throw new Error(`Unexpected Workflows request ${request.method} ${pathname}`)
	})

	const workerProvider = Provider.succeed(Worker, {
		stables: ["workerName"],
		read: ({ output }) => Effect.succeed(output),
		reconcile: ({ news }) =>
			Effect.gen(function* () {
				if (news.revision !== "baseline") {
					yield* Effect.sleep("150 millis")
				}
				if (news.revision === "failed-upload") {
					return yield* Effect.fail({
						_tag: "WorkerUploadDenied",
						message: "The fixture rejected the Worker upload",
					})
				}
				deployed = news.revision
				return { workerName: "reading-worker", versionId: news.revision }
			}),
		delete: () => Effect.void,
	})
	const deploy = (revision: string, generation: number, reverseTargets = false) =>
		Effect.scoped(
			Effect.gen(function* () {
				const stack = Alchemy.Stack(
					"BackfillRehearsal",
					{
						providers: Layer.merge(workerProvider, BackfillProvider().pipe(Layer.provide(api))),
						state,
					},
					Effect.gen(function* () {
						const worker = yield* Worker("ApiWorker", { revision })
						const targets = [`projection:Reading#${generation}`, `view:Catalog#${generation}`]
						yield* Backfill("DomainBackfillRun", {
							scriptName: worker.workerName,
							workerVersion: worker.versionId,
							workflowName,
							targets: reverseTargets ? targets.toReversed() : targets,
						})
						return worker
					}),
				)
				const plan = yield* Alchemist.plan({ stack, operation: "deploy", stage: "fixture" })
				const action = plan.resources.find(({ fqn }) => fqn === "DomainBackfillRun")?.action
				const applied = yield* Alchemist.apply(plan)
				return { revision: applied.versionId, action }
			}),
		)

	try {
		const snapshots = await Effect.runPromise(
			Effect.gen(function* () {
				const baseline = yield* deploy("baseline", 1)
				const upgrade = yield* deploy("new-projection", 2)
				const codeOnly = yield* deploy("code-only", 2, true)
				const refused = yield* Effect.exit(deploy("failed-upload", 3))
				return { baseline, upgrade, codeOnly, refused: refused._tag }
			}).pipe(
				Effect.provide(
					Layer.merge(api, Alchemist.layer().pipe(Layer.provideMerge(NodeServices.layer))),
				),
			),
		)
		expect(started).toEqual([
			{ revision: "baseline", targets: ["projection:Reading#1", "view:Catalog#1"] },
			{ revision: "new-projection", targets: ["projection:Reading#2", "view:Catalog#2"] },
		])
		expect(snapshots).toEqual({
			baseline: { revision: "baseline", action: "create" },
			upgrade: { revision: "new-projection", action: "update" },
			codeOnly: { revision: "code-only", action: "noop" },
			refused: "Failure",
		})
	} finally {
		vi.unstubAllGlobals()
	}
})
