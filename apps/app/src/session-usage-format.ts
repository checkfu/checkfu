export const dollars = new Intl.NumberFormat("en-US", {
	style: "currency",
	currency: "USD",
	maximumFractionDigits: 6,
})
export const usd = (micro: number) => dollars.format(micro / 1_000_000)

export const providerReceiptScope = "Provider requests made outside Checkfu are excluded."
