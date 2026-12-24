# Delete an eval set

`DELETE /v1/eval_sets/{eval_set_id}` (`checkfu eval-sets delete`) deletes an eval set with all its versions, its runs and their results. Before, a set could only be changed, and every earlier version kept its cases, so a message copied from a user into a case could not be removed without deleting the workspace.

The sessions its runs started are not deleted. Delete those with `DELETE /v1/sessions/{session_id}`.

Config changes: none.
