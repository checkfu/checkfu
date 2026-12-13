import { SessionId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "vitest"
import { modelUsageResource } from "../../src/Http/ModelUsageResources.ts"

describe("KL-001 usage ledger cache_read_input_tokens", () => {
	it.fails("KL-001: modelUsageResource surfaces non-zero cache_read_input_tokens from settled usage rows", () => {
		// ModelUsageResources.ts currently hardcodes cache_read_input_tokens: 0 because
		// SessionModelRequestPageItem aggregates prompt reads into input_tokens only.
		// Once cache_read_input_tokens is stored and mapped, this test will start passing
		// and fail CI until the expected-failure marker and file are removed.
		const resource = modelUsageResource(SessionId.make("sess_kl001"), {
			seq: 1,
			request_id: "req_kl001",
			turn: 1,
			provider: "openai",
			model: "gpt-4o-mini",
			status: "settled",
			pricing_json: "{}",
			input_tokens: 1500,
			output_tokens: 50,
			total_tokens: 1550,
			cost_micro_usd: 100,
			priced: true,
			cost_reported: false,
			started_at: 1_700_000_000_000,
			settled_at: 1_700_000_001_000,
		})
		expect(resource.usage?.cache_read_input_tokens).toBeGreaterThan(0)
	})
})
