import * as stylex from "@stylexjs/stylex"
import { color, font, screen, space } from "./tokens.stylex.ts"

export const headerStyles = stylex.create({
	header: { display: "flex", flexDirection: "column", gap: space.lg },
	row: {
		minHeight: 44,
		paddingBlock: space.md,
		borderBottomWidth: 1,
		borderBottomStyle: "solid",
		borderBottomColor: color.border,
		display: "flex",
		flexWrap: "wrap",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.lg,
	},
	body: {
		display: "flex",
		flexDirection: "column",
		gap: space.xs,
		minWidth: 0,
		// on a phone, wide actions go below the title instead of squeezing it
		flex: { default: "1 1 6rem", [screen.compact]: "1 1 12rem" },
	},
	titleRow: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.control },
	title: {
		minWidth: 0,
		overflowWrap: "anywhere",
		fontSize: font.body,
		lineHeight: "1.25rem",
		letterSpacing: "-0.01em",
		fontWeight: 600,
	},
	id: { display: "flex", alignItems: "center", gap: space.xs },
	actions: {
		display: "flex",
		flexShrink: 0,
		flexWrap: "wrap",
		maxWidth: "100%",
		alignItems: "center",
		gap: space.md,
	},
	facts: {
		display: "grid",
		gridTemplateColumns: "fit-content(40%) minmax(0, 1fr)",
		columnGap: "2rem",
		rowGap: space.control,
	},
	term: { minWidth: 0, overflowWrap: "anywhere" },
	value: { minWidth: 0, overflowWrap: "break-word" },
})
