export async function downloadSavedFile(id: string, filename: string, signal: AbortSignal) {
	if (signal.aborted) {
		return null
	}
	const url = `/v1/files/${encodeURIComponent(id)}/content`
	const response = await fetch(url, { method: "HEAD", cache: "no-store", signal }).catch(() => null)
	if (signal.aborted) {
		return null
	}
	if (response?.status === 401) {
		return { message: "Sign in again to download saved files.", stale: false, signedOut: true }
	}
	if (response?.status === 404) {
		return { message: `${filename} is no longer available.`, stale: true, signedOut: false }
	}
	if (response?.ok !== true) {
		return {
			message: `Could not check ${filename}. Try downloading it again.`,
			stale: false,
			signedOut: false,
		}
	}
	const link = document.createElement("a")
	link.href = url
	link.download = ""
	document.body.append(link)
	link.click()
	link.remove()
	return null
}
