import * as stylex from "@stylexjs/stylex"
import type { StyleXStyles } from "@stylexjs/stylex"

export type Style = StyleXStyles

export const sx = (...styles: ReadonlyArray<Style | false | undefined>) => stylex.attrs(...styles)
