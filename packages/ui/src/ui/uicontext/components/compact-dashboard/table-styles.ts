import * as stylex from "@stylexjs/stylex"
import { color, font, motion, radius, screen, space } from "./tokens.stylex.ts"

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
		height: 32,
		paddingInline: space.md,
		textAlign: "left",
		verticalAlign: "middle",
		fontSize: font.xs,
		lineHeight: "1rem",
		fontWeight: 500,
		whiteSpace: "nowrap",
		color: color.mutedText,
	},
	cell: {
		paddingInline: space.md,
		paddingBlock: 7,
		verticalAlign: "middle",
		whiteSpace: "nowrap",
	},
	// a row that is on its way: a bar as high as a chip, the tallest thing a cell holds, so the row has its own height
	pending: {
		display: "block",
		// a stacked row lays its cells in a grid, which takes a little less of each
		height: { default: "1.375rem", [screen.compact]: "1.28rem" },
		width: "6rem",
		borderRadius: radius.md,
		backgroundColor: color.accent,
	},
	empty: { paddingBlock: 48, textAlign: "center", whiteSpace: "normal", color: color.mutedText },
	detail: { whiteSpace: "normal" },
	hiddenRow: { display: "none" },
	stackedTable: { display: { default: "table", [screen.compact]: "block" } },
	stackedHead: {
		position: { default: "static", [screen.compact]: "absolute" },
		width: { default: "auto", [screen.compact]: 1 },
		height: { default: "auto", [screen.compact]: 1 },
		overflow: { default: "visible", [screen.compact]: "hidden" },
		clipPath: { default: "none", [screen.compact]: "inset(50%)" },
	},
	stackedBody: { display: { default: "table-row-group", [screen.compact]: "block" } },
	stackedRow: {
		display: { default: "table-row", [screen.compact]: "grid" },
		// a long second cell wraps and leaves the first one room
		gridTemplateColumns: {
			default: "none",
			[screen.compact]: "minmax(0, 1fr) fit-content(60%)",
		},
		alignItems: { default: "normal", [screen.compact]: "start" },
		gap: { default: "normal", [screen.compact]: space.sm },
		paddingBlock: { default: 0, [screen.compact]: space.lg },
	},
	stackedCell: {
		paddingBlock: { default: 7, [screen.compact]: 0 },
		paddingInline: { default: space.md, [screen.compact]: 0 },
		whiteSpace: { default: "nowrap", [screen.compact]: "normal" },
		overflowWrap: { default: "normal", [screen.compact]: "anywhere" },
	},
	stackedName: {
		display: { default: "none", [screen.compact]: "inline" },
		color: color.mutedText,
	},
	stackedEmpty: { gridColumn: { default: "auto", [screen.compact]: "1 / -1" } },
})
