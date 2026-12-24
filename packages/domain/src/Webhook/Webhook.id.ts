import { MAX_WEBHOOK_ID_LENGTH } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"

export const WebhookId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_WEBHOOK_ID_LENGTH),
).pipe(Schema.brand("WebhookId"))
export type WebhookId = typeof WebhookId.Type
