import type { JsonEnvironment } from "@checkfu/sdk/client"
import { Command, Query, UiSchema } from "@effect/ui"
import { Effect, Option, Schema } from "effect"
import { ApiError, checkfu, isSignedOut } from "../api.ts"
import { CatalogChanged, CollectionError, collectionError } from "./Collection.ts"

export const addKinds = ["github_repository", "memory_store", "artifact", "skill"] as const
export const AddKind = Schema.Literals(addKinds)
export type AddKind = typeof AddKind.Type

const Access = Schema.Literals(["read_write", "read_only"])
const DraftFields = {
	github_repository: {
		url: Schema.String,
		token: Schema.String,
		checkout: Schema.String,
		checkoutKind: Schema.Literals(["default", "branch", "commit"]),
		access: Access,
		mountPath: Schema.String,
	},
	memory_store: { memoryStoreId: Schema.String, access: Access, instructions: Schema.String },
	artifact: { artifactId: Schema.String, version: Schema.String, mountPath: Schema.String },
	skill: { artifactId: Schema.String, version: Schema.String },
	file: { fileId: Schema.String, mountPath: Schema.String },
}
const ResourceDraft = Schema.Union([
	Schema.Struct({ type: Schema.Literal("github_repository"), ...DraftFields.github_repository }),
	Schema.Struct({ type: Schema.Literal("memory_store"), ...DraftFields.memory_store }),
	Schema.Struct({ type: Schema.Literal("artifact"), ...DraftFields.artifact }),
	Schema.Struct({ type: Schema.Literal("skill"), ...DraftFields.skill }),
	Schema.Struct({ type: Schema.Literal("file"), ...DraftFields.file }),
])

const RepositoryCheckout = Schema.Union([
	Schema.Struct({ type: Schema.Literal("branch"), name: Schema.String }),
	Schema.Struct({ type: Schema.Literal("commit"), sha: Schema.String }),
])
export const AutomationMounts = [
	Schema.Struct({
		type: Schema.Literal("github_repository"),
		url: Schema.String,
		access: Schema.optionalKey(Access),
		mount_path: Schema.optionalKey(Schema.String),
		checkout: Schema.optionalKey(Schema.NullOr(RepositoryCheckout)),
	}),
	Schema.Struct({
		type: Schema.Literal("memory_store"),
		memory_store_id: Schema.String,
		access: Schema.optionalKey(Access),
		instructions: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
	Schema.Struct({
		type: Schema.Literal("artifact"),
		artifact_id: Schema.String,
		version: Schema.optionalKey(Schema.Finite),
		mount_path: Schema.optionalKey(Schema.String),
	}),
	Schema.Struct({
		type: Schema.Literal("skill"),
		artifact_id: Schema.String,
		version: Schema.optionalKey(Schema.Finite),
	}),
] as const
const AutomationResource = Schema.Union([
	...AutomationMounts,
	Schema.Struct({
		type: Schema.Literal("file"),
		file_id: Schema.String,
		mount_path: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
])

export const SessionResourceInput = Schema.Union([
	Schema.Struct({
		...AutomationMounts[0].fields,
		authorization_token: Schema.optionalKey(Schema.String),
	}),
	...AutomationMounts.slice(1),
	Schema.Struct({
		type: Schema.Literal("file"),
		file_id: Schema.String,
		mount_path: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
])

const Row = {
	key: Schema.String,
	original: Schema.optionalKey(Schema.Struct({ draft: ResourceDraft, body: AutomationResource })),
}
export const ResourceRow = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("github_repository"),
		...DraftFields.github_repository,
		...Row,
	}),
	Schema.Struct({ type: Schema.Literal("memory_store"), ...DraftFields.memory_store, ...Row }),
	Schema.Struct({ type: Schema.Literal("artifact"), ...DraftFields.artifact, ...Row }),
	Schema.Struct({ type: Schema.Literal("skill"), ...DraftFields.skill, ...Row }),
	Schema.Struct({ type: Schema.Literal("file"), ...DraftFields.file, ...Row }),
])
export type ResourceRow = typeof ResourceRow.Type

export const Explicit = Schema.Record(
	Schema.String,
	Schema.Struct({
		credential_id: Schema.String,
		vault_id: Schema.optionalKey(Schema.String),
	}),
)
const Machine = Schema.Record(Schema.String, Schema.String)
export const Workspace = Schema.Struct({
	resources: Schema.Array(ResourceRow),
	vaultIds: Schema.Array(Schema.String),
	explicit: Explicit,
	forMachine: Schema.Boolean,
	machine: Machine,
})
export type Workspace = typeof Workspace.Type
export const emptyWorkspace: Workspace = {
	resources: [],
	vaultIds: [],
	explicit: {},
	forMachine: false,
	machine: {},
}

const WorkspaceListKind = Schema.Literals([
	"agents",
	"environments",
	"vaults",
	"memory",
	"artifacts",
	"files",
])
const ListKey = Schema.Struct({
	kind: WorkspaceListKind,
	filename: Schema.optionalKey(Schema.String),
})
export const WorkspaceItem = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	version: Schema.NullOr(Schema.Finite),
	archived: Schema.Boolean,
	size: Schema.NullOr(Schema.Finite),
	origin: Schema.optionalKey(Schema.String),
	model: Schema.optionalKey(Schema.String),
})
export type WorkspaceItem = typeof WorkspaceItem.Type
const ItemPage = Schema.Struct({
	rows: Schema.Array(WorkspaceItem),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})
