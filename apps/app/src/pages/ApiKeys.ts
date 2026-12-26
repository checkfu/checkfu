import { apiKeysArchive, apiKeysCreate, apiKeysList } from "@checkfu/sdk/fetch"
import { isTransientHttpStatus } from "@checkfu/sdk/Errors"
import { MAX_API_KEY_NAME_LENGTH } from "@checkfu/sdk/Schemas"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Chip, DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, screen, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Clock, Effect, Option, Redacted, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { listOf } from "../effect-ui/query-result.ts"
import { focusWhenLost } from "../effect-ui/FocusOnMount.ts"
import { ApiError, apiRequest, errorMessage, isSignedOut, withSignal } from "../api.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { signInSearch } from "../return-to.ts"

const styles = stylex.create({
	root: { display: "contents" },
	panel: {
		maxWidth: "36rem",
		display: "flex",
		flexDirection: "column",
		gap: space.lg,
		padding: space.xl,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
	},
	actions: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.md },
	secret: { overflowWrap: "anywhere" },
	archiveFilter: { display: "flex", alignItems: "center", gap: space.sm },
	loadMore: { alignSelf: "flex-start" },
	columnName: { display: { default: "none", [screen.compact]: "inline" } },
})

const CreateTrigger = Html.ref("ApiKeys.createTrigger", "button")
const KeyName = Html.ref("ApiKeys.keyName", "input")
const ReceiptTitle = Html.ref("ApiKeys.receiptTitle", "h2")
const ArchiveTrigger = Html.ref("ApiKeys.archiveTrigger", "button")
const ignoreFocusResult = () => Component.noop

const ROOT_KEY_ONLY =
	"Only this deployment's root key can manage API keys. Sign in with the root key to create or archive keys."

const ReadFailure = Schema.Literals(["unauthenticated", "forbidden", "failed"])
const failure = (error: unknown): typeof ReadFailure.Type =>
	isSignedOut(error)
		? "unauthenticated"
		: error instanceof ApiError && error.status === 403
			? "forbidden"
			: "failed"

const Key = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	hint: Schema.String,
	state: Schema.Literals(["active", "expired", "archived"]),
	created: Schema.String,
	expires: Schema.NullOr(Schema.String),
	lastUsed: Schema.NullOr(Schema.String),
	scopes: Schema.NullOr(Schema.Array(Schema.String)),
})
const STATE_CHIP = {
	active: ["Active", "green"],
	expired: ["Expired", "red"],
	archived: ["Archived", "gray"],
} as const
const Receipt = Schema.Struct({ name: Schema.String, secret: Schema.Redacted(Schema.String) })
const scopesOf = (text: string): ReadonlyArray<string> =>
	text.split(/[\s,]+/u).filter((scope) => scope !== "")
const validName = (name: string) =>
	name !== "" && Array.from(name).length <= MAX_API_KEY_NAME_LENGTH

class ListApiKeys extends Query.InfiniteService<ListApiKeys>()("dashboard/ListApiKeys", {
	args: { includeArchived: Schema.Boolean },
	page: Schema.Struct({
		rows: Schema.Array(Key),
		next: Schema.NullOr(Schema.String),
		cursor: Schema.NullOr(Schema.String),
	}),
	items: ({ rows }) => rows,
	key: ({ id }) => id,
	cursor: Schema.String,
	next: (last, pages) =>
		last.next === null || pages.some(({ cursor }) => cursor === last.next)
			? Option.none()
			: Option.some(last.next),
	error: ReadFailure,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ includeArchived }, cursor) =>
		Effect.flatMap(Clock.currentTimeMillis, (now) =>
			Effect.tryPromise({
				try: async (signal) => {
					const page = await apiRequest(apiKeysList, {
						query: {
							limit: 100,
							order: "desc",
							...(includeArchived ? { include_archived: true } : {}),
							...Option.match(cursor, { onNone: () => ({}), onSome: (page) => ({ page }) }),
						},
						...withSignal(signal),
					})
					return {
						rows: page.data.map((key) => {
							// The fetch client fills no answer defaults, and an older server sends neither field.
							const expires = typeof key.expires_at === "string" ? key.expires_at : null
							const lastUsed = typeof key.last_used_at === "string" ? key.last_used_at : null
							const scopes = Array.isArray(key.scopes) ? key.scopes : null
							return {
								id: key.id,
								name: key.name,
								hint: key.hint,
								// A key past its expiry is refused, though the API still answers it as active.
								state:
									key.status === "archived"
										? ("archived" as const)
										: expires !== null && Date.parse(expires) <= now
											? ("expired" as const)
											: ("active" as const),
								created: key.created_at,
								expires,
								lastUsed,
								scopes,
							}
						}),
						next: page.next_page,
						cursor: Option.getOrNull(cursor),
					}
				},
				catch: failure,
			}),
		),
	)
}

