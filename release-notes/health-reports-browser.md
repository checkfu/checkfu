# /health says whether sessions get a browser

`GET /health` now answers `browser`. It is `enabled` when the deployment was deployed with `CHECKFU_BROWSER_ENABLED=true` and `disabled` otherwise. A client reading an older server decodes it as `unknown`. Before, the first sign of a deployment without a browser was the browser tool's refusal in the middle of a turn.

Config changes: none
