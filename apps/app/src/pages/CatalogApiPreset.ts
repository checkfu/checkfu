import { actionDocument, apiSetup, openApi } from "@checkfu/integrations/api"
import type { OpenApiSourceFields } from "../effect-ui/OpenApiPreview.ts"

export function catalogApiPreset(
	service: string,
	options?:
		| { readonly source: "curated"; readonly action?: string }
		| { readonly source: "linked" },
): typeof OpenApiSourceFields.Type | undefined {
	const setup = apiSetup(service)
	if (setup === null) {
		return undefined
	}
	const settings = Object.fromEntries(
		setup.settings.flatMap(({ id, default: value }) => (value === undefined ? [] : [[id, value]])),
	)
	const action = options?.source === "curated" ? options.action : undefined
	const common = { name: service, operationIds: action ?? "" }
	if (options?.source !== "linked") {
		let document: ReturnType<typeof actionDocument>
		try {
			document = actionDocument(service, settings, action === undefined ? undefined : { action })
		} catch {
			document = null
		}
		if (document !== null) {
			return {
				...common,
				source: "json",
				address: "",
				json: JSON.stringify(document, null, 2),
				base: "",
			}
		}
	}
	if (options?.source === "curated" || setup.documentUrl === null) {
		return undefined
	}
	let base = ""
	try {
		base = openApi(service, settings)?.baseUrl ?? ""
	} catch {
		// An account-specific API base can be supplied in the editor.
	}
	return {
		...common,
		source: "url",
		address: setup.documentUrl,
		json: "",
		base,
		operationIds: setup.documentOperations?.join(", ") ?? "",
	}
}