const Message = UiSchema.TaggedEnum({
	ChangedArchiveFilter: { checked: Schema.Boolean },
	ClickedMore: {},
	ClickedRetry: {},
	ChangedListQuery: { signedOut: Schema.Boolean },
	ClickedCreate: {},
	ClosedCreate: {},
	ChangedName: { value: Schema.String },
	ChangedScopes: { value: Schema.String },
	SubmittedCreate: {},
	Created: { receipt: Receipt },
	FailedCreate: { message: Schema.String, forbidden: Schema.Boolean },
	RequestedArchive: { id: Schema.String },
	CanceledArchive: {},
	ConfirmedArchive: {},
	Archived: { name: Schema.String },
	FailedArchive: { message: Schema.String },
})
type Message = typeof Message.Type

class CreateApiKey extends Command.Service<CreateApiKey>()("dashboard/CreateApiKey", {
	args: { name: Schema.String, scopes: Schema.Array(Schema.String) },
	success: Message,
	invalidates: () => [
		ListApiKeys.entry({ includeArchived: false }),
		ListApiKeys.entry({ includeArchived: true }),
	],
}) {
	static readonly layer = this.toLayer(({ name, scopes }) =>
		Effect.promise(async (signal) => {
			try {
				const created = await apiRequest(apiKeysCreate, {
					body: { name, ...(scopes.length === 0 ? {} : { scopes }) },
					signal,
				})
				return created.secret === undefined
					? Message.FailedCreate({
							message: "Checkfu created the key but did not return it. Archive it and try again.",
							forbidden: false,
						})
					: Message.Created({
							receipt: { name: created.name, secret: Redacted.make(created.secret) },
						})
			} catch (error) {
				return Message.FailedCreate({
					message: isSignedOut(error)
						? "Your session expired. Sign in again to create this key."
						: error instanceof ApiError &&
							  error.status >= 400 &&
							  !isTransientHttpStatus(error.status)
							? errorMessage(error)
							: `${errorMessage(error)} The key may exist without having shown its secret. If it is in the list, archive it before you create another.`,
					forbidden: failure(error) === "forbidden",
				})
			}
		}),
	)
}

class ArchiveApiKey extends Command.Service<ArchiveApiKey>()("dashboard/ArchiveApiKey", {
	args: { id: Schema.String },
	success: Message,
	invalidates: () => [
		ListApiKeys.entry({ includeArchived: false }),
		ListApiKeys.entry({ includeArchived: true }),
	],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async (signal) => {
			try {
				const { name } = await apiRequest(apiKeysArchive, { path: { api_key_id: id }, signal })
				return Message.Archived({ name })
			} catch (error) {
				return Message.FailedArchive({
					message: failure(error) === "forbidden" ? ROOT_KEY_ONLY : errorMessage(error),
				})
			}
		}),
	)
}

