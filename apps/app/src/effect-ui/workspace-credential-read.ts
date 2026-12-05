import { scopedCredentialAuth } from "@checkfu/sdk/CredentialRepresentation"
import { UiSchema } from "@effect/ui"
import { Effect } from "effect"
import { ApiError, checkfu } from "../api.ts"
import type { CheckWorkspaceCredentials, Credential } from "./WorkspaceCredentials.ts"
import { credentialMatches } from "./workspace-bindings.ts"

const Status = UiSchema.TaggedEnum({ Active: {}, Gone: {}, Failed: {} })
type Status = typeof Status.Type

const statusFor = (error: unknown): Status =>
	error instanceof ApiError && error.status === 404 ? Status.Gone() : Status.Failed()

async function checkVault(id: string, signal: AbortSignal) {
	try {
		const vault = await checkfu.vaults.retrieve(id, signal)
		return {
			id,
			name: vault.display_name,
			status: vault.archived_at === null ? Status.Active() : Status.Gone(),
		}
	} catch (error) {
		return { id, name: id, status: statusFor(error) }
	}
}

const report = (name: string, status: Status, entry?: Credential) => ({ name, status, entry })

const project = (
	credential: Awaited<ReturnType<typeof checkfu.vaults.credentials.retrieve>>,
): Credential => ({
	id: credential.id,
	vault_id: credential.vault_id,
	display_name: credential.display_name,
	scope: scopedCredentialAuth(credential.auth).scope,
})

async function listCredentials(
	id: string,
	signal: AbortSignal,
): Promise<{
	readonly id: string
	readonly status: Status
	readonly items: ReadonlyArray<Credential>
}> {
	const items: Array<Credential> = []
	const seen = new Set<string>()
	try {
		let cursor: string | undefined
		do {
			const page = await checkfu.vaults.credentials.list(id, false, cursor, signal)
			items.push(
				...page.data
					.filter(({ custody, archived_at }) => custody === "held" && archived_at === null)
					.map(project),
			)
			cursor = page.next_page ?? undefined
			if (cursor !== undefined) {
				if (cursor.trim() === "" || seen.has(cursor)) {
					return { id, status: Status.Failed(), items: [] }
				}
				seen.add(cursor)
			}
		} while (cursor !== undefined)
		return { id, status: Status.Active(), items }
	} catch (error) {
		return { id, status: statusFor(error), items: [] }
	}
}

export function readCredentials({
	vaultIds,
	explicit,
	servers,
}: typeof CheckWorkspaceCredentials.args.Type) {
	return Effect.gen(function* () {
		const selected = new Set(vaultIds)
		const wanted = servers.flatMap((server) => {
			const chosen = explicit[server.name]
			return chosen?.vault_id === undefined
				? []
				: [{ server, id: chosen.credential_id, vault: chosen.vault_id }]
		})
		const ownerIds = [...new Set([...vaultIds, ...wanted.map(({ vault }) => vault)])]
		const owners = yield* Effect.forEach(
			ownerIds,
			(id) => Effect.promise((signal) => checkVault(id, signal)),
			{ concurrency: 4 },
		)
		const byVault = new Map(owners.map((owner) => [owner.id, owner]))
		const activeOwners = owners.filter(
			({ id, status }) => status._tag === "Active" && selected.has(id),
		)
		const lists = yield* Effect.forEach(
			activeOwners,
			({ id }) => Effect.promise((signal) => listCredentials(id, signal)),
			{ concurrency: 4 },
		)
		const fromLists = lists.flatMap(({ items }) => items)
		const explicitResults = yield* Effect.forEach(
			wanted,
			({ server, id, vault }) =>
				Effect.promise(async (signal) => {
					const parent = byVault.get(vault)?.status
					if (parent?._tag !== "Active") {
						return report(server.name, parent ?? Status.Failed())
					}
					try {
						const existing = fromLists.find((entry) => entry.id === id && entry.vault_id === vault)
						if (existing !== undefined) {
							return report(
								server.name,
								credentialMatches(existing, server) ? Status.Active() : Status.Gone(),
								existing,
							)
						}
						const credential = await checkfu.vaults.credentials.retrieve(vault, id, signal)
						const entry = project(credential)
						return credential.custody === "held" &&
							credential.archived_at === null &&
							credentialMatches(entry, server)
							? report(server.name, Status.Active(), entry)
							: report(server.name, Status.Gone())
					} catch (error) {
						return report(server.name, statusFor(error))
					}
				}),
			{ concurrency: 4 },
		)
		return {
			items: [
				...new Map(
					[
						...fromLists,
						...explicitResults.flatMap(({ status, entry }) =>
							status._tag === "Active" && entry !== undefined ? [entry] : [],
						),
					].map((entry) => [entry.id, entry]),
				).values(),
			],
			vaults: activeOwners.map(({ id, name }) => ({ id, name })),
			goneVaults: [
				...new Set([
					...owners.flatMap(({ status, id }) =>
						status._tag === "Gone" && selected.has(id) ? [id] : [],
					),
					...lists.flatMap(({ status, id }) => (status._tag === "Gone" ? [id] : [])),
				]),
			],
			failedVaults: owners.flatMap(({ status, id }) =>
				status._tag === "Failed" && selected.has(id) ? [id] : [],
			),
			failedLists: lists.flatMap(({ status, id }) => (status._tag === "Failed" ? [id] : [])),
			goneServers: explicitResults.flatMap(({ status, name }) =>
				status._tag === "Gone" ? [name] : [],
			),
			failedServers: explicitResults.flatMap(({ status, name }) =>
				status._tag === "Failed" ? [name] : [],
			),
		}
	})
}
