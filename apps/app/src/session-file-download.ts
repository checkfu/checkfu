export async function downloadSessionFile(id: string, filename: string, signal: AbortSignal) {
	if (signal.aborted) {
		return { error: null, stale: false }
	}
	const url = `/v1/files/${encodeURIComponent(id)}/content`
	const response = await fetch(url, { method: "HEAD", signal }).catch(() => null)
	if (signal.aborted) {
		return { error: null, stale: false }
	}
	if (response?.status === 401) {
		return { error: "Sign in again to download saved files.", stale: false }
	}
	if (response?.status === 404) {
		return { error: `${filename} is no longer available.`, stale: true }
	}
	if (response?.ok !== true) {
		return { error: `Could not check ${filename}. Try downloading it again.`, stale: false }
	}
	const link = document.createElement("a")
	link.href = url
	link.download = ""
	document.body.append(link)
	link.click()
	link.remove()
	return { error: null, stale: false }
}
