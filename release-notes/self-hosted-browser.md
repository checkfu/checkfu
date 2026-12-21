# Use a self-hosted browser

Set an unrestricted self_hosted environment's browser to `{"type":"cdp","url":"wss://browser.example.com/session"}`. Use a dedicated service that gives every connection a separate disposable browser and restricts network access from it. The endpoint is visible in environment configuration. Never include credentials. Rebuild the runner image to include the browser client.

The browser tool takes a public HTTP or HTTPS URL and a JavaScript expression such as `document.title`. Each call opens a fresh context through the runner proxy. Cookies, tabs, live view and human handoff do not carry over. Cloud browser behavior is unchanged.

Config changes: none.
