// Use the same case and normalization rules in JS, SQLite and Postgres. Postgres text cannot hold NUL.
export const listingSearchKey = (text: string): string =>
	text.trim().toWellFormed().replaceAll("\0", "\uFFFD").normalize().toUpperCase()
