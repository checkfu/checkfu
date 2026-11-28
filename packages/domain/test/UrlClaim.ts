import { createHash } from "node:crypto"
import { CredentialUrlClaimId } from "../src/Vault/CredentialUrlClaim.aggregate.ts"

export const urlClaimOf = (vaultId: string, mcpServerUrl: string): CredentialUrlClaimId =>
	CredentialUrlClaimId.make(`${vaultId}/${createHash("sha256").update(mcpServerUrl).digest("hex")}`)
