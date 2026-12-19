import { MAX_ARTIFACT_PATH_LENGTH } from "./Limits.ts"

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

export const pathParameterMessage = (name: string): string =>
	SLASHED_PATH_PARAMETERS.has(name) ? PATH_VALUE_MESSAGE : SINGLE_PATH_SEGMENT_MESSAGE

const PATH_EXCLUDED = String.raw`/\\\u0000-\u001f\u007f-\u009f\u2028\u2029`
const PATH_SEGMENT = String.raw`(?:[^.${PATH_EXCLUDED}][^${PATH_EXCLUDED}]*|\.[^.${PATH_EXCLUDED}][^${PATH_EXCLUDED}]*|\.\.[^${PATH_EXCLUDED}]+)`
export const ARTIFACT_PATH = new RegExp(String.raw`^${PATH_SEGMENT}(?:/${PATH_SEGMENT})*$`, "u")

export const ARTIFACT_FILE_NAME = new RegExp(String.raw`^${PATH_SEGMENT}$`, "u")

export const MAX_MOUNT_PATH_LENGTH = 1024
const SEGMENT_CHAR = String.raw`[^/\\\u0000-\u001f\u007f-\u009f]`
const SEGMENT_START = String.raw`[^/\\.\u0000-\u001f\u007f-\u009f]`
const NAMED_SEGMENT = String.raw`(?:${SEGMENT_START}${SEGMENT_CHAR}*|\.${SEGMENT_START}${SEGMENT_CHAR}*|\.\.${SEGMENT_CHAR}+)`
export const ABSOLUTE_MOUNT_PATH = new RegExp(`^(?:/${NAMED_SEGMENT})+$`, "u")
export const ARTIFACT_MOUNT_ROOT = "/mnt/artifacts"

/** The directory name a resource mounts under when no path is given: its name in lower case with dashes, or the fallback. */
export const mountSegment = (name: string, fallback: string): string => {
	const slug = name
		.toLowerCase()
		.replaceAll(/[^\p{L}\p{N}]+/gu, "-")
		.replaceAll(/^-+|-+$/gu, "")
	return slug.length === 0 ? fallback : slug
}
export const MAX_ARTIFACT_MOUNT_NAME_CODE_POINTS = Math.floor(
	(MAX_MOUNT_PATH_LENGTH - ARTIFACT_MOUNT_ROOT.length - 1) / 2,
)
export const FILE_MOUNT_ROOT = "/mnt/session/uploads"
export const MAX_FILE_MOUNT_RELATIVE_LENGTH = MAX_MOUNT_PATH_LENGTH - FILE_MOUNT_ROOT.length - 1

export const isRelativeFileMountPath = (value: string): boolean =>
	value.length <= MAX_FILE_MOUNT_RELATIVE_LENGTH &&
	Array.from(value).length <= MAX_ARTIFACT_PATH_LENGTH &&
	value.isWellFormed() &&
	ARTIFACT_PATH.test(value)

/** A mount path relative to the uploads directory; the full path a session reads back is accepted too. */
export const relativeFileMountPath = (fileId: string, path?: string | null): string | undefined =>
	path === null
		? fileId
		: path?.startsWith(`${FILE_MOUNT_ROOT}/`)
			? path.slice(FILE_MOUNT_ROOT.length + 1)
			: path?.replace(/^\//u, "")

export const normalizeFileMount = <Id extends string>({
	mount_path,
	...file
}: {
	readonly type: "file"
	readonly file_id: Id
	readonly mount_path?: string | null
}) => {
	const path = relativeFileMountPath(file.file_id, mount_path)
	return path === undefined ? file : { ...file, mount_path: path }
}

export const isArtifactMountName = (value: string): boolean =>
	Array.from(value).length <= MAX_ARTIFACT_MOUNT_NAME_CODE_POINTS &&
	value.isWellFormed() &&
	ARTIFACT_FILE_NAME.test(value)

/** Whether a value is a file path inside an artifact version, such as `docs/index.html`. */
export const isArtifactPath = (value: string): boolean =>
	value.length > 0 &&
	Array.from(value).length <= MAX_ARTIFACT_PATH_LENGTH &&
	value.isWellFormed() &&
	ARTIFACT_PATH.test(value)
