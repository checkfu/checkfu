export const retainedRelease = {
	revision: "218711e954f8225e2b3a12270a56763bcb526416",
	baselineSha256: "b4ccd663c76f0af033934bdf36b143ff4130710731bd26c5d40d25cdec583885",
} as const

// The release whose state the candidate must upgrade and read again after rollback.
export const upgradeFrom = retainedRelease.revision
