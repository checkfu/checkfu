import { shortId } from "@checkfu/ui/format"
import { expect, it } from "vitest"

const automation = "auto_9d4d4259b30c1c1afba6bfdda3892d553027130783892be9e7f87d7d77988246"

it("tells apart the sessions one automation started", () => {
	expect(shortId(`sess_${automation}_3_classify`)).toBe("sess_…7988246_3_classify")
	expect(shortId(`sess_${automation}_4_classify`)).toBe("sess_…7988246_4_classify")
	expect(shortId(`sess_${automation}_4`)).toBe("sess_…7988246_4")
})

it("shortens a plain id to its last characters and leaves a short one alone", () => {
	expect(shortId(automation)).toBe("auto_…7988246")
	expect(shortId("sess_4133b0897c2c1f58e8d5994c")).toBe("sess_…8d5994c")
	expect(shortId("mem_1")).toBe("mem_1")
})
