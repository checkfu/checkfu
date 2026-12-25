import * as stylex from "@stylexjs/stylex"

import { color, font, radius, screen, space } from "@checkfu/ui/tokens.stylex"

export const toolStyles = stylex.create({
	stack: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.xs,
	},
	permissionFields: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
		borderLeftStyle: "solid",
		borderLeftWidth: 1,
		borderLeftColor: color.border,
		paddingLeft: space.lg,
	},
	toolRule: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "flex-end",
		gap: space.md,
	},
	toolRuleName: {
		flex: "1 1 9rem",
		minWidth: 0,
	},
	previewToggle: { alignSelf: "flex-start" },
	previewResults: { width: "100%", minWidth: 0 },
	operationsToggle: {
		cursor: "pointer",
		color: color.mutedText,
		fontSize: font.control,
		paddingBlock: space.sm,
	},
	operation: {
		display: "grid",
		gridTemplateColumns: {
			default: "minmax(0, 1fr)",
			[screen.md]: "minmax(0, 1fr) minmax(0, 1.4fr) 5rem",
		},
		gap: space.sm,
		paddingBlock: space.sm,
		overflowWrap: "anywhere",
		borderTop: `1px solid ${color.border}`,
	},
	previewList: {
		display: "grid",
		margin: 0,
		padding: 0,
		width: "100%",
		listStyleType: "none",
	},
	previewItem: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "flex-start",
		justifyContent: "space-between",
		gap: space.sm,
		paddingBlock: space.sm,
		overflowWrap: "anywhere",
		borderTop: `1px solid ${color.border}`,
	},
	previewSchema: { display: "grid", gap: space.sm, minWidth: 0, paddingBottom: space.md },
	previewJson: {
		maxHeight: "16rem",
		margin: 0,
		padding: space.md,
		border: `1px solid ${color.border}`,
		borderRadius: radius.md,
		fontSize: font.control,
		overflow: "auto",
		whiteSpace: "pre-wrap",
		overflowWrap: "anywhere",
	},
	row: {
		display: "flex",
		alignItems: "flex-end",
		gap: space.md,
	},
	serverFields: {
		display: "grid",
		alignItems: "start",
		gap: space.md,
		gridTemplateColumns: {
			default: "minmax(0, 12rem) minmax(0, 1fr) auto",
			[screen.compact]: "minmax(0, 1fr) auto",
		},
	},
	// An error under one field leaves the fields beside it in place.
	topAligned: { alignItems: "flex-start" },
	// A field is its label, a gap and the input. This puts a button at the height of the input.
	besideField: { marginTop: `calc(1.25rem + ${space.sm})` },
	serverName: {
		gridColumn: { default: null, [screen.compact]: "1 / -1" },
	},
	toolCard: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
		borderRadius: radius.md,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.lg,
	},
	field: {
		width: "12rem",
	},
	toolSummary: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
	},
	description: {
		display: "block",
		color: color.mutedText,
	},
})
