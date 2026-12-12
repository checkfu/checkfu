import * as stylex from "@stylexjs/stylex"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"

export const styles = stylex.create({
	section: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
	},
	toolbar: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "flex-end",
		justifyContent: "space-between",
		gap: space.lg,
	},
	form: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "flex-end",
		gap: space.md,
	},
	field: {
		width: "6rem",
	},
	stack: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
	},
	fileHeader: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "baseline",
		justifyContent: "space-between",
		gap: space.md,
	},
	heading: {
		minWidth: "0",
		overflowWrap: "anywhere",
		fontFamily: font.mono,
		fontSize: font.xs,
		lineHeight: "1rem",
		fontWeight: 500,
	},
	description: {
		display: "flex",
		alignItems: "baseline",
		gap: space.lg,
		fontSize: font.xs,
		lineHeight: "1rem",
		color: color.mutedText,
	},
	downloadLink: {
		fontWeight: 500,
		color: color.foreground,
		textDecorationLine: { default: null, ":hover": "underline" },
	},
	preview: {
		maxHeight: "32rem",
		overflow: "auto",
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		backgroundColor: `color-mix(in oklab, ${color.muted} 40%, transparent)`,
		padding: space.xl,
		fontFamily: font.mono,
		fontSize: font.control,
	},
	image: {
		alignSelf: "flex-start",
		maxHeight: "32rem",
		maxWidth: "100%",
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		backgroundColor: `color-mix(in oklab, ${color.muted} 40%, transparent)`,
		objectFit: "contain",
	},
})
