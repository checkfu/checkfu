# Stop every child run when an automation run is cancelled

Cancelling a run stopped its child runs one after another, and a child that could not be reached left it and the ones after it running and spending. Every child is now asked to stop, and one out of reach is asked again until it has.

Config changes: none
