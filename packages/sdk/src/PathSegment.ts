export * from "./MountPath.ts"

export const SINGLE_PATH_SEGMENT_MESSAGE =
	'must be a single non-empty path segment (not "." or "..")'

export const isSinglePathSegment = (value: string): boolean =>
	value.length > 0 &&
	value.isWellFormed() &&
	value !== "." &&
	value !== ".." &&
	!value.includes("/") &&
	!value.includes("\\")

export const SLASHED_PATH_PARAMETERS: ReadonlySet<string> = new Set(["model_id"])

export const PATH_VALUE_MESSAGE = 'must be non-empty and not "." or ".."'

export const isPathParameterValue = (name: string, value: string): boolean =>
	SLASHED_PATH_PARAMETERS.has(name)
		? value.length > 0 && value.isWellFormed() && value !== "." && value !== ".."
		: isSinglePathSegment(value)

export const pathParameterMessage = (name: string, value: string): string =>
	value === ""
		? "it is empty"
		: SLASHED_PATH_PARAMETERS.has(name)
			? PATH_VALUE_MESSAGE
			: SINGLE_PATH_SEGMENT_MESSAGE
