#!/usr/bin/env bash
# Prints the id of the successful CI run for a commit, waiting while one is still running.
# Fails if CI failed or never ran. Only push runs count: pull request runs may come from
# forks, and their artifacts must not end up in a release.
# Usage: wait-for-ci.sh <commit-sha> [owner/repo]
set -euo pipefail
sha="$1"
repo="${2:-${GITHUB_REPOSITORY:-scomans/striptease}}"
# A branch and a tag pushed together start at the same time: give the CI run time to appear.
appear_deadline=$((SECONDS + 120))

while true; do
  runs="$(gh api "repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${sha}&event=push" \
    --jq '.workflow_runs[] | "\(.id) \(.status) \(.conclusion)"')"
  id="$(awk '$3 == "success" { print $1; exit }' <<<"$runs")"
  if [[ -n "$id" ]]; then
    echo "$id"
    exit 0
  fi
  if [[ -z "$runs" ]]; then
    if ((SECONDS >= appear_deadline)); then
      echo "::error::No CI run for ${sha}. Push the commit to a branch first." >&2
      exit 1
    fi
  elif ! awk '$2 != "completed" { found = 1 } END { exit !found }' <<<"$runs"; then
    echo "::error::CI did not succeed for ${sha}. Fix or re-run it, then re-run this workflow." >&2
    exit 1
  fi
  echo "Waiting for CI on ${sha} ..." >&2
  sleep 15
done
