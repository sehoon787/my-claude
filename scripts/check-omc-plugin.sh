#!/usr/bin/env bash
#
# check-omc-plugin.sh — verify the installed oh-my-claudecode plugin is whole,
# and repair it when it is not.
#
# OMC v5.8.6 was published to the plugin cache without its dist/ folder, so its
# hook scripts (scripts/*.mjs import ../dist/...) failed with
# ERR_MODULE_NOT_FOUND. This reads the installed version from
# ~/.claude/plugins/installed_plugins.json and checks that every ../dist/*.js
# file a script of that version imports exists.
#
#   (default)  report; when files are missing run
#              `claude plugin marketplace update omc` and
#              `claude plugin update oh-my-claudecode@omc`, then check again.
#   --update   run those two commands even when the plugin is whole (picks up a
#              newer marketplace version). install.sh never passes it: the
#              installer does not refresh a plugin that works.
#   --check    report only, change nothing.
#
# Exit 0 = plugin whole (or not installed); exit 1 = still missing files.
# `bash scripts/check-omc-plugin.sh [--update|--check]`

set -uo pipefail

mode=repair
case "${1:-}" in
  --update) mode=update ;;
  --check) mode=check ;;
  "") ;;
  *) echo "usage: $0 [--update|--check]" >&2; exit 2 ;;
esac

plugins_json="$HOME/.claude/plugins/installed_plugins.json"
plugin_key="oh-my-claudecode@omc"

# Prints the installed plugin's version, or nothing when it is not installed.
installed_version() {
  [ -f "$plugins_json" ] || return 0
  node -e '
    try {
      const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const e = (j.plugins && j.plugins[process.argv[2]] || [])[0];
      if (e && e.version) console.log(e.version);
    } catch (e) {}
  ' "$plugins_json" "$plugin_key" 2>/dev/null
}

# Prints each ../dist file the version's scripts import that is not on disk.
missing_dist_files() {
  local root="$HOME/.claude/plugins/cache/omc/oh-my-claudecode/$1" ref
  [ -d "$root/scripts" ] || { echo "$root/scripts (plugin directory missing)"; return 0; }
  # Import lines only: a bare filename in a comment must not count.
  grep -hEo "['\"]\.\./dist/[A-Za-z0-9_./-]+\.js['\"]" "$root"/scripts/*.mjs 2>/dev/null \
    | tr -d "'\"" | sort -u | while read -r ref; do
      [ -f "$root/scripts/$ref" ] || echo "${ref#../}"
    done
}

version="$(installed_version)"
if [ -z "$version" ]; then
  echo "  [omc-plugin] $plugin_key not installed — nothing to check"
  exit 0
fi

missing="$(missing_dist_files "$version")"
if [ -z "$missing" ] && [ "$mode" != update ]; then
  echo "  [omc-plugin] $version OK (dist present)"
  exit 0
fi
if [ -n "$missing" ]; then
  echo "  [omc-plugin] $version is missing: $(echo "$missing" | head -3 | tr '\n' ' ')($(echo "$missing" | wc -l | tr -d ' ') total)"
fi
if [ "$mode" = check ]; then
  [ -z "$missing" ]; exit $?
fi
if ! command -v claude >/dev/null 2>&1; then
  echo "  [omc-plugin] WARNING: claude CLI not found — run: claude plugin marketplace update omc && claude plugin update $plugin_key"
  [ -z "$missing" ]; exit $?
fi

echo "  [omc-plugin] updating $plugin_key..."
claude plugin marketplace update omc >/dev/null 2>&1 || echo "    WARNING: claude plugin marketplace update omc failed"
claude plugin update "$plugin_key" >/dev/null 2>&1 || echo "    WARNING: claude plugin update $plugin_key failed"

version="$(installed_version)"
missing="$(missing_dist_files "$version")"
if [ -n "$missing" ]; then
  echo "  [omc-plugin] WARNING: $version still missing files after update (upstream packaging issue?)"
  exit 1
fi
echo "  [omc-plugin] $version OK (dist present)"