const item = (
	id: string,
	name: string,
	version: number | null,
	archived = false,
	size: number | null = null,
): WorkspaceItem => ({ id, name, version, archived, size })

const environmentItem = ({ id, name, version, archived_at }: JsonEnvironment) =>
	item(id, name, version, archived_at !== null)
const WorkspaceEnvironmentKey = { id: Schema.String }

export class GetWorkspaceEnvironment extends Query.Service<GetWorkspaceEnvironment>()(
	"dashboard/GetWorkspaceEnvironment",
	{
		args: WorkspaceEnvironmentKey,
		success: WorkspaceItem,
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) => environmentItem(await checkfu.environments.retrieve(id, signal)),
			catch: collectionError,
		}),
	)
}

export class ListWorkspaceItems extends Query.InfiniteService<ListWorkspaceItems>()(
	"dashboard/ListWorkspaceItems",
	{
		args: ListKey,
		tags: [CatalogChanged],
		page: ItemPage,
		items: (page: typeof ItemPage.Type) => page.rows,
		key: ({ id }) => id,
		cursor: Schema.String,
		next: ({ next }, pages) =>
			next === null || next.trim() === "" || pages.some(({ cursor }) => cursor === next)
				? Option.none()
				: Option.some(next),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ kind, filename }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = Option.getOrUndefined(cursor)
				const from = <A>(
					response: { readonly data: ReadonlyArray<A>; readonly next_page: string | null },
					project: (row: A) => WorkspaceItem,
				) => ({
					rows: response.data.map(project),
					cursor: page ?? null,
					next: response.next_page,
				})
				switch (kind) {
					case "agents":
						return from(await checkfu.agents.list(page, signal), (row) => ({
							...item(row.id, row.name, row.version, row.archived_at !== null),
							model: row.model.id,
						}))
					case "environments":
						return from(await checkfu.environments.list(page, signal), environmentItem)
					case "vaults":
						return from(await checkfu.vaults.list(page, signal), (row) =>
							item(row.id, row.display_name, null, row.archived_at !== null),
						)
					case "memory":
						return from(await checkfu.memoryStores.list(page, signal), (row) =>
							item(row.id, row.name, null, row.archived_at !== null),
						)
					case "artifacts":
						return from(await checkfu.artifacts.list(page, signal), (row) =>
							item(row.id, row.name, row.version),
						)
					case "files":
						return from(await checkfu.files.list(page, filename, signal), (row) => ({
							...item(row.id, row.filename, null, false, row.size),
							origin: row.origin.type === "session" ? "Session output" : "Upload",
						}))
				}
			},
			catch: collectionError,
		}),
	)
}

