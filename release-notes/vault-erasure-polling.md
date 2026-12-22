# Let slow credential reads finish during Vault erasure

The Dashboard waits for credential pages and selected credentials to finish loading before checking erasure again. Automatic checks pause while the page is hidden or the browser is offline.

Config changes: none.
