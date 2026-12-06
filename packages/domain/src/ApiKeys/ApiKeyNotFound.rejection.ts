import * as Domain from "@alchemy.run/domain"
import { ApiKeyId } from "./ApiKey.id.ts"

export class ApiKeyNotFound extends Domain.Rejection(
	"ApiKeyNotFound",
	{ api_key_id: ApiKeyId },
	{ httpApiStatus: 404, description: "API key does not exist." },
) {}
