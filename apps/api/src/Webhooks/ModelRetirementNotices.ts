import { WebhookEvents } from "@checkfu/domain/Webhook"
import { modelRetirement } from "@checkfu/pi/providers"
import type { ModelRetirement } from "@checkfu/pi/providers"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import { ModelRetirements } from "../Pi/PiCatalog.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantWorkspaceRecord } from "../Tenant/TenantControlPlaneStore.ts"
import { modelFallbacksField } from "../Tenant/TenantResourceHelpers.ts"
import { workspaceModelIn } from "../Workspaces/WorkspaceModels.ts"

/** Once a day, at a quiet minute. */
export const MODEL_RETIREMENT_CRON = "43 4 * * *"

const DAY_MS = 86_400_000
/** How many days ahead of a retirement each notice is due. */
const NOTICE_DAYS = [30, 7] as const
/** Each notice is published on every day of this window, so a missed day loses none; the event id delivers it once. */
const NOTICE_WINDOW_DAYS = 7

interface DueNotice {
	readonly retirement: ModelRetirement
	readonly days: (typeof NOTICE_DAYS)[number]
}

const dueNotices = (
	retirements: ReadonlyArray<ModelRetirement>,
	now: number,
): ReadonlyArray<DueNotice> =>
	retirements.flatMap((retirement) => {
		const day = DateTime.toEpochMillis(DateTime.makeUnsafe(`${retirement.retiresOn}T00:00:00Z`))
		const left = (day - now) / DAY_MS
		return NOTICE_DAYS.flatMap((days) =>
			left <= days && left > days - NOTICE_WINDOW_DAYS ? [{ retirement, days }] : [],
		)
	})

const announceInWorkspace = Effect.fnUntraced(function* (
	workspace: TenantWorkspaceRecord,
	due: ReadonlyArray<DueNotice>,
	occurred_at: number,
) {
	const tenant = (yield* TenantClient).forTenant(workspace.id)
	const webhooks = yield* WebhookEvents
	const workspace_id = WorkspaceId.make(workspace.id)
	let cursor: string | null | undefined
	while (cursor !== null) {
		const page = yield* tenant.listAgentsV2({
			workspace_id: workspace.id,
			limit: 50,
			...(cursor === undefined ? {} : { cursor }),
		})
		for (const agent of page.data) {
			const { fallbacks = [] } = modelFallbacksField(agent.model_fallbacks)
			const model_id = workspaceModelIn(workspace, agent.model_id)?.id ?? agent.model_id
			const named = [model_id, ...fallbacks.map(({ id }) => id)]
			for (const model of named) {
				for (const { retirement, days } of due) {
					const found = modelRetirement(model, [retirement])
					if (found === undefined) {
						continue
					}
					yield* webhooks.publish({
						event_id: `evt_model_retiring_${agent.id}_${found.provider}_${found.model}_${days}`,
						event_type: "model.retiring",
						resource_type: "agent",
						resource_id: agent.id,
						workspace_id,
						occurred_at,
						data: { model, retires_on: found.retiresOn, replaced_by: found.replacedBy },
					})
				}
			}
		}
		cursor = page.next_cursor
	}
})

/** Tells each workspace which of its Agents run on a model that retires in 30 or 7 days, named by the Agent or by the workspace. */
export const announceModelRetirements = Effect.gen(function* () {
	const now = yield* Clock.currentTimeMillis
	const due = dueNotices(yield* ModelRetirements, now)
	if (due.length === 0) {
		return
	}
	const { directory } = yield* TenantClient
	let cursor: string | null | undefined
	while (cursor !== null) {
		const page = yield* directory.listWorkspaces({
			order: "asc",
			limit: 100,
			...(cursor === undefined ? {} : { cursor }),
		})
		yield* Effect.forEach(
			page.data.filter(({ status }) => status === "active"),
			(workspace) =>
				announceInWorkspace(workspace, due, now).pipe(
					Effect.catchCause((cause) =>
						Effect.logError(
							"Model retirements were not announced to a workspace",
							workspace.id,
							cause,
						),
					),
				),
			{ concurrency: 4, discard: true },
		)
		cursor = page.next_cursor
	}
})
