# Preserve Python filters across pages

The Python clients now send every value in a repeated query parameter such as `types`. Once iteration starts, changing the original filters or starting cursor no longer changes later page requests.

Config changes: none.
