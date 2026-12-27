import { Effect } from "effect"
import { byteSize } from "../artifact-view.ts"
import { makeFiringLabel } from "../automation-firing-label.ts"
import { automationRunPath } from "../automation-run-path.ts"
import { checkfu } from "../api.ts"
import { idCell, lifecycle, ListCatalog, text, updated } from "../pages/Catalog.ts"
import type { CatalogKind, CatalogRow } from "../pages/Catalog.ts"
import { collectionError } from "./Collection.ts"

const pageOf = <Row>(
	response: { readonly data: ReadonlyArray<Row>; readonly next_page: string | null },
	map: (row: Row) => CatalogRow,
) => ({ rows: response.data.map(map), next: response.next_page })

const direct = {
	agents: checkfu.agents.list,
	environments: checkfu.environments.list,
	automations: checkfu.automations.list,
	artifacts: checkfu.artifacts.list,
	vaults: checkfu.vaults.list,
	"memory-stores": checkfu.memoryStores.list,
}

export const readCatalogPage = async (
	kind: CatalogKind,
	page: string | undefined,
	signal: AbortSignal,
	readers = direct,
	includeArchived = false,
	name?: string,
) => {
	switch (kind) {
		case "agents":
			return pageOf(await readers.agents(page, signal, includeArchived, name), (agent) => ({
				id: agent.id,
				name: agent.name,
				cells: [
					idCell(agent.id),
					text(agent.model.id, "code"),
					text(`v${agent.version}`, "muted"),
					lifecycle(agent.archived_at),
					updated(agent.updated_at),
				],
			}))
		case "environments":
			return pageOf(
				await readers.environments(page, signal, includeArchived, name),
				(environment) => ({
					id: environment.id,
					name: environment.name,
					cells: [
						idCell(environment.id),
						text(
							environment.config.type === "self_hosted"
								? "Host-managed"
								: environment.config.networking.type,
						),
						lifecycle(environment.archived_at),
						updated(environment.updated_at),
					],
				}),
			)
		case "vaults":
			return pageOf(await readers.vaults(page, signal, includeArchived), (vault) => ({
				id: vault.id,
				name: vault.display_name,
				cells: [idCell(vault.id), lifecycle(vault.archived_at), updated(vault.updated_at)],
			}))
		case "memory-stores":
			return pageOf(await readers["memory-stores"](page, signal, includeArchived), (store) => ({
				id: store.id,
				name: store.name,
				cells: [idCell(store.id), lifecycle(store.archived_at), updated(store.updated_at)],
			}))
		case "artifacts":
			return pageOf(await readers.artifacts(page, signal, name), (artifact) => ({
				id: artifact.id,
				name: artifact.name,
				cells: [
					idCell(artifact.id),
					text(`v${artifact.version}`, "muted"),
					text(String(artifact.file_count), "muted"),
					text(byteSize(artifact.total_bytes), "muted"),
					updated(artifact.updated_at),
				],
			}))
		case "automations": {
			const response = await readers.automations(page, signal, includeArchived, name)
			const firingLabel = makeFiringLabel()
			return pageOf(response, (automation) => {
				const schedule = automation.schedule
				const next = automation.upcoming_runs_at[0]
				const events = [
					...((automation.triggers?.incoming.length ?? 0) > 0 ? ["Incoming endpoint"] : []),
					...((automation.platform_triggers?.length ?? 0) > 0 ? ["Platform event"] : []),
					...(automation.polling ? ["Polling"] : []),
				].join(" · ")
				return {
					id: automation.id,
					name: automation.name,
					cells: [
						schedule === null
							? text(events || "No schedule", "muted")
							: schedule.type === "once"
								? text(
										[firingLabel(schedule.at, "UTC"), events].filter(Boolean).join(" · "),
										"muted",
									)
								: {
										_tag: "Schedule",
										expression: schedule.expression,
										timezone: schedule.timezone,
										events,
									},
						{
							_tag: "Badge",
							value: automation.status.charAt(0).toUpperCase() + automation.status.slice(1),
							tone:
								automation.status === "active"
									? "green"
									: automation.status === "paused"
										? "yellow"
										: "gray",
							...(automation.last_run?.outcome === "failed"
								? {
										link: {
											text: "Last run failed",
											href: automationRunPath(automation.id, automation.last_run.run),
										},
									}
								: {}),
						},
						text(
							next === undefined
								? "—"
								: firingLabel(next, schedule?.type === "cron" ? schedule.timezone : "UTC"),
							"muted",
						),
						automation.last_run_at === null
							? text("Never", "muted")
							: updated(automation.last_run_at),
					],
				}
			})
		}
	}
}

export const catalogQueries = (readers = direct) =>
	ListCatalog.toLayer((search) =>
		Effect.tryPromise({
			try: (signal) =>
				readCatalogPage(
					search.kind,
					search.page,
					signal,
					readers,
					search.include_archived === "true",
					search.name,
				),
			catch: collectionError,
		}).pipe(Effect.map((result) => ({ ...result, search }))),
	)
