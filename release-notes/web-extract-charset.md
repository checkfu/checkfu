# web_extract reads a page in its own charset

`web_extract` decodes an HTML page in the charset its `Content-Type` names, else the one a `<meta charset>` tag at its start names, else UTF-8, before it cuts the page to its main content. A page served as ISO-8859-1 or Windows-1252 keeps its accented letters, as it does with `web_fetch`.

Config changes: none.
