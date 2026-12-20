# Local dev: the first page visit no longer covers the dashboard with "Invalid empty selector"

Under `bun run dev`, the dashboard's dev server loads the design tokens module before it answers any request. A page's styles that use the tokens' media queries now make valid CSS on the first visit, so the dev CSS no longer answers 500.

Config changes: none.
