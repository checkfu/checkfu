import {
	accessFailure,
	RetryRole,
	ReadRole,
	mayWrite,
	mayAdminister,
} from "../effect-ui/WorkspaceRole.ts"
import { Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button } from "@checkfu/ui/controls"
import { timeAgo } from "@checkfu/ui/format"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Head, UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { isWriteConflict } from "../api.ts"
import { artifactDetails } from "../artifact-details-api.ts"
import { artifactMountPath } from "../artifact-mount-setup.ts"
import { artifactSearch } from "../artifact-search.ts"
import { catalogOrigin } from "../catalog-navigation.ts"
import {
	ArchiveFailure,
	archiveFailureNotice,
	archiveFailureOf,
} from "../effect-ui/ArchiveFailure.ts"
import { GetArtifact, RefreshArtifact } from "../effect-ui/ArtifactData.ts"
import { actionLink, CatalogChanged, routeLink } from "../effect-ui/Collection.ts"
import { AfterSave } from "../effect-ui/DraftGuard.ts"
import { loadFailure } from "../effect-ui/LoadFailure.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import {
	artifactPath,
	hrefWith,
	Navigate,
	readRouteNumber,
	withAnchor,
} from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { DashboardRoute } from "../effect-ui/routes.ts"
import { signInSearch } from "../return-to.ts"
import { ArtifactFiles } from "./ArtifactFiles.ts"

const detailStyles = stylex.create({
	root: { display: "contents" },
})

const DeleteTrigger = Html.ref("Artifact.deleteTrigger", "button")

const ArtifactLocation = Schema.Struct({
	id: Schema.String,
	version: Schema.optionalKey(Schema.Finite),
	path: Schema.optionalKey(Schema.String),
})
const DetailProps = Schema.Struct({
	...ArtifactLocation.fields,
	from: Schema.optionalKey(Schema.String),
})
const backToArtifacts = ({ id, from }: typeof DetailProps.Type) =>
	from === undefined ? "/artifacts" : withAnchor(from, id)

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

const Message = UiSchema.TaggedEnum({
	Back: {},
	OpenDraft: { href: Schema.String },
	RetryAccess: {},
	Retry: {},
	RecoverSession: { signedOut: Schema.Boolean, returnTo: Schema.optionalKey(Schema.String) },
	AskDelete: { version: Schema.Finite },
	Cancel: {},
	Delete: {},
	Deleted: {},
	DeleteFailed: { error: ArchiveFailure, refresh: Schema.Boolean },
})
type Message = typeof Message.Type

class DeleteArtifact extends Command.Service<DeleteArtifact>()("dashboard/DeleteArtifact", {
	args: { id: Schema.String, version: Schema.Finite },
	success: Message,
	invalidates: () => [CatalogChanged],
}) {
	static readonly layer = this.toLayer(({ id, version }) =>
		Effect.promise(async () => {
			try {
				await artifactDetails.deleteIfVersion(id, version)
				return Message.Deleted()
			} catch (error) {
				return Message.DeleteFailed({
					error: archiveFailureOf(error),
					refresh: isWriteConflict(error) && error.automationId === undefined,
				})
			}
		}),
	)
}

