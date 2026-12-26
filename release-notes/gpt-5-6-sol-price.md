# Requests to gpt-5.6-sol are booked at OpenAI's published price

Usage of `gpt-5.6-sol`, through OpenAI directly and through Cloudflare AI Gateway, was booked below the price that OpenAI and Cloudflare publish. New requests are booked at the published price. In US dollars per million tokens:

| | Booked until now | Booked now |
| --- | --- | --- |
| Input | 4.00 | 5.00 |
| Cached input | 0.40 | 0.50 |
| Cache write | 5.00 | 6.25 |
| Output | 20.00 | 30.00 |
| Input, requests above 272,000 input tokens | 8.00 | 10.00 |
| Cached input, above 272,000 | 0.80 | 1.00 |
| Cache write, above 272,000 | 10.00 | 12.50 |
| Output, above 272,000 | 30.00 | 45.00 |

Costs already recorded stay as they are. The provider's bill does not change. The same work on this model now counts for more, so a budget that blocks, or a spend limit on a run, is reached sooner. Check the ones you set for agents on `gpt-5.6-sol`.

Config changes: none
