# A history store refuses an Agent that does not exist

`PUT /v1/history_stores/{history_store_id}` now answers 404 and names the Agent when a member Agent does not exist in the workspace. Before, it saved the store and searches found nothing. A Session that cannot be read is still accepted and listed under `skipped` in each search.

The Sessions page of the docs now explains history stores.

Config changes: none
