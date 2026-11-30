import * as stylex from "@stylexjs/stylex"
import { color, font, motion, space } from "./tokens.stylex.ts"

export const tableStyles = stylex.create({
	viewport: { position: "relative", width: "100%", overflowX: "auto" },
	table: { width: "100%", captionSide: "bottom", fontSize: font.sm, lineHeight: "1.25rem" },
	row: {
		borderBottomWidth: 1,
		borderBottomStyle: "solid",
		borderBottomColor: color.border,
		transitionProperty: "background-color",
		transitionDuration: motion.fast,
	},
	bodyRow: {
		borderBottomWidth: { default: 1, ":last-child": 0 },
		backgroundColor: {
			default: null,
			":hover": `color-mix(in oklab, ${color.muted} 50%, transparent)`,
		},
	},
	staticRow: { backgroundColor: { default: null, ":hover": "transparent" } },
	heading: {
		height: 40,
		paddingInline: space.md,
		textAlign: "left",
		verticalAlign: "middle",
		fontSize: font.xs,
		lineHeight: "1rem",
		fontWeight: 400,
		whiteSpace: "nowrap",
		color: color.mutedText,
	},
	cell: {
		paddingInline: space.md,
		paddingBlock: 14,
		verticalAlign: "middle",
		whiteSpace: "nowrap",
	},
	empty: { paddingBlock: 48, textAlign: "center", whiteSpace: "normal", color: color.mutedText },
})
