import { describe, expect, it } from "vitest"
import {
	describeEgress,
	operatorAllowlist,
	sessionAllowlists,
} from "../src/SelfHosted/SessionAllowlists.ts"

describe("a runner's egress", () => {
	it("follows each environment's networking when started without --allowed-hosts", () => {
		const operator = operatorAllowlist(undefined)
		expect(operator).toBeNull()
		const allowlists = sessionAllowlists(operator)
		allowlists.set("sesn_unrestricted", null)
		allowlists.set("sesn_limited", ["api.example.com"])
		expect(allowlists.of("sesn_unrestricted")).toBeNull()
		expect(allowlists.of("sesn_limited")).toEqual(["api.example.com"])
		expect(describeEgress(operator)).toBe(
			"egress: public hosts, narrowed by each environment's networking",
		)
	})

	it("narrows every session to --allowed-hosts, and an empty list blocks all egress", () => {
		const operator = operatorAllowlist(" github.com, ,api.example.com ")
		expect(operator).toEqual(["github.com", "api.example.com"])
		const allowlists = sessionAllowlists(operator)
		allowlists.set("sesn_limited", ["api.example.com", "pypi.org"])
		expect(allowlists.of("sesn_limited")).toEqual(["api.example.com"])
		expect(allowlists.of("sesn_unrestricted")).toEqual(["github.com", "api.example.com"])
		expect(describeEgress(operator)).toBe(
			"egress: only github.com, api.example.com, narrowed by each environment's networking",
		)
		expect(operatorAllowlist("")).toEqual([])
		expect(describeEgress([])).toBe("egress: none (--allowed-hosts is empty)")
	})
})
