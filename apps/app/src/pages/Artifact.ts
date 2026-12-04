import { grantAt } from "@checkfu/sdk/ArtifactAccess"
import type { ArtifactDataGrant } from "@checkfu/sdk/Schemas"
import { Chip, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Head, Mount, UiSchema } from "@effect/ui"
import type { View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { errorMessage, newIdempotencyKey } from "../api.ts"
import { artifactDetails } from "../artifact-details-api.ts"
import { styles } from "../artifact-styles.ts"
import { byteSize, publicationLabel } from "../artifact-view.ts"
import {
	Artifact,
	ArtifactAccessLevel,
	ChangePublication,
	GetArtifact,
	GetArtifactDatabase,
	GetArtifactVersion,
	GetPublicationReport,
	PublicationArgs,
	PublicationRequest,
	RefreshArtifact,
	publicationCondition,
} from "../effect-ui/ArtifactData.ts"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import { artifactPath, hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { artifactMountPath } from "../artifact-mount-setup.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ArtifactDetailSearch } from "../effect-ui/routes.ts"
import { artifactSearch } from "../artifact-search.ts"
import { readRouteNumber } from "../page-search.ts"
import { ListCatalog } from "./Catalog.ts"
import { ArtifactFiles } from "./ArtifactFiles.ts"
import { AccessSelect, ACCESS_LEVELS, Address, ArtifactLink } from "./ArtifactLink.ts"
import { signInSearch } from "../return-to.ts"

const detailStyles = stylex.create({
	root: { display: "contents" },
	confirm: { display: "flex", flexDirection: "column", gap: space.md, maxWidth: "42rem" },
})

const ArtifactLocation = Schema.Struct({
	id: Schema.String,
	version: Schema.optionalKey(Schema.Finite),
	path: Schema.optionalKey(Schema.String),
})
const DetailProps = Schema.Struct({
	...ArtifactLocation.fields,
	publicationPending: Schema.Boolean,
})
const PublicationEvents = UiSchema.TaggedEnum({ RequestedChange: PublicationArgs.fields })
const Serve = Schema.Literals(["latest", "pinned"])
const PublicationViewProps = Schema.Struct({
	artifact: Artifact,
	version: Schema.Finite,
	pending: Schema.Boolean,
})
const PublicationMessage = UiSchema.TaggedEnum({
	ChangedServe: { serve: Serve },
	ChangedAccess: { access: ArtifactAccessLevel },
	Apply: {},
	Pin: {},
	Follow: {},
	RequestUnpublish: {},
	Cancel: {},
	Unpublish: {},
	ReportChanged: { conflicted: Schema.Boolean },
})
type PublicationMessage = typeof PublicationMessage.Type

const isDescriptionContent = <M>(value: View.Input<M>): value is View.Children<M, never> =>
	Array.isArray(value)

function facts<M>(h: Html.H<M>, fields: ReadonlyArray<readonly [string, View.Input<M>]>) {
	return DescriptionList(
		h,
		fields.flatMap(([label, value]) => {
			const [term, definition] = Description(
				h,
				label,
				isDescriptionContent(value) ? value : [value],
			)
			return [term.key(`${label}-label`), definition.key(label)]
		}),
	)
}

const FocusCancel = Mount.make("FocusArtifactCancel", {}, (element: HTMLButtonElement) =>
	Effect.sync(() => {
		element.focus()
		return Component.noop
	}),
)

const confirm = <M, C extends View.Children<M>>(
	h: Html.H<M>,
	id: string,
	label: string,
	description: C,
	pending: boolean,
	accept: M,
	cancel: M,
) =>
	Callout(h, "info", [
		h.div
			.attrs(sx(detailStyles.confirm))
			.children(
				h.p.attr("id", id).children(description),
				h.div
					.attrs(sx(styles.publicationActions))
					.children(
						Button(h, { variant: "destructive", size: "sm" })
							.attr("aria-describedby", id)
							.disabled(pending)
							.on("click", accept)
							.children(label),
						Button(h, { variant: "ghost", size: "sm" })
							.attr("aria-describedby", id)
							.disabled(pending)
							.on("click", cancel)
							.onMount(FocusCancel())
							.children("Cancel"),
					),
			),
	]).attrs({ role: "group", "aria-labelledby": id })

const targetOf = (artifact: Artifact, serve: typeof Serve.Type, version: number) =>
	artifact.publication === null
		? serve === "pinned"
			? version
			: "latest"
		: (artifact.publication.version ?? "latest")

const reviewedGrants = (
	artifact: Artifact,
	target: number | "latest",
	access: typeof ArtifactAccessLevel.Type,
	capabilities?: Artifact["capabilities"],
) =>
	access === "view"
		? grantAt(access, {})
		: target === "latest" || target === artifact.version
			? grantAt(access, artifact.capabilities)
			: capabilities === undefined
				? undefined
				: grantAt(access, capabilities)

const grantLabels = { read: "Read", add: "Add only", write: "Read and write" } as const

const grantsView = <M>(h: Html.H<M>, grants: ArtifactDataGrant) =>
	Object.keys(grants).length === 0
		? ["Files only"]
		: Object.entries(grants).map(([name, access]) =>
				h.span.key(name).attrs(sx(styles.span)).children(`${name} · ${grantLabels[access]}`),
			)

function grantAction(
	saved: Artifact["publication"],
	access: typeof ArtifactAccessLevel.Type,
	proposed: ArtifactDataGrant | undefined,
) {
	if (saved === null) {
		return { label: "Publish", enabled: proposed !== undefined, variant: "default" as const }
	}
	const equal =
		proposed !== undefined &&
		Object.keys(saved.grants).length === Object.keys(proposed).length &&
		Object.entries(saved.grants).every(([collection, grant]) => proposed[collection] === grant)
	const changed = proposed !== undefined && (access !== saved.access || !equal)
	return {
		label: changed && access === saved.access ? "Approve updated grants" : "Apply access",
		enabled: changed,
		variant: "outline" as const,
	}
}

const PublicationPanel = Html.component({
	name: "ArtifactPublication",
	props: PublicationViewProps,
	model: Schema.Struct({
		serve: Serve,
		access: ArtifactAccessLevel,
		confirming: Schema.Boolean,
		submission: Schema.NullOr(Schema.Struct({ body: Schema.String, key: Schema.String })),
	}),
	message: PublicationMessage,
	events: PublicationEvents,
	restore: false,
	queries: {
		report: {
			query: GetPublicationReport,
			args: ({ props }) => ({ id: props.artifact.id }),
			onChange: (result) =>
				PublicationMessage.ReportChanged({ conflicted: valueOf(result)?.conflict === true }),
		},
		version: {
			query: GetArtifactVersion,
			args: ({ props: { artifact, version }, model }) => {
				const target = targetOf(artifact, model.serve, version)
				return target !== "latest" && target !== artifact.version && model.access !== "view"
					? { id: artifact.id, version: target }
					: undefined
			},
			dropPrevious: true,
		},
	},
})
	.make({
		init: ({ props }) => ({
			serve: "latest",
			access: props.artifact.publication?.access ?? "view",
			confirming: false,
			submission: null,
		}),
		update: ($, message) => {
			const { artifact, version, pending } = $.props
			const { serve, access, submission, confirming } = $.model
			if (message._tag === "ReportChanged") {
				return message.conflicted ? $.evolve({ confirming: false, submission: null }) : $.model
			}
			if (pending) {
				return $.model
			}
			const submit = (request: PublicationRequest) => {
				const body = JSON.stringify(request)
				const key = submission?.body === body ? submission.key : newIdempotencyKey()
				return $.evolve({ submission: { body, key } }).emit(
					PublicationEvents.RequestedChange({ id: artifact.id, request, key }),
				)
			}
			const changeVersion = (version: number | "latest") =>
				submit(PublicationRequest.Publish({ version, condition: publicationCondition(artifact) }))
			switch (message._tag) {
				case "ChangedServe":
					return $.evolve({ serve: message.serve })
				case "ChangedAccess":
					return $.evolve({ access: message.access })
				case "Cancel":
					return $.evolve({ confirming: false })
				case "RequestUnpublish":
					return artifact.publication === null ? $.model : $.evolve({ confirming: true })
				case "Unpublish":
					return artifact.publication === null || !confirming
						? $.model
						: submit(PublicationRequest.Unpublish({ address: artifact.publication.address }))
				case "Pin":
					return artifact.publication === null || artifact.publication.version === version
						? $.model
						: changeVersion(version)
				case "Follow":
					return artifact.publication === null || artifact.publication.version === null
						? $.model
						: changeVersion("latest")
				case "Apply": {
					const target = targetOf(artifact, serve, version)
					const proposal = reviewedGrants(
						artifact,
						target,
						access,
						valueOf($.queries.version)?.capabilities,
					)
					return !grantAction(artifact.publication, access, proposal).enabled
						? $.model
						: submit(
								PublicationRequest.Publish({
									version: target,
									access,
									condition: publicationCondition(artifact),
								}),
							)
				}
			}
		},
		view: (h, { serve, access, confirming }) => {
			const { artifact, version, pending } = h.props
			const publication = artifact.publication
			const report = valueOf(h.queries.report)
			const target = targetOf(artifact, serve, version)
			const served = target === "latest" ? artifact.version : target
			const problem = errorOf(h.queries.version)
			const proposal = reviewedGrants(
				artifact,
				target,
				access,
				valueOf(h.queries.version)?.capabilities,
			)
			const action = grantAction(publication, access, proposal)
			const editor = h.div.attrs(sx(styles.stack)).children(
				h.div.attrs(sx(styles.form)).children(
					publication !== null
						? null
						: Field(
								h,
								{ id: "artifact-publication-serve", label: "Serve", style: styles.accessField },
								(attrs) => [
									Select(h)
										.attrs(attrs)
										.value(serve)
										.disabled(pending)
										.on("change", ({ value }) =>
											PublicationMessage.ChangedServe({
												serve: value === "pinned" ? "pinned" : "latest",
											}),
										)
										.children(
											h.option.attr("value", "latest").children("Follow latest"),
											h.option.attr("value", "pinned").children(`Pin v${version}`),
										),
								],
							),
					AccessSelect(
						h,
						"artifact-public-access",
						"Public data access",
						access,
						pending,
						(access) => PublicationMessage.ChangedAccess({ access }),
					),
					Button(h, { variant: action.variant })
						.disabled(pending || !action.enabled)
						.on("click", PublicationMessage.Apply())
						.children(action.label),
				),
				h.div
					.attr("role", "status")
					.children(
						proposal === undefined
							? problem === undefined
								? h.p.attrs(sx(ui.controlHint)).children(`Loading v${served} grants…`)
								: null
							: h.p
									.attrs(sx(ui.controlHint))
									.children(`Proposed grants for v${served}. `, grantsView(h, proposal)),
					),
				proposal === undefined && problem !== undefined
					? Callout(h, "error", [problem.message])
					: null,
			)
			return h.section.attrs(sx(styles.section)).children(
				h.div
					.attrs(sx(styles.sectionHeading))
					.children(
						h.h2.attrs(sx(ui.label)).children("Public address"),
						h.p
							.attrs(sx(ui.controlHint))
							.children(
								publication === null
									? "Not published. Publishing gives the artifact a lasting address."
									: "Anyone with this address can open the artifact. Public data access is limited by the saved grants and the version served.",
							),
					),
				publication === null
					? editor
					: [
							Address(h, publication.url),
							facts(h, [
								[
									"Serves",
									publication.version === null
										? `The latest version, now v${artifact.version}`
										: `v${publication.version}, pinned`,
								],
								["Published", timeAgo(publication.published_at)],
								[
									"Saved data access",
									ACCESS_LEVELS.find((level) => level.value === publication.access)?.label,
								],
								["Saved collection grants", grantsView(h, publication.grants)],
							]),
							confirming
								? confirm(
										h,
										"artifact-unpublish",
										"Unpublish",
										[
											`Unpublish ${artifact.name}? Its address stops working at once, and publishing again gives it a new one.`,
										],
										pending,
										PublicationMessage.Unpublish(),
										PublicationMessage.Cancel(),
									)
								: h.div
										.attrs(sx(styles.section))
										.children(
											editor,
											h.div
												.attrs(sx(styles.publicationActions))
												.children(
													publication.version === version
														? null
														: Button(h, { variant: "outline", size: "sm" })
																.disabled(pending)
																.on("click", PublicationMessage.Pin())
																.children(`Pin to v${version}`),
													publication.version === null
														? null
														: Button(h, { variant: "outline", size: "sm" })
																.disabled(pending)
																.on("click", PublicationMessage.Follow())
																.children("Follow latest"),
													Button(h, { variant: "destructive", size: "sm" })
														.disabled(pending)
														.on("click", PublicationMessage.RequestUnpublish())
														.children("Unpublish"),
												),
										),
						],
				h.p
					.attrs({ role: "status", ...sx(ui.controlHint) })
					.children(pending ? "" : (report?.notice ?? "")),
				pending || report?.error === undefined || report.error === null
					? null
					: Callout(h, "error", [report.error]),
			)
		},
	})
	.pipe(Component.provide([GetArtifactVersion.layer, GetPublicationReport.layer]))

const Message = UiSchema.TaggedEnum({
	Back: {},
	OpenDraft: { href: Schema.String },
	Retry: {},
	RecoverSession: { signedOut: Schema.Boolean, returnTo: Schema.optionalKey(Schema.String) },
	AskDelete: {},
	Cancel: {},
	Delete: {},
	Deleted: {},
	DeleteFailed: { error: Schema.String },
	RequestedChange: PublicationArgs.fields,
})
type Message = typeof Message.Type

class DeleteArtifact extends Command.Service<DeleteArtifact>()("dashboard/DeleteArtifact", {
	args: { id: Schema.String },
	success: Message,
	invalidates: () => [ListCatalog],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async () => {
			try {
				await artifactDetails.delete(id)
				return Message.Deleted()
			} catch (error) {
				return Message.DeleteFailed({ error: errorMessage(error) })
			}
		}),
	)
}

const ArtifactDetail = Html.component({
	name: "ArtifactDetail",
	props: DetailProps,
	model: Schema.Struct({
		confirming: Schema.Boolean,
		recoveringSession: Schema.Boolean,
		deleting: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	events: PublicationEvents,
	restore: false,
	queries: {
		artifact: {
			query: GetArtifact,
			args: ({ props }) => ({ id: props.id }),
			onChange: (result) =>
				Message.RecoverSession({ signedOut: errorOf(result)?.signedOut === true }),
		},
		database: {
			query: GetArtifactDatabase,
			args: ({ props, model }) => (model.confirming ? { id: props.id } : undefined),
			dropPrevious: true,
		},
	},
})
	.make({
		head: ({ props, queries }) => {
			const artifact = valueOf(queries.artifact)
			return artifact === undefined || errorOf(queries.artifact)?.signedOut === true
				? []
				: [Head.title(`${artifact.name} (v${props.version ?? artifact.version}) · Checkfu`)]
		},
		init: () => ({ confirming: false, recoveringSession: false, deleting: false, error: null }),
		update: {
			Back: ($) => $.run(Navigate.make({ href: "/artifacts" })),
			OpenDraft: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) => $.run(RefreshArtifact.make({ id: $.props.id })),
			RecoverSession: ($, { signedOut, returnTo }) => {
				const selected = artifactPath($.props.id, $.props.version, $.props.path)
				return !signedOut ||
					$.model.recoveringSession ||
					(returnTo !== undefined && returnTo !== selected)
					? $.model
					: $.evolve({ recoveringSession: true }).run(
							Navigate.make({
								href: hrefWith("/sign-in", signInSearch(selected)),
								replace: true,
							}),
						)
			},
			AskDelete: ($) => $.evolve({ confirming: true }),
			Cancel: ($) => ($.model.deleting ? $.model : $.evolve({ confirming: false })),
			Delete: ($) =>
				$.model.deleting || !$.model.confirming
					? $.model
					: $.evolve({ deleting: true, error: null }).run(DeleteArtifact.make({ id: $.props.id })),
			Deleted: ($) => $.run(Navigate.make({ href: "/artifacts" })),
			DeleteFailed: ($, { error }) => $.evolve({ deleting: false, error }),
			RequestedChange: ($, { id, request, key }) =>
				$.emit(PublicationEvents.RequestedChange({ id, request, key })),
		},
		view: (h, { confirming, deleting, error }) => {
			const artifact = valueOf(h.queries.artifact)
			const issue = errorOf(h.queries.artifact)
			if (artifact === undefined) {
				return issue === undefined
					? h.p.attr("role", "status").children("Loading artifact…")
					: Callout(h, "error", [
							issue.message,
							" ",
							Button(h, { size: "sm", variant: "outline" })
								.on("click", Message.Retry())
								.children("Try again"),
						])
			}
			const { path, version: pinned } = h.props
			const version = pinned ?? artifact.version
			const pin = { id: artifact.id, version, kind: "artifact" } as const
			const session = artifactMountPath("/sessions/new", pin)
			const automation = artifactMountPath("/automations/new", pin)
			const label = publicationLabel(artifact.publication)
			const database = valueOf(h.queries.database)
			const databaseIssue = errorOf(h.queries.database)
			const documents = database?.documents ?? 0
			const databaseInfo =
				h.queries.database.waiting || (database === undefined && databaseIssue === undefined)
					? "Checking the Artifact database…"
					: database === undefined
						? "The Artifact database size is unavailable. Deleting still removes all its documents."
						: documents === 0
							? "The Artifact database currently has no documents."
							: `The Artifact database currently has ${documents.toLocaleString()} ${documents === 1 ? "document" : "documents"} (${byteSize(database.bytes)}).`
			return h.div.attrs(sx(detailStyles.root)).children(
				PageHeader(h, {
					title: artifact.name,
					id: artifact.id,
					breadcrumb: [routeLink<Message>(h, "/artifacts", Message.Back()).children("Artifacts")],
					...(label === undefined ? {} : { accessory: [Chip(h, label, "green")] }),
					...(confirming
						? {}
						: {
								actions: [
									actionLink(h, session, Message.OpenDraft({ href: session }), "default").children(
										"Use in new session",
									),
									version > artifact.version
										? null
										: actionLink(
												h,
												automation,
												Message.OpenDraft({ href: automation }),
												"outline",
											).children("Use in new automation"),
									Button(h, { variant: "destructive", size: "sm" })
										.on("click", Message.AskDelete())
										.children("Delete"),
								],
							}),
				}),
				confirming
					? confirm(
							h,
							"artifact-delete",
							"Delete artifact",
							[
								`Delete ${artifact.name}, every version of its files, and all documents in its database? Its public address and every viewing link stop working at once. This cannot be undone.`,
								h.span.attrs({ role: "status", ...sx(styles.spacing) }).children(databaseInfo),
							],
							deleting,
							Message.Delete(),
							Message.Cancel(),
						)
					: null,
				error === null ? null : Callout(h, "error", [error]),
				facts(h, [
					["Version", `v${version}`],
					["Created", timeAgo(artifact.created_at)],
					["Updated", timeAgo(artifact.updated_at)],
				]),
				ArtifactFiles(h, {
					key: artifact.id,
					onEmit: {
						Unauthorized: ({ returnTo }) => Message.RecoverSession({ signedOut: true, returnTo }),
					},
					props: {
						artifact,
						...(pinned === undefined ? {} : { version: pinned }),
						...(path === undefined ? {} : { path }),
					},
				}),
				ArtifactLink(h, { key: String(version), props: { id: artifact.id, version } }),
				PublicationPanel(h, {
					key: JSON.stringify(publicationCondition(artifact)),
					props: { artifact, version, pending: h.props.publicationPending },
					onEmit: {
						RequestedChange: ({ id, key, request }) =>
							Message.RequestedChange({ id, key, request }),
					},
				}),
			)
		},
	})
	.pipe(
		Component.provide([
			GetArtifact.layer,
			GetArtifactDatabase.layer,
			RefreshArtifact.layer,
			DeleteArtifact.layer,
		]),
	)

const OutletMessage = UiSchema.TaggedEnum({
	RequestedChange: PublicationArgs.fields,
	SettledChange: { id: Schema.String },
})

// Keep publication commands mounted across native dashboard navigation. Their response updates
// the shared Query entries even if the user leaves the Artifact before the response arrives.
export const ArtifactOutlet = Html.component({
	name: "ArtifactOutlet",
	props: Schema.Struct({
		location: Schema.NullOr(Schema.Struct({ id: Schema.String, search: ArtifactDetailSearch })),
	}),
	model: Schema.Struct({ pending: Schema.Array(Schema.String) }),
	message: OutletMessage,
	restore: false,
})
	.make({
		init: () => ({ pending: [] }),
		update: {
			RequestedChange: ($, { id, request, key }) =>
				$.model.pending.includes(id)
					? $.model
					: $.evolve({ pending: [...$.model.pending, id] }).run(
							ChangePublication.make({ id, request, key }).pipe(
								Command.map(({ id }) => OutletMessage.SettledChange({ id })),
							),
						),
			SettledChange: ($, { id }) =>
				$.evolve({ pending: $.model.pending.filter((value) => value !== id) }),
		},
		view: (h, { pending }) =>
			h.div.attrs(sx(detailStyles.root)).children(
				h.props.location === null
					? null
					: ArtifactDetail(h, {
							key: h.props.location.id,
							props: {
								id: h.props.location.id,
								...artifactSearch({
									version: readRouteNumber(h.props.location.search.version),
									path: h.props.location.search.path,
								}),
								publicationPending: pending.includes(h.props.location.id),
							},
							onEmit: {
								RequestedChange: ({ id, request, key }) =>
									OutletMessage.RequestedChange({ id, request, key }),
							},
						}),
			),
	})
	.pipe(Component.provide(ChangePublication.layer))