class ReloadApiKeys extends Command.Service<ReloadApiKeys>()("dashboard/ReloadApiKeys", {
	args: { includeArchived: Schema.Boolean },
	invalidates: (args) => [ListApiKeys.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const pagePath = (includeArchived: boolean) =>
	hrefWith("/api-keys", { include_archived: includeArchived ? "true" : undefined })

export const ApiKeys = Html.component({
	name: "ApiKeys",
	props: Schema.Struct({ include_archived: Schema.optionalKey(Schema.String) }),
	model: Schema.Struct({
		creation: Schema.Literals(["closed", "draft", "pending"]),
		name: Schema.String,
		scopes: Schema.String,
		createError: Schema.NullOr(Schema.String),
		forbidden: Schema.Boolean,
		receipt: Schema.NullOr(Receipt),
		archiveTarget: Schema.NullOr(Schema.String),
		archiving: Schema.Boolean,
		archiveError: Schema.NullOr(Schema.String),
		done: Schema.String,
	}),
	message: Message,
	restore: false,
	queries: {
		keys: {
			query: ListApiKeys,
			args: ({ props }) => ({ includeArchived: props.include_archived === "true" }),
			onChange: (result) =>
				Message.ChangedListQuery({
					signedOut:
						!result.waiting &&
						Option.getOrUndefined(AsyncResult.error(result)) === "unauthenticated",
				}),
		},
	},
})
	.make({
		init: () => ({
			creation: "closed",
			name: "",
			scopes: "",
			createError: null,
			forbidden: false,
			receipt: null,
			archiveTarget: null,
			archiving: false,
			archiveError: null,
			done: "",
		}),
		update: {
			ChangedArchiveFilter: ($, { checked }) => $.run(Navigate.make({ href: pagePath(checked) })),
			ClickedMore: ($) => $.loadMore("keys"),
			ClickedRetry: ($) =>
				Option.getOrUndefined(AsyncResult.value($.queries.keys))?.more._tag === "Failed"
					? $.loadMore("keys")
					: $.run(ReloadApiKeys.make({ includeArchived: $.props.include_archived === "true" })),
			ChangedListQuery: ($, { signedOut }) =>
				!signedOut || $.model.receipt !== null
					? $.model
					: $.run(
							Navigate.make({
								href: hrefWith(
									"/sign-in",
									signInSearch(pagePath($.props.include_archived === "true")),
								),
								replace: true,
							}),
						),
			ClickedCreate: ($) =>
				$.model.creation === "closed"
					? $.evolve({
							creation: "draft",
							name: "",
							scopes: "",
							createError: null,
							receipt: null,
						}).run(HtmlCommand.focus(KeyName, ignoreFocusResult))
					: $.model,
			ClosedCreate: ($) =>
				$.model.creation === "pending"
					? $.model
					: $.evolve({ creation: "closed", createError: null, receipt: null }).run(
							HtmlCommand.focus(CreateTrigger, ignoreFocusResult),
						),
			ChangedName: ($, { value }) =>
				$.model.creation === "draft" ? $.evolve({ name: value, createError: null }) : $.model,
			ChangedScopes: ($, { value }) =>
				$.model.creation === "draft" ? $.evolve({ scopes: value, createError: null }) : $.model,
			SubmittedCreate: ($) => {
				const name = $.model.name.trim()
				return $.model.creation !== "draft" || !validName(name)
					? $.model
					: $.evolve({ creation: "pending", createError: null }).run(
							CreateApiKey.make({ name, scopes: scopesOf($.model.scopes) }),
						)
			},
			Created: ($, { receipt }) =>
				$.evolve({ creation: "closed", name: "", receipt }).run(focusWhenLost(ReceiptTitle)),
			FailedCreate: ($, { message, forbidden }) =>
				$.evolve({
					creation: "draft",
					createError: message,
					forbidden: $.model.forbidden || forbidden,
				}),
			RequestedArchive: ($, { id }) =>
				$.model.archiving ? $.model : $.evolve({ archiveTarget: id, archiveError: null, done: "" }),
			CanceledArchive: ($) => {
				const { archiving, archiveTarget } = $.model
				return archiving || archiveTarget === null
					? $.model
					: $.evolve({ archiveTarget: null, archiveError: null }).run(
							HtmlCommand.focus(ArchiveTrigger.at(archiveTarget), ignoreFocusResult),
						)
			},
			ConfirmedArchive: ($) => {
				const { archiveTarget, archiving } = $.model
				return archiveTarget === null || archiving
					? $.model
					: $.evolve({ archiving: true, archiveError: null }).run(
							ArchiveApiKey.make({ id: archiveTarget }),
						)
			},
			Archived: ($, { name }) =>
				$.evolve({ archiving: false, archiveTarget: null, done: `Archived “${name}”.` }),
			FailedArchive: ($, { message }) => $.evolve({ archiving: false, archiveError: message }),
		},
		view: (h, model) => {
			// On a narrow screen the headings are out of sight, and two dates or two "Never" look alike.
			const dated = (column: string, iso: string | null) => [
				h.span.attrs({ "aria-hidden": "true", ...sx(styles.columnName) }).children(`${column} `),
				iso === null
					? "Never"
					: h.time.attr("datetime", iso).children(new Date(iso).toLocaleString()),
			]
			const {
				creation,
				name,
				scopes,
				createError,
				receipt,
				archiveTarget,
				archiving,
				archiveError,
				done,
			} = model
			const includeArchived = h.props.include_archived === "true"
			const result = h.queries.keys
			const listError = Option.getOrUndefined(AsyncResult.error(result))
			const forbidden = model.forbidden || listError === "forbidden"
			const keys = forbidden ? undefined : listOf(result, ({ items }) => items)
			const showError =
				!forbidden &&
				listError !== "unauthenticated" &&
				(listError !== undefined || keys?.more._tag === "Failed")
			const trimmed = name.trim()
			return h.div.attrs(sx(styles.root)).children(
				PageHeader(h, {
					title: "API keys",
					focus: true,
					description:
						"Named keys for scripts, services and agents. Archive a key to stop it from working.",
					actions:
						creation === "closed" && receipt === null && !forbidden
							? [
									Button(h)
										.ref(CreateTrigger)
										.on("click", Message.ClickedCreate())
										.children("Create API key"),
								]
							: [],
				}),
				forbidden ? Callout(h, "info", [ROOT_KEY_ONLY]) : null,
				receipt === null
					? null
					: h.section.attrs({ "aria-label": "API key created", ...sx(styles.panel) }).children(
							h.h2
								.ref(ReceiptTitle)
								.attrs({ id: "api-key-receipt-title", tabindex: "-1", ...sx(ui.label) })
								.children(`API key “${receipt.name}” created`),
							Callout(h, "info", [
								"Store this key now. It won't be shown again; if you lose it, create a new key and archive this one.",
							]),
							h.code.attrs(sx(styles.secret)).children(Redacted.value(receipt.secret)),
							h.div.attrs(sx(styles.actions)).children(
								CopyButton(h, {
									props: { value: Redacted.value(receipt.secret), label: "Copy API key" },
								}),
								Button(h, { variant: "outline" })
									.on("click", Message.ClosedCreate())
									.children("Done"),
							),
						),
				creation === "closed" || forbidden
					? null
					: h.form
							.attrs({ "aria-label": "Create API key", ...sx(styles.panel) })
							.on("submit", Message.SubmittedCreate())
							.on("keydown", ({ key, composing }) =>
								key === "Escape" && !composing && creation === "draft"
									? Message.ClosedCreate()
									: undefined,
							)
							.children(
								Field(
									h,
									{
										id: "api-key-name",
										label: "Name",
										description: "For example, nightly report sync.",
										...(trimmed === "" || validName(trimmed)
											? {}
											: { error: "The name is too long." }),
									},
									(attrs) => [
										Input(h)
											.ref(KeyName)
											.attrs({
												...attrs,
												value: name,
												maxlength: String(MAX_API_KEY_NAME_LENGTH),
												autocomplete: "off",
											})
											.disabled(creation === "pending")
											.on("input", ({ value }) => Message.ChangedName({ value })),
									],
								),
								Field(
									h,
									{
										id: "api-key-scopes",
										label: "Scopes",
										description:
											"Leave empty for a key that can do everything. Otherwise list what it may do, such as sessions:read agents:write: read for a group's GET calls, write for the rest.",
									},
									(attrs) => [
										Input(h)
											.attrs({ ...attrs, value: scopes, autocomplete: "off", spellcheck: "false" })
											.disabled(creation === "pending")
											.on("input", ({ value }) => Message.ChangedScopes({ value })),
									],
								),
								createError === null ? null : Callout(h, "error", [createError]),
								h.div.attrs(sx(styles.actions)).children(
									Button(h, { type: "submit" })
										.disabled(creation === "pending" || !validName(trimmed))
										.children(creation === "pending" ? "Creating…" : "Create key"),
									Button(h, { variant: "outline" })
										.disabled(creation === "pending")
										.on("click", Message.ClosedCreate())
										.children("Cancel"),
								),
							),
				forbidden
					? null
					: h.label.attrs(sx(styles.archiveFilter, ui.body)).children(
							h.input
								.attr("type", "checkbox")
								.checked(includeArchived)
								.on("change", ({ checked }) => Message.ChangedArchiveFilter({ checked })),
							"Include archived",
						),
				h.p
					.attrs({ role: "status", ...sx(done === "" ? ui.visuallyHidden : ui.hint) })
					.children(done),
				showError
					? Callout(h, "error", [
							"Could not load API keys.",
							" ",
							Button(h, { variant: "outline", size: "sm" })
								.on("click", Message.ClickedRetry())
								.children("Try again"),
						])
					: null,
				keys === undefined && (forbidden || !AsyncResult.isInitial(result))
					? null
					: DataTable(h, {
							rows: keys?.items ?? [],
							...(keys === undefined ? { pending: 5 } : {}),
							rowKey: ({ id }) => id,
							stackOnSmall: true,
							empty: includeArchived ? "No API keys." : "No active API keys.",
							rowDetail: ({ id, name }) =>
								archiveTarget === id
									? {
											hidden: false,
											content: ConfirmAction<Message>(h, {
												id: "archive-api-key",
												label: "Archive key",
												description: `Archive “${name}”? Anything using this key stops working immediately. Archiving is permanent.`,
												...(archiveError === null ? {} : { status: archiveError }),
												pending: archiving,
												confirm: Message.ConfirmedArchive(),
												cancel: Message.CanceledArchive(),
											}),
										}
									: undefined,
							columns: [
								{
									key: "name",
									heading: "Name",
									cell: ({ name }) => h.span.attrs(sx(ui.cellText)).children(name),
								},
								{
									key: "hint",
									heading: "Key",
									cell: ({ hint }) => h.code.attrs(sx(ui.codeMuted)).children(`${hint}…`),
								},
								{
									key: "status",
									heading: "Status",
									cell: ({ state }) => Chip(h, STATE_CHIP[state][0], STATE_CHIP[state][1]),
								},
								{
									key: "scopes",
									heading: "Scopes",
									cell: ({ scopes }) =>
										scopes === null
											? "All"
											: h.code.attrs(sx(ui.codeMuted)).children(scopes.join(" ")),
								},
								{
									key: "created",
									heading: "Created",
									style: ui.muted,
									cell: ({ created }) => dated("Created", created),
								},
								{
									key: "expires",
									heading: "Expires",
									style: ui.muted,
									cell: ({ expires }) => dated("Expires", expires),
								},
								{
									key: "lastUsed",
									heading: "Last used",
									style: ui.muted,
									cell: ({ lastUsed }) => dated("Last used", lastUsed),
								},
								{
									key: "archive",
									heading: "Actions",
									cell: ({ id, name, state }) =>
										state !== "archived"
											? Button(h, { variant: "ghost", size: "sm" })
													.ref(ArchiveTrigger.at(id))
													.attr("aria-label", `Archive ${name}`)
													.disabled(archiving || archiveTarget === id)
													.on("click", Message.RequestedArchive({ id }))
													.children("Archive")
											: null,
								},
							],
						}),
				keys === undefined || keys.more._tag === "End"
					? null
					: Button(h, { variant: "outline", size: "sm", style: styles.loadMore })
							.disabled(keys.more._tag === "Loading")
							.on("click", Message.ClickedMore())
							.children("Load more keys"),
			)
		},
	})
	.pipe(
		Component.provide([
			ListApiKeys.layer,
			CreateApiKey.layer,
			ArchiveApiKey.layer,
			ReloadApiKeys.layer,
		]),
	)
