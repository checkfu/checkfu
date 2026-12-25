import { artifactsCreate } from "@checkfu/sdk/fetch"
import { MAX_SKILL_FILE_BYTES } from "@checkfu/sdk/Schemas"
import { PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input, Textarea } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { font, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Head, Router, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { apiRequest, errorMessage, isSignedOut, newIdempotencyKey } from "../api.ts"
import { CatalogChanged, routeLink } from "../effect-ui/Collection.ts"
import { draftDiscardDialog } from "../effect-ui/DraftDiscardDialog.ts"
import {
	blockDraftNavigation,
	artifactPath,
	Navigate,
	RetryDiscardedNavigation,
} from "../effect-ui/Navigation.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const SignIn = Component.lazy("SkillAuthoringSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)

const styles = stylex.create({
	page: { display: "flex", flexDirection: "column", gap: space.xl },
	form: { display: "flex", flexDirection: "column", gap: space.lg, maxWidth: "42rem" },
	instructions: { fieldSizing: "fixed", minHeight: "14rem", fontFamily: font.mono },
	submit: { alignSelf: "flex-start" },
})

const Draft = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	instructions: Schema.String,
})
const SavedDraft = Schema.Struct({ name: Schema.String, content: Schema.String })
const Attempt = Schema.Struct({ ...SavedDraft.fields, key: Schema.String })
const Problem = Schema.Struct({ signedOut: Schema.Boolean, message: Schema.String })

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Edited: { field: Schema.Literals(["name", "description", "instructions"]), value: Schema.String },
	Submit: {},
	Saved: { href: Schema.String },
	Refused: { problem: Problem },
	Authenticated: {},
	ReviewNavigation: { attempt: Router.Attempt },
	KeepEditing: {},
	Discard: {},
	RetryBlocked: {},
})

class CreateSkill extends Command.Service<CreateSkill>()("dashboard/CreateSkill", {
	args: Attempt.fields,
	success: Message,
	invalidates: () => [CatalogChanged],
}) {
	static readonly layer = this.toLayer(({ name, content, key }) =>
		Effect.promise(async (signal) => {
			try {
				const artifact = await apiRequest(artifactsCreate, {
					body: { name, files: [{ path: "SKILL.md", content, content_type: "text/markdown" }] },
					idempotencyKey: key,
					signal,
				})
				return Message.Saved({ href: artifactPath(artifact.id, artifact.version, "SKILL.md") })
			} catch (error) {
				return Message.Refused({
					problem: { signedOut: isSignedOut(error), message: errorMessage(error) },
				})
			}
		}),
	)
}

const nameFormat = /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u
const yamlString = (value: string) =>
	JSON.stringify(value).replaceAll(
		/[\u007f-\u009f\u2028\u2029]/gu,
		(character) => String.raw`\u` + character.charCodeAt(0).toString(16).padStart(4, "0"),
	)

const prepareSkill = (draft: typeof Draft.Type) => {
	const name = draft.name.trim().normalize("NFKC")
	const description = draft.description.trim()
	const nameError =
		name !== "" &&
		(name !== name.toLowerCase() || Array.from(name).length > 64 || !nameFormat.test(name))
			? "Use lowercase letters, numbers, and single hyphens. Maximum 64 characters."
			: undefined
	const descriptionError =
		!description.isWellFormed() || Array.from(description).length > 1024
			? "Use up to 1,024 characters."
			: undefined
	const content = `---\nname: ${yamlString(name)}\ndescription: ${yamlString(description)}\n---\n\n${draft.instructions}`
	const instructionsError =
		!draft.instructions.isWellFormed() ||
		new TextEncoder().encode(content).byteLength > MAX_SKILL_FILE_BYTES
			? "Use text that fits in a 256 KiB SKILL.md file."
			: undefined
	const ready =
		name !== "" &&
		description !== "" &&
		draft.instructions.trim() !== "" &&
		nameError === undefined &&
		descriptionError === undefined &&
		instructionsError === undefined
	return { name, content, nameError, descriptionError, instructionsError, ready }
}

const Save = Html.ref("NewSkill.save", "button")

