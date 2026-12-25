import type { LayerObjects } from "../../src/Workspace/EnvironmentLayers.ts"

const etagOf = (bytes: Uint8Array) => `etag-${new TextDecoder().decode(bytes)}`

/** Object storage in memory, with the conditional writes of R2. */
export const memoryLayerObjects = () => {
	const objects = new Map<string, Uint8Array>()
	const uploaded = new Map<string, Date>()
	const conditionalWrites: Array<{ readonly body: string; readonly at: number }> = []
	const layerObjects: LayerObjects = {
		read: (key) => Promise.resolve(objects.get(key) ?? null),
		write: (key, bytes) => {
			objects.set(key, bytes)
			return Promise.resolve()
		},
		remove: (key) => {
			objects.delete(key)
			return Promise.resolve()
		},
		head: (key) => {
			const bytes = objects.get(key)
			return Promise.resolve(
				bytes === undefined
					? null
					: {
							etag: etagOf(bytes),
							size: bytes.byteLength,
							uploaded: uploaded.get(key) ?? new Date(),
						},
			)
		},
		writeIf: (key, body, etag) => {
			conditionalWrites.push({ body, at: Date.now() })
			const present = objects.get(key)
			if ((present === undefined ? null : etagOf(present)) !== etag) {
				return Promise.resolve(null)
			}
			const bytes = new TextEncoder().encode(body)
			objects.set(key, bytes)
			uploaded.set(key, new Date())
			return Promise.resolve(etagOf(bytes))
		},
	}
	return { objects, uploaded, conditionalWrites, layerObjects }
}
