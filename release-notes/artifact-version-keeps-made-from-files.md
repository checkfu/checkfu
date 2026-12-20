# A new artifact version cannot silently drop its type's files

`POST /v1/artifacts/{artifact_id}/versions` without `made_from`, on an artifact whose current version was made from another one, now returns `400` when it leaves out files that the source supplied: `Version 1 was made from artifact art_... version 1, and this version leaves out its base.css. Send made_from again to keep its files, or send them in files.` Before, the new version kept only the files sent, so a slides or dashboard artifact turned into its bare content file. Sending `made_from` again, or sending the source's files too, works as before.

Config changes: none.
