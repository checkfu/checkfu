# The dashboard shows its shape from the first byte, and asks about your session at once

Opening the dashboard showed "Loading Checkfu…", then "Checking session…" on a blank page, then the dashboard, and the session was asked about only after the app's code had loaded. The page now carries the dashboard's shape (a sidebar and a page, at the sizes the real ones have) in its own HTML, so it appears before any script, and the same shape stays while the session is checked. The question about the session is asked by the page's first script, in parallel with the app's code, and the app's first check uses that answer. The sign-in page shows none of this, and asks nothing early.

Config changes: none
