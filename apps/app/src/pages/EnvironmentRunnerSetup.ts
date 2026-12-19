import { CopyButton } from "@checkfu/ui/clipboard"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { Html } from "effect/ui/html"

const styles = stylex.create({
	setup: { maxWidth: "48rem", borderTop: `1px solid ${color.border}`, paddingTop: space.lg },
	summary: { cursor: "pointer" },
	steps: { display: "grid", gap: space.xl, marginTop: space.lg },
	step: { display: "grid", gap: space.sm, minWidth: 0 },
	command: {
		display: "flex",
		alignItems: "flex-start",
		gap: space.md,
		backgroundColor: color.muted,
		borderRadius: radius.md,
		padding: space.control,
	},
	code: {
		flex: 1,
		minWidth: 0,
		margin: 0,
		fontSize: font.control,
		whiteSpace: "pre-wrap",
		overflowWrap: "anywhere",
	},
})

export const EnvironmentRunnerSetup = Html.component({
	name: "EnvironmentRunnerSetup",
	props: Schema.Struct({ id: Schema.String, hasKey: Schema.Boolean }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: {},
	view: (h) => {
		const { id, hasKey } = h.props
		const command = (value: string, label: string) =>
			h.div
				.attrs(sx(styles.command))
				.children(
					h.pre.attrs(sx(styles.code)).children(h.code.children(value)),
					CopyButton(h, { key: label, props: { value, label } }),
				)
		return h.details
			.attrs(sx(styles.setup))
			.children(
				h.summary.attrs(sx(ui.label, styles.summary)).children("Set up a runner"),
				h.div
					.attrs(sx(styles.steps))
					.children(
						hasKey
							? null
							: h.div
									.attrs(sx(styles.step))
									.children(
										h.p
											.attrs(sx(ui.body))
											.children(
												"Create a runner key from a CLI connected to this deployment. The key is shown once. Running this command again replaces the previous key.",
											),
										command(
											`checkfu environments create-runner-key --environment-id ${id}`,
											"Copy key creation command",
										),
									),
						h.div
							.attrs(sx(styles.step))
							.children(
								h.p
									.attrs(sx(ui.body))
									.children(
										"On your Docker host, set ",
										h.code.children("CHECKFU_RUNNER_KEY"),
										" to the runner key and ",
										h.code.children("CHECKFU_BASE_URL"),
										" to this deployment’s API URL. Start the runner on that host.",
									),
								command(
									`checkfu --base-url "$CHECKFU_BASE_URL" runner --environment ${id}`,
									"Copy runner startup command",
								),
							),
					),
			)
	},
})
