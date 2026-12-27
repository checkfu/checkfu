import {
	memoryStoresMemoriesCreate,
	memoryStoresMemoriesDelete,
	memoryStoresMemoriesList,
	memoryStoresMemoriesRetrieve,
	memoryStoresMemoriesUpdate,
} from "@checkfu/sdk/fetch"
import { memoryStoreWrites } from "../resource-writes-api.ts"
import type { CreateMemoryBody, UpdateMemoryBody } from "@checkfu/sdk/Api"
import { MAX_MEMORY_PATH_LENGTH, MemoryPath } from "@checkfu/sdk/MemoryPath"
import type { JsonMemory } from "@checkfu/sdk/client"
import { Chip, DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input, Textarea } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Head, Query, Router, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { apiRequest, checkfu, withSignal } from "../api.ts"
import { actionLink, collectionError, CollectionError, routeLink } from "../effect-ui/Collection.ts"
import { listOf } from "../effect-ui/query-result.ts"
import { retryButton } from "../effect-ui/RetryButton.ts"
import { byteSize } from "../artifact-view.ts"
import { loadFailure } from "../effect-ui/LoadFailure.ts"
import { archiveFailureNotice, archiveFailureOf } from "../effect-ui/ArchiveFailure.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { AfterSave, holdDraft } from "../effect-ui/DraftGuard.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { DashboardRoute } from "../effect-ui/routes.ts"
import { editorOf, rebaseOnto } from "../memory-edit.ts"
import { signInSearch } from "../return-to.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const memoryEntries = {
	memories: (
		memory_store_id: string,
		folder: string | undefined,
		page: string | undefined,
		signal: AbortSignal,
	) =>
		apiRequest(memoryStoresMemoriesList, {
			path: { memory_store_id },
			query: {
				limit: 100,
				...(page === undefined ? {} : { page }),
				...(folder === undefined ? {} : { path_prefix: folder }),
			},
			...withSignal(signal),
		}),
	memory: (memory_store_id: string, memory_id: string, signal?: AbortSignal) =>
		apiRequest(memoryStoresMemoriesRetrieve, {
			path: { memory_store_id, memory_id },
			...withSignal(signal),
		}),
	createMemory: (memory_store_id: string, body: typeof CreateMemoryBody.Type) =>
		apiRequest(memoryStoresMemoriesCreate, { path: { memory_store_id }, body }),
	updateMemory: (memory_store_id: string, memory: JsonMemory, content: string) => {
		const body: typeof UpdateMemoryBody.Type = {
			content,
			precondition: { type: "content_sha256", content_sha256: memory.content_sha256 },
		}
		return apiRequest(memoryStoresMemoriesUpdate, {
			path: { memory_store_id, memory_id: memory.id },
			body,
		})
	},
	deleteMemory: (memory_store_id: string, memory: JsonMemory) =>
		apiRequest(memoryStoresMemoriesDelete, {
			path: { memory_store_id, memory_id: memory.id },
			query: { expected_content_sha256: memory.content_sha256 },
		}),
}

const validPath: (path: string) => boolean = Schema.is(MemoryPath)

const invalidPathMessage = (path: string) => {
	if (path === "" || validPath(path)) {
		return undefined
	}
	if (!path.startsWith("/")) {
		return "Start the path with /, for example /notes/reading.md."
	}
	return path.length > MAX_MEMORY_PATH_LENGTH
		? `Use up to ${MAX_MEMORY_PATH_LENGTH} characters for the path.`
		: "Enter a file path inside the store, such as /notes/reading.md."
}

const styles = stylex.create({
	folderSearch: { display: "flex", alignItems: "flex-end", flexWrap: "wrap", gap: space.sm },
	folderField: { flex: "1 1 14rem", maxWidth: "28rem", minWidth: 0 },
	pathLink: { whiteSpace: "normal", overflowWrap: "anywhere" },
	root: { display: "contents" },
	form: { display: "flex", flexDirection: "column", gap: space.xl, maxWidth: "42rem" },
	fields: { display: "flex", flexDirection: "column", gap: space.xl, minWidth: 0 },
	editor: { display: "flex", flexDirection: "column", gap: space.md },
	facts: {
		display: "grid",
		gridTemplateColumns: "max-content minmax(0, 1fr)",
		columnGap: "2rem",
		rowGap: space.control,
	},
	actions: { display: "flex", flexWrap: "wrap", gap: space.md, marginTop: space.md },
	leftControl: { alignSelf: "flex-start" },
	rightControl: { alignSelf: "flex-end" },
})

