# Eval runs count unpriced model requests

Each eval case result and each eval run summary now carries `unpriced_requests`: the model requests whose price is unknown, which `cost_micro_usd` leaves out. A case run on an unpriced model no longer reads as free.

Config changes: none
