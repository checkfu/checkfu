import * as stylex from "@stylexjs/stylex"
import { font, space } from "./tokens.stylex.ts"

export const headerStyles = stylex.create({
	header: { display: "flex", flexDirection: "column", gap: space.md, paddingBottom: space.md },
	row: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "flex-start",
		justifyContent: "space-between",
		gap: space.lg,
	},
	body: { display: "flex", flexDirection: "column", gap: space.xs, minWidth: 0, flex: "1 1 20rem" },
	titleRow: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.control },
	title: {
		minWidth: 0,
		overflow: "hidden",
		textOverflow: "ellipsis",
		whiteSpace: "nowrap",
		fontSize: font.lg,
		lineHeight: "1.5rem",
		fontWeight: 500,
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