export const NewSkill = Html.component({
	name: "NewSkill",
	model: Schema.Struct({
		draft: Draft,
		saving: Schema.Boolean,
		attempt: Schema.NullOr(Attempt),
		problem: Schema.NullOr(Problem),
		navigation: Schema.NullOr(Router.Attempt),
		leaving: Schema.Boolean,
	}),
	message: Message,
	restore: false,
})
	.make({
		head: () => [Head.title("New skill · Checkfu")],
		init: () => ({
			draft: { name: "", description: "", instructions: "" },
			saving: false,
			attempt: null,
			problem: null,
			navigation: null,
			leaving: false,
		}),
		subscriptions: ({ model }) => [
			!model.leaving &&
				(model.attempt !== null || Object.values(model.draft).some((value) => value !== "")) &&
				blockDraftNavigation("skill-draft", (attempt) => Message.ReviewNavigation({ attempt })),
		],
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			ReviewNavigation: ($, { attempt }) => $.evolve({ navigation: attempt }),
			KeepEditing: ($) => $.evolve({ navigation: null }),
			Discard: ($) => {
				const { navigation, saving } = $.model
				return navigation === null || saving
					? $.model
					: $.evolve({ navigation: null, leaving: true }).run(
							RetryDiscardedNavigation.make({ attempt: navigation }).pipe(
								Command.map((outcome) =>
									outcome === "navigated" ? Component.noop : Message.RetryBlocked(),
								),
							),
						)
			},
			RetryBlocked: ($) => $.evolve({ leaving: false }),
			Edited: ($, { field, value }) =>
				$.model.saving
					? $.model
					: $.evolve({ draft: { ...$.model.draft, [field]: value }, problem: null }),
			Submit: ($) => {
				const { name, content, ready } = prepareSkill($.model.draft)
				if (!ready || $.model.saving) {
					return $.model
				}
				const { attempt } = $.model
				const key =
					attempt?.name === name && attempt.content === content ? attempt.key : newIdempotencyKey()
				const next = { name, content, key }
				return $.evolve({ saving: true, attempt: next, problem: null }).run(CreateSkill.make(next))
			},
			Saved: ($, { href }) =>
				$.evolve({ saving: false, navigation: null, leaving: true }).run(Navigate.make({ href })),
			Refused: ($, { problem }) => $.evolve({ saving: false, problem }),
			Authenticated: ($) =>
				$.evolve({ problem: null }).run(HtmlCommand.focus(Save, () => Component.noop)),
		},
		view: (h, { draft, saving, problem, navigation }) => {
			const discard =
				navigation === null
					? null
					: draftDiscardDialog(h, {
							resource: "skill",
							closing: false,
							pending: saving,
							keepEditing: Message.KeepEditing(),
							confirm: Message.Discard(),
						})
			if (problem?.signedOut === true) {
				return h.div.children(
					SignIn(h, {
						props: {
							embedded: true,
							idPrefix: "skill-sign-in",
							description: "Sign in again to finish saving your skill draft.",
						},
						onEmit: { Authenticated: () => Message.Authenticated() },
						fallback: (result) => loadingPart(h, result, "sign-in"),
					}),
					discard,
				)
			}
			const { nameError, descriptionError, instructionsError, ready } = prepareSkill(draft)
			const edited =
				(field: keyof typeof draft) =>
				({ value }: { readonly value: string }) =>
					Message.Edited({ field, value })
			return h.div.attrs(sx(styles.page)).children(
				discard,
				PageHeader(h, {
					title: "New skill",
					breadcrumb: [
						routeLink(h, "/artifacts", Message.Navigate({ href: "/artifacts" })).children(
							"Artifacts",
						),
					],
				}),
				h.form
					.attrs(sx(styles.form))
					.on("submit", Message.Submit())
					.children(
						Field(
							h,
							{
								id: "skill-name",
								label: "Skill name",
								description: "For example, reading-review.",
								...(nameError === undefined ? {} : { error: nameError }),
							},
							(attrs) => [
								Input(h, { invalid: nameError !== undefined })
									.attrs({ ...attrs, required: "" })
									.disabled(saving)
									.value(draft.name)
									.on("input", edited("name")),
							],
						),
						Field(
							h,
							{
								id: "skill-description",
								label: "Description",
								description: "Tell the agent when to use this skill.",
								...(descriptionError === undefined ? {} : { error: descriptionError }),
							},
							(attrs) => [
								Textarea(h, { invalid: descriptionError !== undefined })
									.attrs({ ...attrs, required: "", rows: "2" })
									.disabled(saving)
									.value(draft.description)
									.on("input", edited("description")),
							],
						),
						Field(
							h,
							{
								id: "skill-instructions",
								label: "Instructions",
								description: "Write the steps the agent should follow. Markdown is supported.",
								...(instructionsError === undefined ? {} : { error: instructionsError }),
							},
							(attrs) => [
								Textarea(h, {
									invalid: instructionsError !== undefined,
									style: styles.instructions,
								})
									.attrs({ ...attrs, required: "", rows: "9" })
									.disabled(saving)
									.value(draft.instructions)
									.on("input", edited("instructions")),
							],
						),
						problem === null ? null : Callout(h, "error", [problem.message]),
						Button(h, { type: "submit", style: styles.submit })
							.ref(Save)
							.disabled(saving || !ready)
							.children(saving ? "Creating…" : "Create skill"),
					),
			)
		},
	})
	.pipe(Component.provide([CreateSkill.layer, RetryDiscardedNavigation.layer]))
