import { Callout, Field, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import type { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { MANAGERS, setupInput } from "../environment-draft.ts"
import type { SetupDraft, SetupField } from "../environment-draft.ts"

const styles = stylex.create({
	panel: { border: `1px solid ${color.border}`, borderRadius: radius.lg },
	summary: { cursor: "pointer", padding: space.lg },
	fields: { display: "flex", flexDirection: "column", gap: space.lg, padding: space.lg },
})

export function EnvironmentSetupFields<M>(
	h: Html.H<M>,
	{
		idPrefix,
		setup,
		steps = 0,
		problem,
		change,
	}: {
		readonly idPrefix: string
		readonly setup: SetupDraft
		/** How many setup steps the environment runs; the form edits a script only when it runs none. */
		readonly steps?: number
		readonly problem: string | undefined
		readonly change: (field: SetupField, value: string) => M
	},
) {
	const stepCount = `${steps} setup step${steps === 1 ? "" : "s"}`
	const configured = setupInput(setup)
	const count = Object.values(configured?.packages ?? {}).reduce(
		(total, packages) => total + packages.length,
		0,
	)
	const summary =
		[
			...(count === 0 ? [] : [`${count} package${count === 1 ? "" : "s"}`]),
			...(steps > 0
				? [stepCount]
				: configured?.setup?.script === undefined
					? []
					: ["Setup script"]),
		].join(" · ") || "Optional"
	const field = (key: SetupField, label: string, description: string, rows: string) =>
		Field(h, { id: `${idPrefix}-${key}`, label, description }, (attrs) => [
			Textarea(h, { style: ui.code })
				.attrs({ ...attrs, "aria-label": label, rows })
				.value(setup[key])
				.on("input", ({ value }) => change(key, value)),
		])
	return [
		h.details.attrs({ id: `${idPrefix}-panel`, ...sx(styles.panel) }).children(
			h.summary
				.attrs(sx(styles.summary))
				.children(
					h.span.attrs(sx(ui.label)).children("Machine setup"),
					h.span.attrs(sx(ui.hint)).children(` · ${summary}`),
				),
			h.div.attrs(sx(styles.fields)).children(
				h.p
					.attrs(sx(ui.controlHint))
					.children(
						"Installed as root each time a session’s machine starts, including after it wakes from sleep, before the agent’s first command. Packages install first, then the script runs.",
					),
				MANAGERS.map(({ key, label, example }) =>
					field(key, label, `One per line, such as ${example}.`, "2"),
				),
				steps > 0
					? h.p
							.attrs(sx(ui.controlHint))
							.children(
								`This environment runs ${stepCount} after the packages install. Edit them with the API, the CLI or a project file; saving here keeps them.`,
							)
					: field("script", "Setup script", "Bash, run after the packages install.", "4"),
			),
		),
		problem === undefined ? null : Callout(h, "error", [problem]),
	]
}
