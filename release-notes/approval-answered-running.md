# Approved runs stop waiting as soon as the answer is saved

A workflow run now reports `running` once its approval or signal is answered. Before, it stayed `waiting` and in the approvals inbox until the approved action finished, and repeating the same answer returned a 409.

Signing in again after a rejected Agent edit now takes one sign-in instead of two. Archived Sessions no longer warn about an unsent reply when you leave.

Config changes: none
