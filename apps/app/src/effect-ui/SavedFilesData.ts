import { filesList } from "@checkfu/sdk/fetch"
import { Command, Query } from "effect/ui"
import { Effect, Option, Schema } from "effect"
import { apiRequest } from "../api.ts"
import {
	CatalogChanged,
	CollectionError,
	collectionError,
	SavedFilesChanged,
} from "./Collection.ts"

const SearchKey = {
	filename: Schema.String,
	session_id: Schema.optionalKey(Schema.String),
}
const FilePage = Schema.Struct({
	rows: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			name: Schema.String,
			size: Schema.Int,
			created_at: Schema.String,
			origin: Schema.Literals(["Upload", "Session output"]),
			turn: Schema.optionalKey(Schema.Int),
			path: Schema.optionalKey(Schema.String),
		}),
	),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})
export class ListSavedFiles extends Query.InfiniteService<ListSavedFiles>()(
	"dashboard/ListSavedFiles",
	{
		args: SearchKey,
		tags: [CatalogChanged, SavedFilesChanged],
		page: FilePage,
		items: (page: typeof FilePage.Type) => page.rows,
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
	static readonly layer = this.toLayer(({ filename, session_id }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = Option.getOrUndefined(cursor)
				const response = await apiRequest(filesList, {
					query: {
						limit: 25,
						order: "desc",
						...(page === undefined ? {} : { page }),
						...(filename === "" ? {} : { filename }),
						...(session_id === undefined ? {} : { session_id }),
					},
					signal,
				})
				return {
					rows: response.data.map((row) => ({
						id: row.id,
						name: row.filename,
						size: row.size,
						created_at: row.created_at,
						origin:
							row.origin.type === "session" ? ("Session output" as const) : ("Upload" as const),
						...(row.origin.type === "session"
							? { turn: row.origin.turn, path: row.origin.path }
							: {}),
					})),
					cursor: page ?? null,
					next: response.next_page,
				}
			},
			catch: collectionError,
		}),
	)
}

export class ReloadSavedFiles extends Command.Service<ReloadSavedFiles>()(
	"dashboard/ReloadSavedFiles",
	{
		args: SearchKey,
		invalidates: (args) => [ListSavedFiles.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
