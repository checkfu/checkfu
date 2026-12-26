import * as stylex from "@stylexjs/stylex"

import { color, font, radius, screen, space } from "@checkfu/ui/tokens.stylex"

export const agentStyles = stylex.create({
	root: { display: "contents" },
	headingGroup: { display: "grid", gap: space.md },
	sectionNav: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "center",
		gap: space.lg,
		borderBottom: `1px solid ${color.border}`,
	},
	sectionLink: {
		display: "inline-flex",
		alignItems: "center",
		minHeight: "2.5rem",
		borderBottomWidth: 2,
		borderBottomStyle: "solid",
		borderBottomColor: "transparent",
		marginBottom: -1,
		color: { default: color.mutedText, ":hover": color.foreground },
		fontSize: font.control,
		fontWeight: 500,
		textDecorationLine: "none",
	},
	sectionLinkActive: { color: color.foreground, borderBottomColor: color.primary, fontWeight: 600 },
	form: {
		maxWidth: "55rem",
	},
	fields: {
		minWidth: "0",
		display: "flex",
		flexDirection: "column",
		rowGap: space.xl,
	},
	formSection: {
		display: "grid",
		gap: space.lg,
		borderTopWidth: 1,
		borderTopStyle: "solid",
		borderTopColor: color.border,
		paddingBlock: space.lg,
	},
	formDefinition: {
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.lg,
		backgroundColor: `color-mix(in oklab, ${color.muted} 35%, ${color.background})`,
		padding: space.lg,
	},
	fieldPair: {
		display: "grid",
		alignItems: "start",
		gap: space.lg,
		gridTemplateColumns: {
			default: "minmax(0, 1fr)",
			[screen.md]: "repeat(2, minmax(0, 1fr))",
		},
	},
	modelField: { display: "grid", gap: space.sm, minWidth: 0 },
	prompt: { minHeight: "7rem" },
	sectionTitle: { fontWeight: 600, letterSpacing: "-0.015em" },
	formActions: {
		position: "sticky",
		bottom: 0,
		zIndex: 1,
		display: "flex",
		justifyContent: "flex-end",
		flexWrap: "wrap",
		gap: space.md,
		paddingBlock: space.lg,
		borderTop: `1px solid ${color.border}`,
		backgroundColor: color.background,
	},
	row: {
		display: "flex",
		flexWrap: "wrap",
		gap: space.md,
	},
	link: {
		marginLeft: space.md,
		textDecorationLine: "underline",
	},
	section: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
	},
	resourceLinks: {
		display: "grid",
		gap: space.sm,
		padding: 0,
		margin: 0,
		listStyle: "none",
		overflowWrap: "anywhere",
	},
	definition: {
		display: "grid",
		alignItems: "start",
		gap: space.xxl,
		gridTemplateColumns: {
			default: "minmax(0, 1fr)",
			"@media (min-width: 62rem)": "minmax(0, 1.9fr) minmax(16rem, 1fr)",
		},
	},
	facts: {
		minWidth: 0,
		display: "grid",
		gap: space.lg,
		borderRadius: radius.lg,
		backgroundColor: `color-mix(in oklab, ${color.muted} 40%, transparent)`,
		padding: space.lg,
	},
	preformatted: {
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		backgroundColor: `color-mix(in oklab, ${color.muted} 40%, transparent)`,
		padding: space.xl,
		fontSize: font.control,
		whiteSpace: "pre-wrap",
		overflowWrap: "anywhere",
	},
	action: {
		marginTop: space.md,
	},
})

export const toolFormStyles = stylex.create({
	section: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.xl,
	},
})

/** A new row takes the focus from the button that added it. */
export const addServerId = "agent-add-server"
export const addCustomToolId = "agent-add-custom-tool"
