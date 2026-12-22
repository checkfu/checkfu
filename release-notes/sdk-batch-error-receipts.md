# The Promise SDK keeps large event batch receipts

When a Session event batch fails, the Promise SDK now retains the accepted events, request ID, and failed or unconfirmed event index even for large batches. Use the receipt to avoid resending accepted messages.

Config changes: none
