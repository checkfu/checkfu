# web_extract reads a page's main content

A new opt-in built-in tool, `web_extract`, reads a web page's main content as Markdown: its `<main>` or `<article>` (or the body without the page's header and footer), without navigation, sidebars, forms or scripts. Like `web_fetch`, it is off until an agent's toolset names it with `enabled: true`. Under `limited` networking it reaches only `allowed_hosts`, redirects included, and it never reaches a private or local address.

Config changes: none
