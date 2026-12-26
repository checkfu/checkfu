# Catch up on webhook deliveries after an outage

Deliveries that were skipped while a Webhook was off are no longer pushed out by the ones that succeed after it. Per Webhook, the latest 1,000 failed and the latest 1,000 skipped deliveries are kept for 14 days, next to the latest 500 delivered ones. Before, skipped and delivered ones shared 500, and 500 failed ones were kept.

The delivery list takes `status`, for example `checkfu webhooks:deliveries list --webhook-id "$WEBHOOK_ID" --status skipped`, so a script can find what to redeliver. It is in the API, the SDKs, the CLI and the MCP tools.

Going back to an earlier release keeps at most the latest 500 failed deliveries.

Config changes: none
