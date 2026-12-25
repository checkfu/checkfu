import * as stylex from "@stylexjs/stylex"
import { color, font, motion, radius, screen, space } from "./tokens.stylex.ts"

export const controlStyles = stylex.create({
	button: {
		display: "inline-flex",
		width: "fit-content",
		flexShrink: 0,
		alignItems: "center",
		justifyContent: "center",
		gap: space.sm,
		borderRadius: radius.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: { default: "transparent", ":focus-visible": color.focus },
		outlineWidth: { default: 0, ":focus-visible": 3 },
		outlineStyle: "solid",
		outlineColor: `color-mix(in oklab, ${color.focus} 50%, transparent)`,
		fontSize: font.sm,
		fontWeight: 500,
		lineHeight: "1.25rem",
		whiteSpace: "nowrap",
		userSelect: "none",
		cursor: "pointer",
		transitionProperty: "color, background-color, border-color",
		transitionDuration: motion.fast,
		transitionTimingFunction: motion.ease,
		pointerEvents: { default: null, ":disabled": "none" },
		opacity: { default: null, ":disabled": 0.5 },
	},
	primary: {
		backgroundColor: {
			default: color.primary,
			":hover": `color-mix(in oklab, ${color.primary} 80%, transparent)`,
		},
		color: color.onPrimary,
	},
	outline: {
		borderColor: { default: color.outlineBorder, ":focus-visible": color.focus },
		backgroundColor: { default: color.outlineBackground, ":hover": color.muted },
	},
	ghost: {
		backgroundColor: { default: "transparent", ":hover": color.muted },
		color: { default: null, ":hover": color.foreground },
	},
	danger: {
		backgroundColor: {
			default: `color-mix(in oklab, ${color.danger} 10%, transparent)`,
			":hover": `color-mix(in oklab, ${color.danger} 20%, transparent)`,
		},
		color: color.red,
	},
	md: { height: 32, paddingInline: space.control },
	sm: { height: 28, paddingInline: space.control, fontSize: font.control },
	icon: { height: 32, width: 32 },
	iconSm: { height: 28, width: 28 },
	iconXs: { height: 24, width: 24 },
	input: {
		width: "100%",
		minWidth: 0,
		borderRadius: radius.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: { default: color.input, ":focus-visible": color.focus },
		backgroundColor: color.controlBackground,
		paddingInline: space.control,
		fontSize: { default: font.base, [screen.md]: font.sm },
		lineHeight: { default: "1.5rem", [screen.md]: "1.25rem" },
		outlineWidth: { default: 0, ":focus-visible": 3 },
		outlineStyle: "solid",
		outlineColor: `color-mix(in oklab, ${color.focus} 50%, transparent)`,
		cursor: { default: null, ":disabled": "not-allowed" },
		opacity: { default: null, ":disabled": 0.5 },
		transitionProperty: "color, background-color, border-color",
		transitionDuration: motion.fast,
		transitionTimingFunction: motion.ease,
		"::placeholder": { color: color.mutedText },
	},
	invalid: {
		borderColor: color.danger,
		outlineWidth: 3,
		outlineColor: `color-mix(in oklab, ${color.danger} 20%, transparent)`,
	},
	line: { height: 32, paddingBlock: space.xs },
	multiline: { fieldSizing: "content", minHeight: 64, paddingBlock: space.md },
	field: { display: "grid", gap: space.sm },
	callout: {
		borderRadius: radius.md,
		borderWidth: 1,
		borderStyle: "solid",
		paddingInline: space.lg,
		paddingBlock: space.control,
		fontSize: font.control,
	},
	info: {
		borderColor: color.border,
		color: color.mutedText,
		backgroundColor: `color-mix(in oklab, ${color.muted} 50%, transparent)`,
	},
	error: {
		borderColor: `color-mix(in oklab, ${color.danger} 30%, transparent)`,
		color: color.danger,
		backgroundColor: `color-mix(in oklab, ${color.danger} 10%, transparent)`,
		// The API names the refused field on a line of its own.
		whiteSpace: "pre-line",
	},
})

export type ButtonVariant = "default" | "outline" | "ghost" | "destructive"
export type ButtonSize = "default" | "sm" | "icon" | "icon-sm" | "icon-xs"

export const buttonVariants = {
	default: controlStyles.primary,
	outline: controlStyles.outline,
	ghost: controlStyles.ghost,
	destructive: controlStyles.danger,
}

export const buttonSizes = {
	default: controlStyles.md,
	sm: controlStyles.sm,
	icon: controlStyles.icon,
	"icon-sm": controlStyles.iconSm,
	"icon-xs": controlStyles.iconXs,
}
