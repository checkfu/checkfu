# `checkfu deploy` refuses a short root key

`checkfu deploy` accepted any `CHECKFU_API_KEY`, even one of a few characters, and that key opens every workspace. It now
needs at least 16 characters. A shorter one stops the command before anything is deployed, and the message says how to make
a new one. Keys that `checkfu deploy` generated are long enough. Changing the root key signs out dashboards that signed in with the old
one.

Config changes: a `CHECKFU_API_KEY` under 16 characters has to be replaced before the next deploy.