const ArtifactDetail = Html.component({
	name: "ArtifactDetail",
	props: DetailProps,
	model: Schema.Struct({
		reviewedVersion: Schema.NullOr(Schema.Finite),
		recoveringSession: Schema.Boolean,
		deleting: Schema.Boolean,
		error: Schema.NullOr(ArchiveFailure),
	}),
	message: Message,
	restore: false,
	queries: {
		role: { query: ReadRole, args: () => ({ visit: 0 }), restore: false },
		artifact: {
			query: GetArtifact,
			args: ({ props }) => ({ id: props.id }),
			onChange: (result) =>
				Message.RecoverSession({ signedOut: errorOf(result)?.signedOut === true }),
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
		init: () => ({ reviewedVersion: null, recoveringSession: false, deleting: false, error: null }),
		update: {
			Back: ($) => $.run(Navigate.make({ href: backToArtifacts($.props) })),
			OpenDraft: ($, { href }) => $.run(Navigate.make({ href })),
			RetryAccess: ($) => $.run(RetryRole.make({ visit: 0 })),
			Retry: ($) => $.run(RefreshArtifact.make({ id: $.props.id })),
			RecoverSession: ($, { signedOut, returnTo }) => {
				const { id, version, path, from } = $.props
				const selected = artifactPath(id, version, path, from)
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
			AskDelete: ($, { version }) => $.evolve({ reviewedVersion: version, error: null }),
			Cancel: ($) =>
				$.model.deleting
					? $.model
					: $.evolve({ reviewedVersion: null }).run(
							HtmlCommand.focus(DeleteTrigger, () => Component.noop),
						),
			Delete: ($) =>
				!mayAdminister($.queries.role) || $.model.deleting || $.model.reviewedVersion === null
					? $.model
					: $.evolve({ deleting: true, error: null }).run(
							DeleteArtifact.make({ id: $.props.id, version: $.model.reviewedVersion }),
						),
			Deleted: ($) => $.run(AfterSave.make({ key: $.props.id, href: "/artifacts" })),
			DeleteFailed: ($, { error, refresh }) =>
				refresh
					? $.evolve({ reviewedVersion: null, deleting: false, error }).run(
							RefreshArtifact.make({ id: $.props.id }),
						)
					: $.evolve({ deleting: false, error }),
		},
		view: (h, { reviewedVersion, deleting, error }) => {
			const artifact = valueOf(h.queries.artifact)
			const issue = errorOf(h.queries.artifact)
			if (artifact === undefined) {
				return issue === undefined
					? h.p.attr("role", "status").children("Loading artifact…")
					: loadFailure<Message>(h, {
							resource: "Artifact",
							error: issue,
							list: { href: backToArtifacts(h.props), label: "Artifacts", open: Message.Back() },
							retry: Message.Retry(),
						})
			}
			const { path, version: pinned, from } = h.props
			const version = pinned ?? artifact.version
			const writable = mayAdminister(h.queries.role)
			const pin = { id: artifact.id, version, kind: "artifact" } as const
			const session = artifactMountPath("/sessions/new", pin)
			const automation = artifactMountPath("/automations/new", pin)
			return h.div.attrs(sx(detailStyles.root)).children(
				PageHeader(h, {
					title: artifact.name,
					id: artifact.id,
					breadcrumb: [
						routeLink<Message>(h, backToArtifacts(h.props), Message.Back()).children("Artifacts"),
					],
					...(!mayWrite(h.queries.role) || reviewedVersion !== null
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
									!writable
										? null
										: Button(h, { variant: "destructive", size: "sm" })
												.ref(DeleteTrigger)
												.disabled(h.queries.artifact.waiting)
												.on("click", Message.AskDelete({ version: artifact.version }))
												.children("Delete"),
								],
							}),
				}),
				accessFailure(h, h.queries.role, Message.RetryAccess()),
				writable && reviewedVersion !== null
					? ConfirmAction(h, {
							id: "artifact-delete",
							label: "Delete artifact",
							description: `Delete ${artifact.name} and every version of its files? The latest version is v${reviewedVersion}. This cannot be undone.`,
							pending: deleting,
							confirm: Message.Delete(),
							cancel: Message.Cancel(),
						})
					: null,
				error === null
					? null
					: archiveFailureNotice<Message>(h, error, "artifact", (href) =>
							Message.OpenDraft({ href }),
						),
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
						writable,
						artifact,
						...(pinned === undefined ? {} : { version: pinned }),
						...(path === undefined ? {} : { path }),
						...(from === undefined ? {} : { from }),
					},
				}),
			)
		},
	})
	.pipe(
		Component.provide([
			ReadRole.layer,
			RetryRole.layer,
			AfterSave.layer,
			GetArtifact.layer,
			RefreshArtifact.layer,
			DeleteArtifact.layer,
		]),
	)

export const ArtifactOutlet = Html.component({
	name: "ArtifactOutlet",
	props: Schema.Struct({ location: Schema.NullOr(DashboardRoute.cases.ArtifactDetail) }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: {},
	view: (h) => {
		const location = h.props.location
		const from = catalogOrigin(location?.search.from, "/artifacts")
		return h.div.attrs(sx(detailStyles.root)).children(
			location === null
				? null
				: ArtifactDetail(h, {
						key: location.params.id,
						props: {
							id: location.params.id,
							...artifactSearch({
								version: readRouteNumber(location.search.version),
								path: location.search.path,
							}),
							...(from === undefined ? {} : { from }),
						},
					}),
		)
	},
})
