#!/bin/sh
# Turn off the GitHub Actions workflows inherited from DeepSeek Harness in this fork's repository.
# They expect DeepSeek's runners (self-hosted, Blacksmith), secrets and publishing targets; several
# run on every push or pull request. The files stay in the tree because scripts and tests read them.
# Only the vantage-* workflows (release build and upload) stay on.
#
#   scripts/release/disable-upstream-workflows.sh [owner/repo]     (gh must be logged in)
#
# The first push of the repository can already start some of them; to avoid that, turn Actions off
# under Settings > Actions > General before pushing, run this script, then turn Actions on again.
set -eu
repo=${1:-}
dir=$(CDPATH= cd -- "$(dirname -- "$0")/../../.github/workflows" && pwd -P)
for file in "$dir"/*.yml; do
  name=$(basename "$file")
  case "$name" in vantage-*) continue ;; esac
  if gh workflow disable "$name" ${repo:+--repo "$repo"} 2>/dev/null; then echo "disabled $name"
  else echo "skipped  $name (not registered yet, or already disabled)"; fi
done
