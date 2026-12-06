import * as Domain from "@alchemy.run/domain"
import { ApiKeyId } from "./ApiKey.id.ts"

export class ApiKeyAlreadyExists extends Domain.Rejection(
	"ApiKeyAlreadyExists",
	{ api_key_id: ApiKeyId },
	{ httpApiStatus: 409, description: "API key already exists." },
) {}
