# Keep the run list and its groups in sync

When a run finishes during a grouped `GET /v1/runs` request, the page and its
totals now reflect the same point in time. Groups still cover all matching runs,
including those on other pages.

Config changes: none