const StoreKey = Schema.Struct({ store: Schema.String })
const MemoryListing = Schema.Struct({
	...StoreKey.fields,
	folder: Schema.optionalKey(Schema.String),
})
const MemoryListingChanged = Query.Tag("dashboard/MemoryListingChanged")

const directoryOf = (text: string): string | null => {
	const path = text.trim()
	if (path === "" || path === "/") {
		return ""
	}
	const absolute = path.startsWith("/") ? path : `/${path}`
	const directory = absolute.endsWith("/") ? absolute : `${absolute}/`
	return validPath(`${directory}_`) ? directory : null
}
const folderOf = (folder: string | undefined) => directoryOf(folder ?? "") || undefined

const MemoryKey = Schema.Struct({ store: Schema.String, id: Schema.String })
const StoreInfo = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	description: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
})
const MemoryRecord = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("memory"),
	memory_store_id: Schema.String,
	path: Schema.String,
	content: Schema.String,
	content_sha256: Schema.String,
	content_size_bytes: Schema.Finite,
	version: Schema.Finite,
	created_at: Schema.String,
	updated_at: Schema.String,
})
const MemoryRow = Schema.Struct({
	id: Schema.String,
	path: Schema.String,
	content_size_bytes: Schema.Finite,
	updated_at: Schema.String,
})
const RowPage = Schema.Struct({
	rows: Schema.Array(MemoryRow),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})

class GetMemoryStore extends Query.Service<GetMemoryStore>()("dashboard/GetMemoryStore", {
	args: StoreKey,
	success: StoreInfo,
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ store }) =>
		Effect.tryPromise({
			try: (signal) => checkfu.memoryStores.retrieve(store, signal),
			catch: collectionError,
		}),
	)
}

class GetMemory extends Query.Service<GetMemory>()("dashboard/GetMemory", {
	args: MemoryKey,
	success: MemoryRecord,
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ store, id }) =>
		Effect.tryPromise({
			try: (signal) => memoryEntries.memory(store, id, signal),
			catch: collectionError,
		}),
	)
}

class ListMemories extends Query.InfiniteService<ListMemories>()("dashboard/ListMemories", {
	args: MemoryListing,
	tags: [MemoryListingChanged],
	page: RowPage,
	items: (page: typeof RowPage.Type) => page.rows,
	key: ({ id }) => id,
	cursor: Schema.String,
	next: ({ next }, pages) =>
		typeof next !== "string" || next === "" || pages.some(({ cursor }) => cursor === next)
			? Option.none()
			: Option.some(next),
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ store, folder }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = await memoryEntries.memories(
					store,
					folder,
					Option.getOrUndefined(cursor),
					signal,
				)
				return { rows: page.data, cursor: Option.getOrNull(cursor), next: page.next_page ?? null }
			},
			catch: collectionError,
		}),
	)
}

const Mutation = UiSchema.TaggedEnum({
	Archive: {},
	Add: { path: Schema.String, content: Schema.String },
	Save: { base: MemoryRecord, content: Schema.String },
	Delete: { base: MemoryRecord },
})
const MemoryMessage = UiSchema.TaggedEnum({
	ClickedLink: { href: Schema.String },
	DiscardedDraft: {},
	ChangedDetails: { signedOut: Schema.Boolean },
	Authenticated: {},
	ClickedRetryRead: {},
	InvalidatedMemoryRead: {},
	ClickedLoadMore: {},
	ChangedFolder: { value: Schema.String },
	AppliedFolder: {},
	ClearedFolder: {},
	ChangedPath: { path: Schema.String },
	ChangedContent: { text: Schema.String },
	ClickedNewMemory: {},
	SubmittedNewMemory: {},
	ClickedArchive: {},
	CanceledArchive: {},
	ConfirmedArchive: {},
	SubmittedEdit: {},
	ClickedRebase: {},
	ClickedDiscard: {},
	ClickedDelete: {},
	CanceledDelete: {},
	ConfirmedDelete: {},
	AddedMemory: { id: Schema.String },
	SucceededWriteMemory: {
		operation: Schema.Literals(["Archive", "Save", "Delete"]),
		saved: Schema.optionalKey(MemoryRecord),
	},
	FailedWriteMemory: {
		operation: Schema.Literals(["Archive", "Add", "Save", "Delete"]),
		error: CollectionError,
		automationId: Schema.NullOr(Schema.String),
	},
})
type MemoryMessage = typeof MemoryMessage.Type

