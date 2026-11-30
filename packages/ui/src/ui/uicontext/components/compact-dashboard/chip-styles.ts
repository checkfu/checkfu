import * as stylex from "@stylexjs/stylex"
import { color, font, radius, space } from "./tokens.stylex.ts"

const pulse = stylex.keyframes({
	"50%": { opacity: 0.35 },
})

export const chipStyles = stylex.create({
	root: {
		display: "inline-flex",
		width: "fit-content",
		alignItems: "center",
		gap: space.sm,
		borderRadius: radius.sm,
		paddingInline: space.sm,
		paddingBlock: space.half,
		fontSize: font.xs,
		lineHeight: 1.375,
		fontWeight: 500,
		whiteSpace: "nowrap",
	},
	dot: {
		width: 6,
		height: 6,
		borderRadius: radius.full,
		backgroundColor: "currentColor",
		opacity: 0.7,
		animationName: { default: null, "@media (prefers-reduced-motion: no-preference)": pulse },
		animationDuration: "1.6s",
		animationTimingFunction: "ease-in-out",
		animationIterationCount: "infinite",
	},
	green: { backgroundColor: color.greenSurface, color: color.green },
	yellow: { backgroundColor: color.yellowSurface, color: color.yellow },
	blue: { backgroundColor: color.blueSurface, color: color.blue },
	red: { backgroundColor: color.redSurface, color: color.red },
	gray: { backgroundColor: color.graySurface, color: color.gray },
	neutral: { backgroundColor: color.muted, color: color.mutedText },
})

export type Tone = "green" | "yellow" | "blue" | "red" | "gray" | "neutral"
