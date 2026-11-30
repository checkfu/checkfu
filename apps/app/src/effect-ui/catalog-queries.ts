import type { QueryClient } from "@tanstack/react-query"
import { Effect } from "effect"
import { byteSize, publicationLabel } from "../artifact-view.ts"
import { firingLabel } from "../automation-draft.ts"
import { checkfu } from "../api.ts"
import { idCell, lifecycle, ListCatalog, text, updated } from "../pages/Catalog.ts"
import type { CatalogKind, CatalogRow } from "../pages/Catalog.ts"
import {
	agentsPage,
	artifactsPage,
	automationsPage,
	environmentsPage,
	memoryStoresPage,
	vaultsPage,
} from "../queries.ts"
import { collectionError } from "./Collection.ts"

const pageOf = <Row>(
	response: { readonly data: ReadonlyArray<Row>; readonly next_page: string | null },
	map: (row: Row) => CatalogRow,
) => ({ rows: response.data.map(map), next: response.next_page })

const read = async (
	client: QueryClient | undefined,
	kind: CatalogKind,
	page: string | undefined,
	signal: AbortSignal,
) => {
	switch (kind) {
		case "agents":
			return pageOf(
				await (client === undefined
					? checkfu.agents.list(page, signal)
					: client.fetchQuery(agentsPage(page))),
				(agent) => ({
					id: agent.id,
					name: agent.name,
					cells: [
						idCell(agent.id),
						text(agent.model.id, "code"),
						text(`v${agent.version}`, "muted"),
						lifecycle(agent.archived_at),
						updated(agent.updated_at),
					],
				}),
			)
		case "environments":
			return pageOf(
				await (client === undefined
					? checkfu.environments.list(page, signal)
					: client.fetchQuery(environmentsPage(page))),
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
			return pageOf(
				await (client === undefined
					? checkfu.vaults.list(page, signal, true)
					: client.fetchQuery(vaultsPage(page))),
				(vault) => ({
					id: vault.id,
					name: vault.display_name,
					cells: [idCell(vault.id), lifecycle(vault.archived_at), updated(vault.updated_at)],
				}),
			)
		case "memory-stores":
			return pageOf(
				await (client === undefined
					? checkfu.memoryStores.list(page, signal)
					: client.fetchQuery(memoryStoresPage(page))),
				(store) => ({
					id: store.id,
					name: store.name,
					cells: [idCell(store.id), lifecycle(store.archived_at), updated(store.updated_at)],
				}),
			)
		case "artifacts":
			return pageOf(
				await (client === undefined
					? checkfu.artifacts.list(page, signal)
					: client.fetchQuery(artifactsPage(page))),
				(artifact) => {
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
				},
			)
		case "automations":
			return pageOf(
				await (client === undefined
					? checkfu.automations.list(page, signal)
					: client.fetchQuery(automationsPage(page))),
				(automation) => {
					const { expression, timezone } = automation.schedule
					const next = automation.upcoming_runs_at[0]
					return {
						id: automation.id,
						name: automation.name,
						cells: [
							{ _tag: "Schedule", expression, timezone },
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
							text(next === undefined ? "—" : firingLabel(next, timezone), "muted"),
							automation.last_run_at === null
								? text("Never", "muted")
								: updated(automation.last_run_at),
						],
					}
				},
			)
	}
}

export const catalogQueries = (client?: QueryClient) =>
	ListCatalog.toLayer(({ kind, page }) =>
		Effect.tryPromise({
			try: (signal) => read(client, kind, page, signal),
			catch: collectionError,
		}),
	)
