# A custom provider's model can carry a price

A model entry in `CHECKFU_PROVIDERS` takes `price`: input, output, cache read and cache write in US dollars per million tokens. Its requests are priced as a catalog estimate with `source: "operator"`, so a workspace can budget an internal gateway model in dollars. A model without a price is unchanged.

Config changes: `CHECKFU_PROVIDERS` model entries accept an optional `price`.