class WriteMemory extends Command.Service<WriteMemory>()("dashboard/WriteMemory", {
	args: { store: Schema.String, mutation: Mutation },
	success: MemoryMessage,
	invalidates: ({ mutation }) =>
		mutation._tag === "Add" || mutation._tag === "Delete" ? [MemoryListingChanged] : [],
	// Coming back at once shows what was saved, also before it is read again.
	writes: (result) =>
		result._tag === "SucceededWriteMemory" && result.saved !== undefined
			? [GetMemory.set({ store: result.saved.memory_store_id, id: result.saved.id }, result.saved)]
			: [],
}) {
	static readonly layer = this.toLayer(({ store, mutation }) =>
		Effect.promise(async () => {
			try {
				switch (mutation._tag) {
					case "Archive":
						await memoryStoreWrites.archive(store)
						break
					case "Add": {
						const memory = await memoryEntries.createMemory(store, {
							path: mutation.path,
							content: mutation.content,
						})
						return MemoryMessage.AddedMemory({ id: memory.id })
					}
					case "Save":
						return MemoryMessage.SucceededWriteMemory({
							operation: "Save",
							saved: await memoryEntries.updateMemory(store, mutation.base, mutation.content),
						})
					case "Delete":
						await memoryEntries.deleteMemory(store, mutation.base)
						break
				}
				return MemoryMessage.SucceededWriteMemory({ operation: mutation._tag })
			} catch (error) {
				return MemoryMessage.FailedWriteMemory({
					operation: mutation._tag,
					error: collectionError(error),
					automationId: archiveFailureOf(error).automationId,
				})
			}
		}),
	)
}

