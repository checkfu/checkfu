import { ABSOLUTE_MOUNT_PATH, MAX_MOUNT_PATH_LENGTH } from "./PathSegment.ts"

export const MAX_BRANCH_NAME_LENGTH = 255
export const REPOSITORY_MOUNT_ROOT = "/workspace"
export const REPOSITORY_MOUNT_PATH = /^\/workspace\/\S+$/u
export const REPOSITORY_URL =
	/^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/u
export const REPOSITORY_URL_INPUT = new RegExp(`${REPOSITORY_URL.source.slice(0, -1)}/?$`, "u")
export const REPOSITORY_COMMIT = /^[0-9a-f]{40}$/u

/** The form a repository's URL is stored in, without the ending that GitHub's clone button or a browser adds. */
export const canonicalRepositoryUrl = (url: string): string =>
	url.replace(/\/$/u, "").replace(/\.git$/u, "")

export const isRepositoryName = (url: string): boolean => {
	const name = url.slice(url.lastIndexOf("/") + 1)
	return name !== "" && name !== "." && name !== ".." && !name.endsWith(".git")
}

export const isBranchName = (name: string): boolean =>
	Array.from({ length: name.length }, (_, index) => name.charCodeAt(index)).every(
		(code) => code > 0x20 && code !== 0x7f && !"~^:?*[\\".includes(String.fromCharCode(code)),
	) &&
	!/\s/u.test(name) &&
	!name.includes("..") &&
	!name.includes("@{") &&
	name !== "@" &&
	name !== "HEAD" &&
	!name.startsWith("-") &&
	!name.endsWith(".") &&
	name.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"))

export const isRepositoryBranch = (value: string): boolean =>
	value.length <= MAX_BRANCH_NAME_LENGTH && isBranchName(value)

export const isRepositoryUrl = (value: string): boolean =>
	value.length <= MAX_MOUNT_PATH_LENGTH && REPOSITORY_URL.test(value) && isRepositoryName(value)

export const isRepositoryMountPath = (value: string): boolean =>
	value.length <= MAX_MOUNT_PATH_LENGTH &&
	ABSOLUTE_MOUNT_PATH.test(value) &&
	REPOSITORY_MOUNT_PATH.test(value)
