import * as stylex from "@stylexjs/stylex"
import { color, font, radius, screen, shadow, space } from "./tokens.stylex.ts"

export const copyStyles = stylex.create({
	host: { display: "contents" },
	toast: {
		pointerEvents: "none",
		position: "fixed",
		insetInlineStart: { default: space.xl, [screen.sm]: "auto" },
		insetInlineEnd: space.xl,
		insetBlockEnd: space.xl,
		zIndex: 50,
		width: "fit-content",
		maxWidth: "calc(100% - 2rem)",
		borderRadius: radius.md,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		backgroundColor: color.background,
		paddingInline: space.lg,
		paddingBlock: space.md,
		fontFamily: font.sans,
		color: color.foreground,
		boxShadow: shadow.sm,
	},
})