class RefreshMemory extends Command.Service<RefreshMemory>()("dashboard/RefreshMemory", {
	args: { ...MemoryListing.fields, id: Schema.optionalKey(Schema.String) },
	invalidates: ({ store, id, folder }) => [
		GetMemoryStore.entry({ store }),
		ListMemories.entry(listingKey(store, folder)),
		...(id === undefined ? [] : [GetMemory.entry({ store, id })]),
	],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const MemoryProps = Schema.Struct({
	...MemoryListing.fields,
	id: Schema.optionalKey(Schema.String),
})
type MemoryProps = typeof MemoryProps.Type
const MemoryModel = Schema.Struct({
	folderDraft: Schema.NullOr(Schema.String),
	path: Schema.NullOr(Schema.String),
	content: Schema.String,
	edit: Schema.NullOr(Schema.Struct({ base: MemoryRecord, text: Schema.String })),
	deleting: Schema.NullOr(MemoryRecord),
	archiveReview: Schema.Boolean,
	pending: Schema.NullOr(Schema.Literals(["Archive", "Add", "Save", "Delete"])),
	signInRequired: Schema.Boolean,
	error: Schema.NullOr(Schema.String),
	blockedBy: Schema.NullOr(Schema.String),
	deleteError: Schema.NullOr(Schema.String),
})

const value = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
	Option.getOrUndefined(AsyncResult.value(result))
const errorOf = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
	Option.getOrUndefined(AsyncResult.error(result))
const missingEntryTitle = "Memory entry unavailable"
const entryUnavailable = (result: AsyncResult.AsyncResult<unknown, typeof CollectionError.Type>) =>
	!result.waiting && errorOf(result)?.unavailable === true
const observed = (result: AsyncResult.AsyncResult<unknown, typeof CollectionError.Type>) =>
	MemoryMessage.ChangedDetails({
		signedOut: !result.waiting && errorOf(result)?.signedOut === true,
	})
const hasDraft = (model: typeof MemoryModel.Type) =>
	model.edit !== null || model.path !== null || model.content !== ""
const listingKey = (store: string, folder: string | undefined) => {
	const normalized = folderOf(folder)
	return { store, ...(normalized === undefined ? {} : { folder: normalized }) }
}
const storePath = (store: string, folder?: string) =>
	hrefWith(`/memory-stores/${encodeURIComponent(store)}`, { folder: folderOf(folder) })
const patchFolder = (store: string, folder: string | undefined) =>
	Router.patchSearch(
		DashboardRoute,
		{ _tag: "MemoryStore", params: { store }, search: {} },
		{ folder: folder || undefined },
		{ history: "push" },
	).pipe(Command.asNoop)
const detailPath = (store: string, id: string, folder?: string) =>
	hrefWith(`${storePath(store)}/memories/${encodeURIComponent(id)}`, { folder: folderOf(folder) })
const signIn = ({ store, id, folder }: MemoryProps) =>
	Navigate.make({
		href: hrefWith(
			"/sign-in",
			signInSearch(id === undefined ? storePath(store, folder) : detailPath(store, id, folder)),
		),
		replace: true,
	})
const memoryLink = (h: Html.H<MemoryMessage>, href: string) =>
	routeLink(h, href, MemoryMessage.ClickedLink({ href }))
const NewMemoryPath = Html.ref("Memory.newPath", "input")
const Editor = Html.ref("Memory.editor", "textarea")
const DeleteTrigger = Html.ref("Memory.deleteTrigger", "button")
const CancelDelete = Html.ref("Memory.cancelDelete", "button")
const ArchiveTrigger = Html.ref("Memory.archiveTrigger", "button")
const archiveConfirmationId = "memory-archive-confirmation"
const SignIn = Component.lazy("MemorySignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)
const draftKey = "memory-draft"
const silent = () => Component.noop

const Memory = Html.component({
	name: "Memory",
	props: MemoryProps,
	model: MemoryModel,
	message: MemoryMessage,
	restore: false,
	queries: {
		store: {
			query: GetMemoryStore,
			args: ({ props: { store } }) => ({ store }),
			onChange: observed,
		},
		rows: {
			query: ListMemories,
			args: ({ props: { store, id, folder } }) =>
				id === undefined ? listingKey(store, folder) : undefined,
			dropPrevious: true,
			onChange: (result) => {
				const more = value(result)?.more
				return more?._tag === "Failed" && more.error.signedOut
					? MemoryMessage.ChangedDetails({ signedOut: true })
					: observed(result)
			},
		},
		entry: {
			query: GetMemory,
			args: ({ props: { store, id } }) => (id === undefined ? undefined : { store, id }),
			onChange: observed,
		},
	},
})
	.make({
		head: ({ model, props, queries }) => {
			if (model.signInRequired) {
				return [Head.title("Sign in · Checkfu")]
			}
			const store = value(queries.store)
			const entry = value(queries.entry)
			if (store === undefined || errorOf(queries.store)?.signedOut === true) {
				return []
			}
			if (props.id === undefined) {
				return [Head.title(`${store.name} · Checkfu`)]
			}
			if (entry === undefined && entryUnavailable(queries.entry)) {
				return [Head.title(`${missingEntryTitle} · Checkfu`)]
			}
			return entry === undefined || errorOf(queries.entry)?.signedOut === true
				? []
				: [Head.title(`${entry.path} · ${store.name} · Checkfu`)]
		},
		init: () => ({
			folderDraft: null,
			path: null,
			content: "",
			edit: null,
			deleting: null,
			archiveReview: false,
			pending: null,
			signInRequired: false,
			error: null,
			blockedBy: null,
			deleteError: null,
		}),
		subscriptions: ({ model: { edit, path, content, pending }, props: { id }, queries }) => [
			(id === undefined
				? pending === "Add" ||
					content !== "" ||
					(!value(queries.store)?.archived_at && Boolean(path))
				: edit !== null && (pending !== null || edit.text !== edit.base.content)) &&
				holdDraft(draftKey, { resource: "memory", saving: pending !== null }, () =>
					MemoryMessage.DiscardedDraft(),
				),
		],
		update: {
			ClickedLink: ($, { href }) => $.run(Navigate.make({ href })),
			// The store page stays when only its folder changes.
			DiscardedDraft: ($) => $.evolve({ path: null, content: "", edit: null }),
			ChangedDetails: ($, { signedOut }) => {
				const { model } = $
				if (!signedOut || model.signInRequired) {
					return model
				}
				return hasDraft(model) ||
					model.pending !== null ||
					model.deleting !== null ||
					model.archiveReview
					? $.evolve({ signInRequired: true })
					: $.run(signIn($.props))
			},
			Authenticated: ($) => {
				const { model, props } = $
				if (model.archiveReview) {
					return $.evolve({ signInRequired: false }).run(RefreshMemory.make(props))
				}
				const focus =
					model.deleting !== null
						? HtmlCommand.focus(CancelDelete, silent)
						: props.id !== undefined
							? HtmlCommand.focus(Editor, silent)
							: hasDraft(model)
								? HtmlCommand.focus(NewMemoryPath, silent)
								: HtmlCommand.focus(ArchiveTrigger, silent)
				return $.evolve({ signInRequired: false }).run(RefreshMemory.make(props), focus)
			},
			ClickedRetryRead: ($) => $.run(RefreshMemory.make($.props)),
			InvalidatedMemoryRead: ($) => $.run(RefreshMemory.make($.props)),
			ClickedLoadMore: ($) => $.loadMore("rows"),
			ChangedFolder: ($, { value }) => $.evolve({ folderDraft: value }),
			AppliedFolder: ($) => {
				const folder = directoryOf($.model.folderDraft ?? $.props.folder ?? "")
				return folder === null
					? $.model
					: $.evolve({ folderDraft: null }).run(patchFolder($.props.store, folder))
			},
			ClearedFolder: ($) =>
				$.evolve({ folderDraft: null }).run(patchFolder($.props.store, undefined)),
			ChangedPath: ($, { path }) => $.evolve({ path, error: null }),
			ChangedContent: ($, { text }) => {
				if ($.props.id === undefined) {
					return $.evolve({ content: text })
				}
				const memory = value($.queries.entry)
				return memory === undefined
					? $.model
					: $.evolve({ edit: { base: $.model.edit?.base ?? memory, text } })
			},
			ClickedNewMemory: ($) => $.run(HtmlCommand.focus(NewMemoryPath, silent)),
			SubmittedNewMemory: ($) => {
				const { content, pending } = $.model
				const path = $.model.path?.trim() ?? ""
				if (pending !== null || !validPath(path) || value($.queries.store)?.archived_at !== null) {
					return $.model
				}
				return $.evolve({ pending: "Add", error: null }).run(
					WriteMemory.make({
						store: $.props.store,
						mutation: Mutation.Add({ path, content }),
					}),
				)
			},
			ClickedArchive: ($) =>
				$.model.pending !== null || value($.queries.store)?.archived_at !== null
					? $.model
					: $.evolve({ archiveReview: true, error: null, blockedBy: null }),
			CanceledArchive: ($) =>
				$.model.pending !== null
					? $.model
					: $.evolve({ archiveReview: false, error: null, blockedBy: null }).run(
							HtmlCommand.focus(ArchiveTrigger, silent),
						),
			ConfirmedArchive: ($) =>
				!$.model.archiveReview ||
				$.model.pending !== null ||
				value($.queries.store)?.archived_at !== null
					? $.model
					: $.evolve({ pending: "Archive", error: null, blockedBy: null }).run(
							WriteMemory.make({ store: $.props.store, mutation: Mutation.Archive() }),
						),
			SubmittedEdit: ($) => {
				const { edit, pending } = $.model
				const memory = value($.queries.entry)
				if (
					pending !== null ||
					edit === null ||
					memory === undefined ||
					value($.queries.store)?.archived_at !== null ||
					errorOf($.queries.entry) !== undefined ||
					errorOf($.queries.store) !== undefined ||
					!editorOf(memory, edit).canSave
				) {
					return $.model
				}
				return $.evolve({ pending: "Save", error: null }).run(
					WriteMemory.make({
						store: $.props.store,
						mutation: Mutation.Save({ base: edit.base, content: edit.text }),
					}),
				)
			},
			ClickedRebase: ($) => {
				const memory = value($.queries.entry)
				return memory === undefined || $.model.edit === null
					? $.model
					: $.evolve({ edit: rebaseOnto(memory, $.model.edit) })
			},
			ClickedDiscard: ($) => $.evolve({ edit: null }),
			ClickedDelete: ($) => {
				const memory = $.model.edit?.base ?? value($.queries.entry)
				return memory === undefined || $.model.deleting !== null
					? $.model
					: $.evolve({ deleting: memory }).run(HtmlCommand.focus(CancelDelete, silent))
			},
			CanceledDelete: ($) =>
				$.evolve({ deleting: null }).run(HtmlCommand.focus(DeleteTrigger, silent)),
			ConfirmedDelete: ($) => {
				const { deleting, pending } = $.model
				return deleting === null ||
					pending !== null ||
					errorOf($.queries.entry) !== undefined ||
					errorOf($.queries.store) !== undefined ||
					value($.queries.store)?.archived_at !== null
					? $.model
					: $.evolve({ pending: "Delete", deleteError: null }).run(
							WriteMemory.make({
								store: $.props.store,
								mutation: Mutation.Delete({ base: deleting }),
							}),
						)
			},
			AddedMemory: ($, { id }) =>
				$.evolve({ pending: null, content: "", path: null }).run(
					AfterSave.make({ key: draftKey, href: detailPath($.props.store, id, $.props.folder) }),
				),
			SucceededWriteMemory: ($, { operation }) => {
				const next = $.evolve({
					pending: null,
					...(operation === "Archive" ? { archiveReview: false } : {}),
					...(operation === "Save" || operation === "Delete" ? { edit: null } : {}),
				})
				if (operation === "Delete") {
					const href = storePath($.props.store, $.props.folder)
					return next.run(
						$.model.edit === null
							? Navigate.make({ href })
							: AfterSave.make({ key: draftKey, href }),
					)
				}
				const refreshed = next.run(RefreshMemory.make($.props))
				return operation === "Save" ? refreshed.run(AfterSave.make({ key: draftKey })) : refreshed
			},
			FailedWriteMemory: ($, { operation, error, automationId }) => {
				if (error.signedOut) {
					return $.evolve({ pending: null, signInRequired: true })
				}
				return $.evolve({
					pending: null,
					blockedBy: automationId,
					...(operation === "Delete" ? { deleteError: error.message } : { error: error.message }),
				}).run(RefreshMemory.make($.props))
			},
		},
		view: (h, model) => {
			const frame = h.div.attrs(sx(styles.root))
			if (model.signInRequired) {
				return frame.children(
					SignIn(h, {
						props: {
							embedded: true,
							idPrefix: "memory-sign-in",
							description: hasDraft(model)
								? "Your draft is still here. Sign in again to keep editing."
								: "Sign in again to continue here.",
						},
						onEmit: { Authenticated: () => MemoryMessage.Authenticated() },
						fallback: (result) => loadingPart(h, result, "sign-in"),
					}),
				)
			}
			const { id } = h.props
			const store = value(h.queries.store)
			const memory = value(h.queries.entry)
			const readError =
				errorOf(h.queries.store) ?? errorOf(h.queries.entry) ?? errorOf(h.queries.rows)
			const blocked = model.pending !== null
			const writable = store?.archived_at === null && (id === undefined || readError === undefined)
			const path = model.path?.trim() ?? ""
			const pathError = invalidPathMessage(path)
			const folder = folderOf(h.props.folder)
			const folderDraft = model.folderDraft ?? h.props.folder ?? ""
			const badFolder = directoryOf(folderDraft) === null
			const archiveOpen = writable && model.archiveReview
			const writeError =
				model.error === null || archiveOpen ? null : Callout(h, "error", [model.error])
			if (
				store !== undefined &&
				id !== undefined &&
				memory === undefined &&
				entryUnavailable(h.queries.entry)
			) {
				const href = storePath(store.id, folder)
				return frame.children(
					PageHeader(h, {
						title: missingEntryTitle,
						breadcrumb: [memoryLink(h, "/memory-stores").children("Memory")],
						actions: [
							actionLink(h, href, MemoryMessage.ClickedLink({ href }), "default").children(
								"Back to store",
							),
						],
					}),
				)
			}
			if (store === undefined || (id !== undefined && memory === undefined)) {
				return frame.children(
					readError === undefined
						? h.p.attr("role", "status").children("Loading memory…")
						: loadFailure(h, {
								resource: "Memory store",
								error: readError,
								list: {
									href: "/memory-stores",
									label: "Memory",
									open: MemoryMessage.ClickedLink({ href: "/memory-stores" }),
								},
								retry: MemoryMessage.ClickedRetryRead(),
							}),
				)
			}
			const readFailure =
				readError === undefined
					? null
					: Callout(h, "error", [
							readError.message,
							" ",
							retryButton(h, readError, MemoryMessage.ClickedRetryRead()),
						])
			if (memory === undefined) {
				const list = listOf(h.queries.rows, ({ items }) => items)
				const cursor = list?.pages.at(-1)?.next
				const sessionHref = hrefWith("/sessions/new", { memory_store: store.id })
				const automationHref = hrefWith("/automations/new", { memory_store: store.id })
				return frame.children(
					PageHeader(h, {
						title: store.name,
						id: store.id,
						breadcrumb: [memoryLink(h, "/memory-stores").children("Memory")],
						...(store.description === "" ? {} : { description: store.description }),
						accessory: [writable ? Chip(h, "Active", "green") : Chip(h, "Archived", "gray")],
						...(writable
							? {
									actions: [
										actionLink(
											h,
											sessionHref,
											MemoryMessage.ClickedLink({ href: sessionHref }),
											"default",
										).children("Use in new session"),
										actionLink(
											h,
											automationHref,
											MemoryMessage.ClickedLink({ href: automationHref }),
											"outline",
										).children("Use in new automation"),
										Button(h, { variant: "outline", size: "sm" })
											.disabled(blocked)
											.on("click", MemoryMessage.ClickedNewMemory())
											.children("New memory"),
										Button(h, { variant: "ghost", size: "sm" })
											.ref(ArchiveTrigger)
											.attrs({
												"aria-expanded": archiveOpen ? "true" : "false",
												"aria-controls": archiveOpen ? archiveConfirmationId : undefined,
											})
											.disabled(blocked || archiveOpen)
											.on("click", MemoryMessage.ClickedArchive())
											.children("Archive"),
									],
								}
							: {}),
					}),
					archiveOpen
						? ConfirmAction(h, {
								id: archiveConfirmationId,
								label: blocked ? "Archiving…" : "Archive store",
								description: `Archive ${store.name}? Its files become read-only, and new Sessions and Automations can’t use this store.`,
								...(model.error === null || model.blockedBy !== null
									? {}
									: { status: model.error }),
								pending: blocked,
								confirm: MemoryMessage.ConfirmedArchive(),
								cancel: MemoryMessage.CanceledArchive(),
							})
						: null,
					archiveOpen && model.error !== null && model.blockedBy !== null
						? archiveFailureNotice(
								h,
								{ message: model.error, automationId: model.blockedBy },
								"memory store",
								(href) => MemoryMessage.ClickedLink({ href }),
							)
						: null,
					writable
						? null
						: Callout(h, "info", [
								"An archived store is read-only, here and in every session that mounts it.",
							]),
					h.div.attrs({ role: "search", ...sx(styles.folderSearch) }).children(
						Field(
							h,
							{
								id: "memory-folder",
								label: "Folder",
								style: styles.folderField,
								...(badFolder
									? { error: "Enter a folder inside this store, such as /notes/." }
									: {}),
							},
							(attrs) => [
								Input(h, { invalid: badFolder })
									.attrs({
										...attrs,
										placeholder: "/notes/",
										maxlength: String(MAX_MEMORY_PATH_LENGTH),
									})
									.value(folderDraft)
									.on("input", ({ value }) => MemoryMessage.ChangedFolder({ value }))
									.on(
										"keydown",
										({ key, composing }) =>
											key === "Enter" && !composing ? MemoryMessage.AppliedFolder() : undefined,
										{ preventDefault: true },
									),
							],
						),
						Button(h, { variant: "outline" })
							.disabled(badFolder)
							.on("click", MemoryMessage.AppliedFolder())
							.children("Filter"),
						folder === undefined
							? null
							: Button(h, { variant: "ghost" })
									.on("click", MemoryMessage.ClearedFolder())
									.children("Show all folders"),
					),
					list === undefined
						? null
						: DataTable(h, {
								label: "Memory entries",
								stackOnSmall: true,
								rows: list.items,
								rowKey: ({ id }) => id,
								empty:
									folder === undefined
										? "No memories yet. An agent writes them under /mnt/memory, or add one below."
										: "No memories in this folder.",
								columns: [
									{
										key: "path",
										heading: "Path",
										cell: ({ id, path }) =>
											memoryLink(h, detailPath(store.id, id, folder))
												.attrs(sx(ui.codeSmall, ui.link, styles.pathLink))
												.children(path),
									},
									{
										key: "size",
										heading: "Size",
										style: ui.muted,
										cell: ({ content_size_bytes }) => byteSize(content_size_bytes),
									},
									{
										key: "updated",
										heading: "Updated",
										style: ui.muted,
										cell: ({ updated_at }) => timeAgo(updated_at),
									},
								],
							}),
					list === undefined || list.more._tag === "End"
						? null
						: Button(h, { size: "sm", variant: "outline", style: styles.leftControl })
								.disabled(h.queries.rows.waiting || list.more._tag === "Loading")
								.on("click", MemoryMessage.ClickedLoadMore())
								.children(list.more._tag === "Loading" ? "Loading…" : "Load more"),
					list?.more._tag === "End" && typeof cursor === "string" && cursor !== ""
						? Callout(h, "error", ["Listing stopped because the next page repeated."])
						: null,
					list?.more._tag === "Failed" && !list.more.error.signedOut
						? Callout(h, "error", [list.more.error.message])
						: null,
					readFailure,
					writable || model.content !== ""
						? h.form
								.attrs(sx(styles.form))
								.on("submit", MemoryMessage.SubmittedNewMemory())
								.children(
									h.h2.attrs(sx(ui.label)).children(writable ? "Add a memory" : "Unsaved memory"),
									writable
										? null
										: h.p.children("Copy your draft before leaving this archived store."),
									h.fieldset
										.attrs(sx(styles.fields))
										.disabled(blocked)
										.children(
											Field(
												h,
												{
													id: "memory-path",
													label: "Path",
													description: "Use a path inside this store, such as /notes/reading.md.",
													...(pathError === undefined ? {} : { error: pathError }),
												},
												(attrs) => [
													Input(h, { style: ui.code, invalid: pathError !== undefined })
														.ref(NewMemoryPath)
														.attrs({
															...attrs,
															readonly: writable ? undefined : "",
															required: "",
															placeholder: "/notes/reading.md",
														})
														.value(model.path ?? folder ?? "")
														.on("input", ({ value }) => MemoryMessage.ChangedPath({ path: value })),
												],
											),
											Field(h, { id: "memory-content", label: "Content" }, (attrs) => [
												Textarea(h)
													.attrs({ ...attrs, readonly: writable ? undefined : "" })
													.value(model.content)
													.on("input", ({ value }) =>
														MemoryMessage.ChangedContent({ text: value }),
													),
											]),
											writeError,
											!writable
												? null
												: Button(h, {
														type: "submit",
														variant: "outline",
														style: styles.leftControl,
													})
														.disabled(blocked || path === "" || pathError !== undefined)
														.children("Add memory"),
										),
								)
						: writeError,
				)
			}
			const { text, base, overtaken, canSave } = editorOf(memory, model.edit ?? undefined)
			return frame.children(
				PageHeader(h, {
					title: memory.path,
					titleStyle: ui.code,
					id: memory.id,
					breadcrumb: [memoryLink(h, storePath(store.id, folder)).children(store.name)],
					...(writable
						? {
								actions: [
									Button(h, { variant: "destructive", size: "sm" })
										.ref(ArchiveTrigger)
										.ref(DeleteTrigger)
										.attr("aria-expanded", model.deleting !== null ? "true" : "false")
										.disabled(model.pending === "Delete")
										.on("click", MemoryMessage.ClickedDelete())
										.children("Delete"),
								],
							}
						: {}),
				}),
				readFailure,
				!writable || model.deleting === null
					? null
					: Callout(h, "info", [
							h.p
								.attr("id", "memory-delete-description")
								.children(
									"Permanently delete ",
									h.span.attrs(sx(ui.code)).children(model.deleting.path),
									`? You reviewed v${model.deleting.version}.`,
								),
							h.div.attrs(sx(styles.actions)).children(
								Button(h, { variant: "destructive", size: "sm" })
									.attr("aria-describedby", "memory-delete-description")
									.disabled(model.pending !== null)
									.on("click", MemoryMessage.ConfirmedDelete())
									.children("Delete memory"),
								Button(h, { variant: "ghost", size: "sm" })
									.ref(CancelDelete)
									.attr("aria-describedby", "memory-delete-description")
									.disabled(model.pending === "Delete")
									.on("click", MemoryMessage.CanceledDelete())
									.children("Cancel"),
							),
						]),
				h.dl
					.attrs(sx(styles.facts, ui.body))
					.children(
						h.dt.attrs(sx(ui.muted)).children("Size"),
						h.dd.children(byteSize(memory.content_size_bytes)),
						h.dt.attrs(sx(ui.muted)).children("Version"),
						h.dd.children(`v${memory.version}`),
						h.dt.attrs(sx(ui.muted)).children("Updated"),
						h.dd.children(timeAgo(memory.updated_at)),
					),
				h.form
					.attrs(sx(styles.editor))
					.on("submit", MemoryMessage.SubmittedEdit())
					.children(
						Textarea(h, { style: ui.code })
							.ref(Editor)
							.attrs({ "aria-label": "Content", readonly: !writable || blocked ? "" : undefined })
							.value(text)
							.on("input", ({ value }) => MemoryMessage.ChangedContent({ text: value })),
						overtaken
							? Callout(h, "info", [
									h.p.children(
										`This memory was saved as v${memory.version} while you were editing v${base.version}.`,
										writable ? " Saving your text would replace the newer version." : null,
									),
									h.div
										.attrs(sx(styles.actions))
										.children(
											writable
												? Button(h, { variant: "outline", size: "sm" })
														.disabled(blocked)
														.on("click", MemoryMessage.ClickedRebase())
														.children(`Keep my text and replace v${memory.version}`)
												: null,
											Button(h, { variant: "outline", size: "sm" })
												.disabled(blocked)
												.on("click", MemoryMessage.ClickedDiscard())
												.children("Discard my edit and load the latest"),
										),
								])
							: null,
						writeError,
						model.deleteError === null ? null : Callout(h, "error", [model.deleteError]),
						writable
							? Button(h, { type: "submit", style: styles.rightControl })
									.disabled(blocked || !canSave)
									.children("Save")
							: null,
					),
			)
		},
	})
	.pipe(
		Component.provide([
			ListMemories.layer,
			RefreshMemory.layer,
			WriteMemory.layer,
			Router.PatchSearch.layer,
			AfterSave.layer,
		]),
	)

export const MemoryScreen = Memory.pipe(Component.provide([GetMemoryStore.layer, GetMemory.layer]))
