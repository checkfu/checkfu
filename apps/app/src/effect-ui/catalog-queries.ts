import { Effect } from "effect"
import { byteSize, publicationLabel } from "../artifact-view.ts"
import { makeFiringLabel } from "../automation-labels.ts"
import { apiRequest, catalogPage, checkfu } from "../api.ts"
import { idCell, lifecycle, ListCatalog, text, updated } from "../pages/Catalog.ts"
import type { CatalogKind, CatalogRow } from "../pages/Catalog.ts"
import { collectionError } from "./Collection.ts"

const pageOf = <Row>(
	response: { readonly data: ReadonlyArray<Row>; readonly next_page: string | null },
	map: (row: Row) => CatalogRow,
) => ({ rows: response.data.map(map), next: response.next_page })

const namedPage = (
	page: string | undefined,
	includeArchived: boolean,
	name: string | undefined,
) => ({
	...catalogPage(page, includeArchived),
	...(name === undefined ? {} : { name }),
})

const direct = {
	agents: (
		page: string | undefined,
		signal: AbortSignal,
		includeArchived: boolean,
		name?: string,
	) => apiRequest("agents.list", { query: namedPage(page, includeArchived, name), signal }),
	environments: (
		page: string | undefined,
		signal: AbortSignal,
		includeArchived: boolean,
		name?: string,
	) => apiRequest("environments.list", { query: namedPage(page, includeArchived, name), signal }),
	automations: checkfu.automations.list,
	artifacts: checkfu.artifacts.list,
	vaults: (page?: string, signal?: AbortSignal) => checkfu.vaults.list(page, signal, true),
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
						text(environment.config.networking.type),
						lifecycle(environment.archived_at),
						updated(environment.updated_at),
					],
				}),
			)
		case "vaults":
			return pageOf(await readers.vaults(page, signal), (vault) => ({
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
			return pageOf(await readers.artifacts(page, signal), (artifact) => {
				const publication = publicationLabel(artifact.publication)
				return {
					id: artifact.id,
					name: artifact.name,
					cells: [
						idCell(artifact.id),
						text(`v${artifact.version}`, "muted"),
						text(String(artifact.file_count), "muted"),
						text(byteSize(artifact.total_bytes), "muted"),
						publication === undefined
							? { _tag: "Empty" }
							: { _tag: "Badge", value: publication, tone: "green" },
						updated(artifact.updated_at),
					],
				}
			})
		case "automations": {
			const response = await readers.automations(page, signal, includeArchived)
			const firingLabel = makeFiringLabel()
			return pageOf(response, (automation) => {
				const schedule = automation.schedule
				const next = automation.upcoming_runs_at[0]
				return {
					id: automation.id,
					name: automation.name,
					cells: [
						schedule === null
							? text("On demand", "muted")
							: schedule.type === "once"
								? text(firingLabel(schedule.at, "UTC"), "muted")
								: {
										_tag: "Schedule",
										expression: schedule.expression,
										timezone: schedule.timezone,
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
	ListCatalog.toLayer(({ kind, page, include_archived, name }) =>
		Effect.tryPromise({
			try: (signal) =>
				readCatalogPage(kind, page, signal, readers, include_archived === "true", name),
			catch: collectionError,
		}),
	)
