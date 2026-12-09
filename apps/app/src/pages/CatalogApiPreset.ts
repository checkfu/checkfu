import { actionDocument, apiSetup, openApi } from "@checkfu/integrations/api"
import type { OpenApiSourceFields } from "../effect-ui/OpenApiPreview.ts"

export function catalogApiPreset(
	service: string,
	options?:
		| {
				readonly source: "curated"
				readonly action?: string
				readonly settings?: Readonly<Record<string, string>>
		  }
		| { readonly source: "linked" },
): typeof OpenApiSourceFields.Type | undefined {
	const setup = apiSetup(service)
	if (setup === null) {
		return undefined
	}
	const supplied = options?.source === "curated" ? options.settings : undefined
	const settings = Object.fromEntries(
		setup.settings.flatMap(({ id, secret, default: fallback }) => {
			const value =
				secret === true || supplied === undefined || !Object.hasOwn(supplied, id)
					? fallback
					: supplied[id]
			return value === undefined ? [] : [[id, value]]
		}),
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
		...(setup.documentResponseSchemas === false ? { responseSchemas: false } : {}),
		...(setup.documentPathItem === undefined ? {} : { pathItem: setup.documentPathItem }),
		...(setup.documentOmitQueryParameters === undefined
			? {}
			: { omitQueryParameters: setup.documentOmitQueryParameters }),
	}
}
