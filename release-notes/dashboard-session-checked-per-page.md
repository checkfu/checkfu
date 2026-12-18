# The dashboard checks the session for every page again, and keeps its sidebar while it does

A recent change checked the session only once after sign-in and showed a page before its check had answered, which broke the sign-in journeys: a draft was not kept through an expired session, and a page's own sign-in prompt did not appear. Every move to another page checks the session again, as before, and the page waits behind "Checking session…" until it is confirmed. The sidebar, Find and the workspace switcher stay drawn while that happens, so the links no longer jump. A request that a page makes and that is refused as not signed in is again handled by the page itself, which keeps what you typed.

Config changes: none
