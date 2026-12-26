# The Dashboard asks once more when a read meets a server error

When the server answers a read of the Dashboard with a `5xx`, the page now asks once more after half a second before it shows the error. It does not when the answer says not to, or asks for a wait of more than two seconds. Changes are never sent again by themselves. A calibration of a decision that failed after it may have asked the decision model says not to.

Config changes: none
