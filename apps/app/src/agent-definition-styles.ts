import * as stylex from "@stylexjs/stylex"

import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"

export const sourceStyles = stylex.create({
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
})
