# `checkfu deploy` refuses a short root key

`checkfu deploy` accepted any `CHECKFU_API_KEY`, even one of a few characters, and that key opens every workspace. It now
needs at least 16 characters. A shorter one stops the command before anything is deployed, and the message says how to make
a new one. Keys that `checkfu deploy` generated are long enough. Changing the root key signs out dashboards that signed in with the old
one.

Breaking: `checkfu deploy` stops when `CHECKFU_API_KEY` has fewer than 16 characters. Before you deploy, replace a shorter one as the configuration page says under "Rotate the API key". Once the server answers, give the new key to every app and script that uses the old one.

Config changes: a `CHECKFU_API_KEY` under 16 characters has to be replaced before the next deploy.
