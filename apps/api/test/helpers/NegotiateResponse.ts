import { MIMEType } from "node:util"

interface Representation {
	readonly type: string
	readonly body: BodyInit
}

// These fixtures use bare media ranges with optional quality weights.
const RANGE =
	/^(\*\/\*|[a-z0-9.+-]+\/(?:\*|[a-z0-9.+-]+))(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/iu

export const negotiateResponse = (request: Request, offers: ReadonlyArray<Representation>) => {
	const accept = request.headers.get("accept") ?? "*/*"
	const weights = new Map(
		accept.split(",").map((item) => {
			const [, range, weight = "1"] = RANGE.exec(item.trim()) ?? []
			if (range === undefined) {
				throw new Error(`Invalid fixture Accept range: ${item}`)
			}
			return [range.toLowerCase(), Number(weight)] as const
		}),
	)
	let selected: Representation | undefined
	let quality = 0
	for (const offer of offers) {
		const media = new MIMEType(offer.type)
		const value =
			weights.get(media.essence) ?? weights.get(`${media.type}/*`) ?? weights.get("*/*") ?? 0
		if (value > quality) {
			selected = offer
			quality = value
		}
	}
	return selected === undefined
		? new Response("No acceptable representation.", { status: 406 })
		: new Response(selected.body, { headers: { "content-type": selected.type } })
}
