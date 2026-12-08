#!/usr/bin/env bash
# Keeps one open issue per workflow while that workflow is red on main.
# Usage: report-main.sh "<issue title>" '<toJSON(needs)>'
# The calling job runs only when the run was not cancelled, so a need that reports "cancelled" here
# is a job that hit its time limit. It counts as red.
set -euo pipefail

title="$1"
needs="$2"
red="$(jq -r '[to_entries[] | select(.value.result == "failure" or .value.result == "cancelled") | .key] | join(", ")' <<<"$needs")"
run="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"
open="$(gh issue list --state open --search "\"$title\" in:title" --json number,title --jq "[.[] | select(.title == \"$title\")][0].number // empty")"

if [ -n "$red" ]; then
	legs="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/jobs?per_page=100" --paginate --jq '.jobs[] | select(.conclusion == "failure" or .conclusion == "cancelled" or .conclusion == "timed_out") | "- \(.name): \(.conclusion) \(.html_url)"' || true)"
	green="$(gh run list --workflow "$WORKFLOW_FILE" --branch main --status success --limit 1 --json headSha --jq '.[0].headSha // empty')"
	body="Red: $red"$'\n'"Run: $run"$'\n'"Commit: $GITHUB_SHA"
	if [ -n "$legs" ]; then body="$body"$'\n\n'"$legs"; fi
	if [ -n "$green" ]; then
		body="$body"$'\n\n'"Changes since the last green run: $GITHUB_SERVER_URL/$GITHUB_REPOSITORY/compare/$green...$GITHUB_SHA"
	fi
	if [ -n "$open" ]; then
		gh issue comment "$open" --body "$body"
	else
		gh issue create --title "$title" --body "$body"
	fi
elif [ -n "$open" ]; then
	gh issue close "$open" --comment "Green again at $GITHUB_SHA: $run"
fi
