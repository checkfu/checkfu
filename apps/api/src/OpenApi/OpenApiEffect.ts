import { operationEffect } from "@checkfu/integrations/api"
import type { OpenApiEffect } from "@checkfu/sdk/Schemas"

const STRICTNESS = ["read", "write", "destructive"] as const

const stricter = (left: OpenApiEffect, right: OpenApiEffect): OpenApiEffect =>
	STRICTNESS.indexOf(left) >= STRICTNESS.indexOf(right) ? left : right

/** An operation's effect from its HTTP method, made stricter by what its document or caller states. */
export const effectOf = (
	method: string,
	stated: {
		readonly declared?: Readonly<Record<string, boolean>>
		readonly effect?: OpenApiEffect
	},
): OpenApiEffect => {
	const byMethod = operationEffect(method)
	const declared =
		stated.declared === undefined ? byMethod : operationEffect(method, stated.declared)
	return stricter(stricter(byMethod, declared), stated.effect ?? byMethod)
}
