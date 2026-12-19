# Catalog credential checks and catalog polling send a User-Agent

Checking a catalog token, from the vault API or from a connect link, now sends `User-Agent: Checkfu-Tools/1.0`, and so does catalog polling. The vault API and webhook subscriptions already sent it. A real GitHub token can now be stored, and a bad one gets GitHub's own refusal: GitHub answers 403 to any request that has no User-Agent.

Config changes: none.
