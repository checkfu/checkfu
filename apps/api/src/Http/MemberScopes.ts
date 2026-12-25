import type { MemberRole } from "@checkfu/sdk/SchemaPrimitives"
import { namedKeyScopes } from "./Api.ts"

/** The scopes a workspace member's role leaves of a key's own; `null` stands for every scope. */
export const memberScopes = (role: MemberRole, scopes: ReadonlyArray<string> | null) => {
	switch (role) {
		case "owner":
		case "admin":
			return scopes
		case "viewer":
			return (scopes ?? namedKeyScopes()).filter((scope) => scope.endsWith(":read"))
		case "member":
			return (scopes ?? namedKeyScopes()).filter(
				(scope) =>
					scope.endsWith(":read") ||
					["sessions:write", "agents:write", "automations:write"].includes(scope),
			)
	}
}
