# Capture a static page and choose a search endpoint

Enable web_screenshot by name to render a public HTML response as a PNG. The fetch follows the same host and redirect rules as web_extract. The renderer runs without scripts or external resources. Screenshots need the web and browser bindings.

On unrestricted networks web_search tries the session's WEB_SEARCH_KEY machine credential first. Give it one HTTPS target accepting a POST with query and limit and returning an items array of title, url and optional description. The platform handles fallback when available. A successful HTTP status ends the request even if the result is malformed.

Config changes: none.
