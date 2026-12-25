# Refreshed prices leave tiered models to the built-in tables

A refreshed price table holds four token rates per model. A model that the built-in tables price by tier, with a higher rate above an input size, or with an image-output rate keeps its built-in price while a refreshed table lists it. A large request to such a model is held against a spend limit and estimated at its tier's rate. Every other model the table lists is priced from the table.

Config changes: none.
