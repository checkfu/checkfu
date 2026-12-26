# The Dashboard asks once more when a read meets a server error

When the server answers a read of the Dashboard with a `5xx`, the page now asks once more after half a second before it shows the error. It does not when the answer says not to, or asks for a wait of more than two seconds. Changes are never sent again by themselves. Neither is a calibration of a decision, because it may ask a model.

Config changes: none