export class ReloadWorkspaceItems extends Command.Service<ReloadWorkspaceItems>()(
	"dashboard/ReloadWorkspaceItems",
	{
		args: { ...ListKey.fields, environmentId: Schema.optionalKey(Schema.String) },
		invalidates: ({ environmentId, ...args }) => [
			environmentId === undefined
				? ListWorkspaceItems.entry(args)
				: GetWorkspaceEnvironment.entry({ id: environmentId }),
		],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const MountKey = Schema.Struct({
	kind: Schema.Literals(["memory", "artifact", "skill", "file"]),
	id: Schema.String,
	version: Schema.optionalKey(Schema.String),
})
type MountKey = typeof MountKey.Type
export const MountStatus = UiSchema.TaggedEnum({
	Active: { label: Schema.String },
	Invalid: { message: Schema.String },
	Gone: {},
	Failed: { signedOut: Schema.Boolean },
})
export type MountStatus = typeof MountStatus.Type

export const mountKey = (resource: ResourceRow): MountKey | undefined => {
	switch (resource.type) {
		case "github_repository":
			return undefined
		case "file":
			return resource.fileId === "" ? undefined : { kind: "file", id: resource.fileId }
		case "memory_store":
			return resource.memoryStoreId === ""
				? undefined
				: { kind: "memory", id: resource.memoryStoreId }
		case "artifact":
			return resource.artifactId === "" ? undefined : { kind: "artifact", id: resource.artifactId }
		case "skill": {
			const version = resource.version.trim()
			return resource.artifactId === ""
				? undefined
				: {
						kind: "skill",
						id: resource.artifactId,
						...(version === "" ? {} : { version }),
					}
		}
	}
}

export const mountReferenceKey = ({ kind, id, version }: MountKey) =>
	JSON.stringify([kind, id, version])

const MountChecksKey = Schema.Struct({ refs: Schema.Array(MountKey) })
export const mountArgs = (resources: ReadonlyArray<ResourceRow>) => ({
	refs: [
		...new Map(
			resources.flatMap((resource) => {
				const ref = mountKey(resource)
				return ref === undefined ? [] : [[mountReferenceKey(ref), ref] as const]
			}),
		).values(),
	],
})

const checkMount = async (
	{ kind, id, version }: MountKey,
	signal: AbortSignal,
): Promise<MountStatus> => {
	try {
		switch (kind) {
			case "memory": {
				const store = await checkfu.memoryStores.retrieve(id, signal)
				return store.archived_at === null
					? MountStatus.Active({ label: store.name })
					: MountStatus.Gone()
			}
			case "artifact": {
				const artifact = await checkfu.artifacts.retrieve(id, signal)
				return MountStatus.Active({ label: `${artifact.name} (v${artifact.version})` })
			}
			case "skill": {
				const artifact = await checkfu.artifacts.retrieve(id, signal)
				const pinned = version === undefined ? artifact.version : Number(version)
				if (!Number.isSafeInteger(pinned) || pinned < 1) {
					return MountStatus.Invalid({
						message: "Enter a positive whole number for the skill version.",
					})
				}
				const unavailable = `Skill version ${pinned} is unavailable.`
				if (pinned > artifact.version) {
					return MountStatus.Invalid({ message: unavailable })
				}
				const manifest = await checkfu.artifacts
					.version(id, pinned, signal)
					.catch((error: unknown) => {
						if (error instanceof ApiError && error.status === 404) {
							return undefined
						}
						throw error
					})
				if (manifest === undefined) {
					return MountStatus.Invalid({ message: unavailable })
				}
				return manifest.files.some(({ path }) => path === "SKILL.md")
					? MountStatus.Active({ label: `${artifact.name} (v${pinned})` })
					: MountStatus.Invalid({ message: `Version ${pinned} has no SKILL.md at its root.` })
			}
			case "file": {
				const file = await checkfu.files.retrieve(id, signal)
				return file.id === id ? MountStatus.Active({ label: file.filename }) : MountStatus.Gone()
			}
		}
	} catch (error) {
		return error instanceof ApiError && error.status === 404
			? MountStatus.Gone()
			: MountStatus.Failed({ signedOut: isSignedOut(error) })
	}
}

export const checkWorkspaceMounts = (refs: ReadonlyArray<MountKey>) =>
	Effect.forEach(
		refs,
		(ref) => Effect.promise(async (signal) => ({ ref, result: await checkMount(ref, signal) })),
		{ concurrency: 4 },
	)

export class GetMountChecks extends Query.Service<GetMountChecks>()(
	"dashboard/WorkspaceMountChecks",
	{
		args: MountChecksKey,
		success: Schema.Array(Schema.Struct({ ref: MountKey, result: MountStatus })),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ refs }) => checkWorkspaceMounts(refs))
}

export class ReloadMountChecks extends Command.Service<ReloadMountChecks>()(
	"dashboard/ReloadMountChecks",
	{
		args: MountChecksKey,
		invalidates: (args) => [GetMountChecks.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
