import * as Cloudflare from "@alchemy.run/cloudflare"
import { SessionId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { makeAlternateTurns } from "@checkfu/cloudflare-harnesses/internal/Harness/AlternateTurns"
import { makeHarnessUsageReceipts } from "@checkfu/cloudflare-harnesses/internal/Harness/HarnessUsageReceipts"
import { interruptedTurn } from "@checkfu/cloudflare-harnesses/internal/Harness/HarnessTurn"
import { cancelOpenCodeOperation } from "@checkfu/cloudflare-harnesses/internal/Harness/OpenCodeToolPauses"
import { unknownRequest } from "@checkfu/cloudflare-harnesses/internal/Harness/ProviderUsageReceipts"
import type { HarnessTurnRequest } from "@checkfu/cloudflare-harnesses/internal/Harness/TurnContract"
import type { SettleUsageInput } from "@checkfu/cloudflare-harnesses/internal/Pi/ModelUsageCalls"

export const OpenCodeReceiptCase = Schema.Literals([
	"cold",
	"warm",
	"idle-close",
	"cold-catalog",
	"persistent-catalog",
])
const receiptKey = "checkfu/opencode/pending-model-receipt"
const recoveryJob = "checkfu-opencode-receipt-recovery"
const session = SessionId.make("sess_contract-opencode-receipt")
const request = {
	harness: "opencode",
	operationId: "turn:1",
	turn: 1,
	provider: "anthropic",
	modelId: "claude-sonnet-5-5",
	system: null,
	text: "Previously interrupted turn.",
	unpublishedOperationIds: [],
} as const satisfies HarnessTurnRequest

export class OpenCodeReceiptProbe extends Cloudflare.DurableObject<OpenCodeReceiptProbe>()(
	"OpenCodeReceiptProbe",
	Effect.map(Cloudflare.DurableObjectState, ({ raw }) =>
		Effect.promise(async () => {
			const { Lifecycle, LifecycleCapability } = await import("agents/lifecycle")
			const { ROOT_SESSION } = await import("agents/harness/opencode")
			const { openOpenCode } =
				await import("@checkfu/cloudflare-harnesses/internal/Harness/OpenCode")
			// Recreate the jobs left by a previous SDK invocation.
			class PriorOpenCodeJobs extends LifecycleCapability {
				constructor() {
					super("opencode-harness")
				}

				async closeWhenIdle(): Promise<void> {
					await this.lifecycle.jobs.push({
						id: "opencode-close",
						fn: "close",
						time: Date.now(),
						singleflight: true,
					})
				}

				async wakeSession(): Promise<void> {
					await this.lifecycle.jobs.push({
						id: `opencode-wake:${ROOT_SESSION}`,
						fn: "wake",
						payload: { session: ROOT_SESSION },
						time: Date.now() - 1000,
						singleflight: true,
						recoveryLoop: true,
					})
				}
			}
			const { storage } = raw
			const settlements: Array<{ readonly receipt: SettleUsageInput; readonly fromJob: boolean }> =
				[]
			const errors: Array<string> = []
			let modelStarts = 0
			let toolDiscoveries = 0
			let catalogBeforeSettlement = false
			let alarms = 0
			const catalogOutage = () => {
				const mode = storage.kv.get("fixture-case")
				return mode === "cold-catalog" || mode === "persistent-catalog"
			}
			const jobs = () =>
				Array.from(
					storage.sql.exec<{ id: string; running: number }>(
						"SELECT id, running FROM cf_agents_jobs",
					),
				)
			const receipts = makeHarnessUsageReceipts(storage, {
				begin: async () => {
					modelStarts++
					throw new Error("The receipt alarm attempted another model request.")
				},
				settle: async (receipt) => {
					const fromJob = jobs().some(({ id, running }) => id === recoveryJob && running === 1)
					settlements.push({ receipt, fromJob })
					if (!fromJob) {
						throw new Error("The ledger is unavailable outside its scheduled retry.")
					}
				},
			})
			const alternate = makeAlternateTurns(
				storage,
				{ isCancelled: () => !catalogOutage(), markCancelled: () => {} },
				async () => {
					throw new Error("A cancelled turn opened the workspace.")
				},
				(first) =>
					openOpenCode({
						ctx: raw,
						first,
						apiKey: "fixture",
						baseUrl: "https://provider.invalid",
						usage: { session, receipts: receipts.openCode },
						tools: {
							list: async () => {
								toolDiscoveries++
								catalogBeforeSettlement ||= storage.kv.get(receiptKey) !== undefined
								if (catalogOutage()) {
									if (storage.kv.get("fixture-case") === "cold-catalog" && toolDiscoveries > 1) {
										return []
									}
									throw new Error("The tool catalog is unavailable.")
								}
								throw new Error("A cancelled turn discovered tools.")
							},
							call: async () => {
								throw new Error("A cancelled turn dispatched a tool.")
							},
						},
						readRequest: (operation) => alternate.request(operation),
					}),
				{ ready: () => false, events: () => [], answerCall: () => "gone" },
				{
					graceMs: 10_000,
					markNativeCancelled: () => {},
					reset: async () => {},
					keepAlive: (work) => raw.waitUntil(work),
				},
			)
			return {
				prepare: (mode: typeof OpenCodeReceiptCase.Type) =>
					Effect.promise(async () => {
						const { operationId } = request
						storage.kv.put("fixture-case", mode)
						storage.kv.put("checkfu-session-harness", "opencode")
						storage.kv.put("harness-last-operation", operationId)
						storage.kv.put(`harness-operation:${operationId}`, request)
						storage.kv.put(`harness-outcome:${operationId}`, interruptedTurn)
						storage.kv.put("checkfu/opencode/active-operation", operationId)
						if (catalogOutage()) {
							storage.kv.put(`checkfu/opencode/segment:${operationId}`, {
								status: "running",
								number: 1,
							})
						} else {
							cancelOpenCodeOperation(storage, operationId)
						}
						if (mode === "warm" || mode === "idle-close") {
							await alternate.alarm()
						}
						const receipt = {
							session_id: session,
							request_id: "00000000-0000-4000-8000-000000000001",
							...unknownRequest,
						} satisfies SettleUsageInput
						if (mode !== "idle-close") {
							storage.kv.put(receiptKey, receipt)
						}
						const prior = new PriorOpenCodeJobs()
						new Lifecycle({ ctx: raw }).use(prior)
						if (catalogOutage()) {
							await prior.wakeSession()
						}
						await prior.closeWhenIdle()
						return receipt
					}),
				snapshot: () =>
					Effect.promise(async () => ({
						alarms,
						catalogBeforeSettlement,
						nextAlarm: await storage.getAlarm(),
						errors,
						jobs: jobs().map(({ id }) => id),
						modelStarts,
						pending: storage.kv.get(receiptKey) !== undefined,
						settlements,
						toolDiscoveries,
					})),
				alarm: () =>
					Effect.promise(async () => {
						alarms++
						try {
							await alternate.alarm()
						} catch (error) {
							// Disable platform retries in the fixture. The receipt job must arrange its own wake.
							errors.push(String(error))
						}
					}),
			}
		}),
	),
) {}
