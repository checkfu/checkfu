# `checkfu logout` always removes the saved browser grant

`checkfu logout` removes the saved connection also when the dashboard refuses the revoke or cannot be reached. It then exits with code 2 and says that browser access may still be active and where to end it: sign out of the dashboard in the browser that approved it, or end that sign-in on the dashboard's Sign-ins page. A saved file that cannot be read is removed with the same advice.

Breaking: after a logout that the dashboard did not confirm, the saved connection is gone, so running `checkfu logout` again reports "No saved deployment." with exit code 0 and does not retry the revoke. End the access in the dashboard.

Config changes: none
