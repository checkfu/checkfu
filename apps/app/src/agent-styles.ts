import * as stylex from "@stylexjs/stylex"

import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"

export const agentStyles = stylex.create({
	root: { display: "contents" },
	form: {
		maxWidth: "42rem",
	},
	fields: {
		minWidth: "0",
		display: "flex",
		flexDirection: "column",
		rowGap: space.xl,
	},
	row: {
		display: "flex",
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
	preformatted: {
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		backgroundColor: `color-mix(in oklab, ${color.muted} 40%, transparent)`,
		padding: space.xl,
		fontSize: font.control,
		whiteSpace: "pre-wrap",
	},
	action: {
		marginTop: space.md,
	},
	body: {
		marginBottom: space.xxl,
	},
})

export const toolStyles = stylex.create({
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
	row: {
		display: "flex",
		alignItems: "flex-end",
		gap: space.md,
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

export const sourceStyles = stylex.create({
	row: {
		display: "inline-flex",
		gap: space.xs,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		backgroundColor: `color-mix(in oklab, ${color.muted} 60%, transparent)`,
		padding: space.half,
	},
	editor: {
		maxHeight: "32rem",
		minHeight: "16rem",
		resize: "vertical",
		backgroundColor: `color-mix(in oklab, ${color.muted} 25%, transparent)`,
		fontFamily: font.mono,
		fontSize: font.sm,
		lineHeight: "1.25rem",
	},
	stack: {
		minWidth: "0",
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
	},
	section: {
		minWidth: "0",
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		backgroundColor: `color-mix(in oklab, ${color.muted} 30%, transparent)`,
	},
	description: {
		padding: space.xl,
		fontSize: font.sm,
		lineHeight: "1.25rem",
		color: color.mutedText,
	},
	toolbar: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		borderBottomStyle: "solid",
		borderBottomWidth: 1,
		borderBottomColor: color.border,
		paddingInline: space.xl,
		paddingBlock: space.md,
	},
	preview: {
		maxHeight: "32rem",
		overflow: "auto",
		padding: space.xl,
		fontSize: font.control,
	},
	visualEditor: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.page,
	},
})

export const integrationStyles = stylex.create({
	section: {
		maxWidth: "48rem",
		display: "flex",
		flexDirection: "column",
		rowGap: space.xl,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.page,
	},
	description: {
		marginTop: space.xs,
		fontSize: font.sm,
		lineHeight: "1.25rem",
		color: color.mutedText,
	},
	panel: {
		minWidth: "0",
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		backgroundColor: `color-mix(in oklab, ${color.muted} 30%, transparent)`,
	},
	toolbar: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
		borderBottomStyle: "solid",
		borderBottomWidth: 1,
		borderBottomColor: color.border,
		paddingInline: space.lg,
		paddingBlock: space.md,
	},
	row: {
		display: "flex",
		gap: space.xs,
	},
	exampleInstructions: {
		borderBottomStyle: "solid",
		borderBottomWidth: 1,
		borderBottomColor: color.border,
		paddingInline: space.xl,
		paddingBlock: space.md,
		fontSize: font.xs,
		lineHeight: "1rem",
		color: color.mutedText,
	},
	preview: {
		maxHeight: "32rem",
		overflow: "auto",
		padding: space.xl,
		fontSize: font.control,
	},
})
