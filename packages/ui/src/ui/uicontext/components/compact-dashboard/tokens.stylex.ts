import * as stylex from "@stylexjs/stylex"

export const color = stylex.defineVars({
	background: "light-dark(oklch(1 0 0), oklch(0.185 0 0))",
	foreground: "light-dark(oklch(0.145 0 0), oklch(0.92 0 0))",
	primary: "light-dark(oklch(0.205 0 0), oklch(0.922 0 0))",
	onPrimary: "light-dark(oklch(0.985 0 0), oklch(0.205 0 0))",
	muted: "light-dark(oklch(0.97 0 0), oklch(0.255 0 0))",
	mutedText: "light-dark(oklch(0.5 0 0), oklch(0.66 0 0))",
	accent: "light-dark(oklch(0.955 0 0), oklch(0.285 0 0))",
	danger: "light-dark(oklch(0.55 0.19 27), oklch(0.66 0.17 25))",
	border: "light-dark(oklch(0.922 0 0), oklch(1 0 0 / 10%))",
	input: "light-dark(oklch(0.898 0 0), oklch(1 0 0 / 14%))",
	controlBackground: "light-dark(transparent, oklch(1 0 0 / 4.2%))",
	outlineBackground: "light-dark(oklch(1 0 0), oklch(1 0 0 / 4.2%))",
	outlineBorder: "light-dark(oklch(0.922 0 0), oklch(1 0 0 / 14%))",
	focus: "light-dark(oklch(0.708 0 0), oklch(0.556 0 0))",
	green: "light-dark(#1c3829, #b5e0c4)",
	greenSurface: "light-dark(#dbeddb, rgb(45 85 64 / 0.45))",
	yellow: "light-dark(#402c1b, #f0d8a8)",
	yellowSurface: "light-dark(#fdecc8, rgb(137 99 42 / 0.4))",
	blue: "light-dark(#183347, #b9d6e8)",
	blueSurface: "light-dark(#d3e5ef, rgb(43 81 105 / 0.45))",
	red: "light-dark(#5d1715, #f0b8b2)",
	redSurface: "light-dark(#ffe2dd, rgb(110 54 48 / 0.45))",
	gray: "light-dark(#32302c, rgb(255 255 255 / 0.7))",
	graySurface: "light-dark(#e3e2e0, rgb(255 255 255 / 0.1))",
})

export const font = stylex.defineVars({
	sans: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif, "Apple Color Emoji", "Segoe UI Emoji"',
	mono: 'ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
	meta: "11px",
	xs: "0.75rem",
	control: "13px",
	sm: "0.875rem",
	body: "15px",
	base: "1rem",
	lg: "1.125rem",
})

export const space = stylex.defineVars({
	half: "0.125rem",
	xs: "0.25rem",
	sm: "0.375rem",
	md: "0.5rem",
	control: "0.625rem",
	lg: "0.75rem",
	xl: "1rem",
	page: "1.25rem",
	xxl: "1.5rem",
})

export const radius = stylex.defineVars({
	xs: "0.25rem",
	sm: "0.4375rem",
	md: "0.53125rem",
	lg: "0.625rem",
	full: "9999px",
})

export const shadow = stylex.defineVars({
	sm: "0 1px 3px rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)",
})

export const motion = stylex.defineVars({
	fast: { default: "120ms", "@media (prefers-reduced-motion: reduce)": "0ms" },
	ease: "cubic-bezier(0.25, 0.6, 0.3, 1)",
})

export const screen = stylex.defineConsts({
	compact: "@media (width < 40rem)",
	sm: "@media (min-width: 40rem)",
	beforeMd: "@media (width < 48rem)",
	md: "@media (min-width: 48rem)",
})
