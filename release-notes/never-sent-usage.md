# Two spend-limit corrections

- A model request that fails before it is sent, such as one refused for its endpoint, is recorded at no cost. It was recorded with an unknown cost, and one unknown cost on a session with a spend limit refused every later request with `budget_unavailable`.
- The amount held back for a model request under a run's spend limit now allows for its whole input being written to the prompt cache, at up to twice the input price on models that charge for cache writes. It assumed the plain input price, so a request could settle above what was held and take a run past its limit. A run close to its limit can stop one request earlier than before.

Config changes: none
