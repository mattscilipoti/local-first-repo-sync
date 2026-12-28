#!/usr/bin/env bash
# Compares the versions pinned in .devcontainer/versions.json with the newest
# supported releases (endoflife.date, RubyGems, npm). Prints what is behind.
# Exit code is a bit mask: 1 = something is behind, 2 = a lookup failed so something could not be
# checked (usually no network), 3 = both. Runs in CI weekly (.github/workflows/scheduled-checks.yml) and by hand.
# Needs curl and jq.
#
# A project that must stay on an older version on purpose (for example a hosting
# runtime that has not caught up) records why under "holds" in versions.json:
#   "holds": {"node": "Neon Functions only offers nodejs24"}
# A held version that is behind prints HOLD with the reason and does not fail the
# check; it still prints BEHIND once the hold is removed. The project should add its
# own check for when the hold can end, so the hold is not forgotten.
set -euo pipefail

versions_file="$(dirname "$0")/versions.json"
behind=0
unknown=0

# Without the file every pin reads as empty and the check would pass having checked
# nothing, so a missing file is a failure.
if [ ! -f "$versions_file" ]; then
  echo "Missing $versions_file. Run script/update-devcontainer --apply from the kit to create it." >&2
  exit 1
fi

newest_supported() { # product -> "cycle latest" of the newest supported release
  curl -fsS "https://endoflife.date/api/$1.json" |
    jq -r --arg today "$(date -u +%F)" \
      '[.[] | select(.eol == false or (.eol | type == "string" and . >= $today))][0] | "\(.cycle) \(.latest)"'
}

compare() { # key label pinned newest
  local hold
  hold="$(jq -r --arg k "$1" '.holds[$k] // empty' "$versions_file")"
  # A failed lookup (no network, API error) leaves the newest version empty or "null". That says nothing
  # about whether the pin is behind, so report it as unknown rather than BEHIND. It still fails the check
  # (exit bit 2): a check that could not look must not read as a pass. CI has network, so a failed lookup
  # there is a real fault to see; the bit is separate from BEHIND so it does not read as an out-of-date pin.
  if [ -z "$4" ] || [ "$4" = "null" ]; then
    printf 'UNKNOWN %-8s pinned %s, newest supported could not be looked up\n' "$2" "$3"
    unknown=2
  elif [ "$3" = "$4" ]; then
    printf 'ok      %-8s %s\n' "$2" "$3"
  elif [ -n "$hold" ]; then
    printf 'HOLD    %-8s pinned %s, newest supported %s (%s)\n' "$2" "$3" "$4" "$hold"
  else
    printf 'BEHIND  %-8s pinned %s, newest supported %s\n' "$2" "$3" "$4"
    behind=1
  fi
}

pinned() { jq -r --arg k "$1" '.[$k] // empty' "$versions_file"; }

[ -z "$(pinned ruby)" ] || compare ruby ruby "$(pinned ruby)" "$(newest_supported ruby | cut -d' ' -f2)"
[ -z "$(pinned go)" ] || compare go go "$(pinned go)" "$(newest_supported go | cut -d' ' -f2)"
[ -z "$(pinned rails)" ] || compare rails rails "$(pinned rails)" \
  "$(curl -fsS https://rubygems.org/api/v1/versions/rails/latest.json | jq -r .version)"
if [ -n "$(pinned node)" ]; then
  newest_lts="$(curl -fsS https://endoflife.date/api/nodejs.json | jq -r --arg today "$(date -u +%F)" \
    '[.[] | select((.lts | type == "string") and .lts <= $today and (.eol == false or .eol >= $today))][0].cycle')" || true
  compare node "node(LTS)" "$(pinned node)" "$newest_lts"
fi
if [ -n "$(pinned lighthouse)" ]; then
  newest_lighthouse="$(curl -fsS https://registry.npmjs.org/lighthouse/latest | jq -er .version)" || true
  compare lighthouse lighthouse "$(pinned lighthouse)" "$newest_lighthouse"
fi

# Project-specific: the linters the Dockerfile downloads from GitHub releases. Dependabot does not see
# those downloads, so this is what reports a new release.
newest_github_release() { curl -fsS "https://api.github.com/repos/$1/releases/latest" | jq -er '.tag_name | ltrimstr("v")'; }
[ -z "$(pinned actionlint)" ] || compare actionlint actionlint "$(pinned actionlint)" "$(newest_github_release rhysd/actionlint)"
[ -z "$(pinned shellcheck)" ] || compare shellcheck shellcheck "$(pinned shellcheck)" "$(newest_github_release koalaman/shellcheck)"

exit $((behind | unknown))
