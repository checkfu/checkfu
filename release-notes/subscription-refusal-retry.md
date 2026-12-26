# A subscription renewal is tried again when the connection refused it before sending

A renewal of a provider subscription that the connection refused before anything was sent, for example because its sign-in could not be checked at that moment, is tried again every 30 seconds until the subscription's expiry. Before, one such refusal marked the subscription as uncertain and it was not renewed again. A refusal that asks for a new sign-in, and a request that may have been sent, are handled as before: a renewal that was cut off after it began is shown as `uncertain`.

Config changes: none.
