/** The model workerd tests run on: one its provider has announced no end for, since a retired model is refused. */
export const TEST_MODEL = "gpt-6-luna"

/** The catalog's price of `TEST_MODEL` in US dollars per million tokens. */
export const TEST_MODEL_PRICE = { input: 0.1, output: 0.5 } as const

/** What a request to `TEST_MODEL` with this usage costs, in millionths of a US dollar. */
export const testModelCost = (inputTokens: number, outputTokens: number): number =>
	Math.ceil(inputTokens * TEST_MODEL_PRICE.input + outputTokens * TEST_MODEL_PRICE.output)

/** A second model for tests that switch away from `TEST_MODEL`. */
export const OTHER_TEST_MODEL = "gpt-6.1-terra"
