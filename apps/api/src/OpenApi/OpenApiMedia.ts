const MEDIA_TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+"
const QUOTED_MEDIA_VALUE = String.raw`"(?:[\t !#-\[\]-~\x80-\xff]|\\[\t -~\x80-\xff])*"`
const MEDIA_PARAMETER = String.raw`[ \t]*;[ \t]*(${MEDIA_TOKEN})=(?:${MEDIA_TOKEN}|${QUOTED_MEDIA_VALUE})`
const MEDIA_TYPE = new RegExp(
	String.raw`^${MEDIA_TOKEN}/${MEDIA_TOKEN}(?:${MEDIA_PARAMETER})*$`,
	"u",
)
const MEDIA_PARAMETERS = new RegExp(MEDIA_PARAMETER, "gu")

export const hasSingleMediaType = (value: string): boolean => {
	if (!MEDIA_TYPE.test(value)) {
		return false
	}
	// MIMEType keeps only the first value for duplicate parameters.
	const names = new Set<string>()
	for (const match of value.matchAll(MEDIA_PARAMETERS)) {
		const name = match[1]?.toLowerCase()
		if (name === undefined || names.has(name)) {
			return false
		}
		names.add(name)
	}
	return true
}
