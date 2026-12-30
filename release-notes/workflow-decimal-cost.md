# Workflow steps round listed prices once

Workflow model requests now use decimal arithmetic for listed token prices, as Sessions do. This prevents a floating-point error from adding one micro-USD to an exact total. Fractional micro-USD still round up. Previously recorded costs stay unchanged.

Config changes: none
