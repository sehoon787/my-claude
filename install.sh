#!/usr/bin/env bash
# my-claude full installer — copies plugin files + registers MCP + installs companion tools
# Usage: bash install.sh
set -euo pipefail

# Every git call below names the checkout or directory it works on, so the
# caller's environment must not choose another one. Git exports GIT_INDEX_FILE
# to commit hooks (GIT_DIR too in a linked worktree), and a shell kept on a
# bare dotfiles repo exports GIT_DIR and GIT_WORK_TREE; left set, they make
# those calls read another repository's recorded commits and write into its
# index and object store. These are the variables git(1) lists under "The Git
# Repository" that `git rev-parse --local-env-vars` also names; config
# variables (GIT_CONFIG_*) stay.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_COMMON_DIR

# Cross-platform SHA-256 checksum
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo "no-sha256-tool"
  fi
}

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Which upstream skills/rules this installer copies — see scripts/skill-allowlists.sh
# shellcheck source=scripts/skill-allowlists.sh
. "$SCRIPT_DIR/scripts/skill-allowlists.sh"

# Temp paths are made with make_temp and all removed by this one EXIT trap — see
# scripts/temp-cleanup.sh. Any later code that sets an EXIT trap must run
# cleanup_temp_paths too, or put this trap back (the tools menu does).
# shellcheck source=scripts/temp-cleanup.sh
. "$SCRIPT_DIR/scripts/temp-cleanup.sh"
trap cleanup_temp_paths EXIT

echo "=== my-claude installer ==="
echo ""

# ── 0. Prerequisites ──
echo "[0/6] Checking prerequisites..."
command -v node >/dev/null 2>&1 || { echo "ERROR: node not found. Install Node.js v20+"; exit 1; }
command -v npm  >/dev/null 2>&1 || { echo "ERROR: npm not found"; exit 1; }
command -v git  >/dev/null 2>&1 || { echo "ERROR: git not found"; exit 1; }
echo "  Prerequisites OK"

# ── Argument parsing ──
SKIP_ECC=0
SKIP_OMC=0
SKIP_GSTACK=0
SKIP_SUPERPOWERS=0
SKIP_ARCHIFY=0
# Companion CLI tools. Each is selected on its own; the prompt below asks which
# ones, and --skip-tools / --yes / --tools= answer that question up front.
# Default (including every unattended run) stays what it has always been: all.
INSTALL_SERENA=1
INSTALL_HEADROOM=1
INSTALL_CODEBURN=1
# codeburn's usage guard (budget-cap hooks) installs by default whenever
# codeburn itself is selected. --no-codeburn-guard opts out.
INSTALL_CODEBURN_GUARD=1
SKIP_TOOLS=0
TOOLS_SELECTION=""
TOOLS_ANSWERED=0
# Optional skill lanes (see scripts/skill-allowlists.sh). Empty = default install.
# Precedence: CLI flag > MY_CLAUDE_SKILLS env > ~/.claude/.my-claude-skills.
SKILL_LANES=""
SKILL_LANES_SET=0
for arg in "$@"; do
  case "$arg" in
    --skip-ecc)        SKIP_ECC=1 ;;
    --skip-omc)        SKIP_OMC=1 ;;
    --skip-gstack)     SKIP_GSTACK=1 ;;
    --skip-superpowers) SKIP_SUPERPOWERS=1 ;;
    --skip-archify)    SKIP_ARCHIFY=1 ;;
    --skip-tools)      SKIP_TOOLS=1; TOOLS_ANSWERED=1 ;;
    --yes)             TOOLS_ANSWERED=1 ;;
    --tools=*)         TOOLS_SELECTION="${arg#--tools=}"; TOOLS_ANSWERED=1 ;;
    --self-only)       SKIP_ECC=1; SKIP_OMC=1; SKIP_GSTACK=1; SKIP_SUPERPOWERS=1; SKIP_ARCHIFY=1 ;;
    --skills=*)        SKILL_LANES="${arg#--skills=}"; SKILL_LANES_SET=1 ;;
    --full-skills)     SKILL_LANES="$ECC_SKILL_OPTIONAL_LANES"; SKILL_LANES_SET=1 ;;
    --with-codeburn-guard) ;; # no-op: the guard is on by default now
    --no-codeburn-guard) INSTALL_CODEBURN_GUARD=0 ;;
    -h|--help)
      cat <<'EOF'
Usage:
  bash install.sh

Options:
  --skip-ecc              Skip everything-claude-code upstream install
  --skip-omc              Skip oh-my-claudecode upstream install
  --skip-gstack           Skip gstack upstream install
  --skip-superpowers      Skip superpowers upstream install
  --skip-archify          Skip the archify diagram skill install
  --skip-tools            Skip every companion tool (same as --tools=none)
  --yes                   Install every companion tool without asking (same as --tools=all)
  --tools=<list>          Choose companion tools without asking: all | none |
                          any mix of serena, headroom, codeburn (e.g.
                          --tools=serena,codeburn)
  --self-only             Install only self-owned files (implies all upstream --skip-* flags)
  --skills=<lane[,lane]>  Also install optional skill lanes (available: web)
  --full-skills           Install every optional skill lane
  --no-codeburn-guard     Skip the codeburn budget-guard hooks (installed by
                          default alongside codeburn, with the hard cost cap
                          disabled — see the codeburn row in README.md)
  --with-codeburn-guard   Deprecated no-op; the guard is on by default now

Environment:
  MY_CLAUDE_SKILLS=web    Same as --skills=web

The chosen lanes are saved to ~/.claude/.my-claude-skills, so a later plain
`bash install.sh` keeps them. Pass --skills= (empty) to go back to the default.
EOF
      exit 0
      ;;
  esac
done

# ── Optional skill lanes ──
# A choice made on any earlier run is remembered; an explicit flag or env var on
# this run replaces it (including `--skills=` to clear it back to the default).
SKILL_LANES_FILE="$HOME/.claude/.my-claude-skills"
if [ "$SKILL_LANES_SET" = "0" ]; then
  if [ -n "${MY_CLAUDE_SKILLS:-}" ]; then
    SKILL_LANES="$MY_CLAUDE_SKILLS"
    SKILL_LANES_SET=1
  elif [ -f "$SKILL_LANES_FILE" ]; then
    SKILL_LANES=$(head -1 "$SKILL_LANES_FILE" 2>/dev/null || echo "")
  fi
fi
# Expand the comma list into the concrete extra skill names.
ECC_EXTRA_SKILLS=""
for _lane in $(printf '%s' "$SKILL_LANES" | tr ',' ' '); do
  case "$_lane" in
    web) ECC_EXTRA_SKILLS="$ECC_EXTRA_SKILLS $ECC_SKILL_OPTIONAL_WEB" ;;
    "")  ;;
    *)   echo "  WARNING: unknown skill lane '$_lane' (available: $ECC_SKILL_OPTIONAL_LANES)" ;;
  esac
done
if [ -n "$(printf '%s' "$ECC_EXTRA_SKILLS" | tr -d '[:space:]')" ]; then
  echo "  Optional skill lanes: $SKILL_LANES"
else
  echo "  Optional skill lanes: none (default install; add with --skills=web)"
fi

# ── Version info ──
INSTALLING_VERSION=$(node "$SCRIPT_DIR/scripts/get-version.js" "$SCRIPT_DIR/.claude-plugin/plugin.json" 2>/dev/null)
INSTALLED_VERSION="none"
if [ -f "$HOME/.claude/.my-claude-version" ]; then
  INSTALLED_VERSION=$(cat "$HOME/.claude/.my-claude-version")
fi
if [ "$INSTALLED_VERSION" = "none" ]; then
  echo "  Fresh install: v${INSTALLING_VERSION}"
elif [ "$INSTALLED_VERSION" = "$INSTALLING_VERSION" ]; then
  echo "  Reinstalling: v${INSTALLING_VERSION} (same version)"
else
  echo "  Updating: v${INSTALLED_VERSION} → v${INSTALLING_VERSION}"
fi

# ── Companion tools ──
# Asked once, before any installation work, so that a "no" costs nothing.

# Read one selection — "all", "none", or any comma/space separated mix of the
# numbers 1/2/3 and the names serena/headroom/codeburn — into the three
# INSTALL_* variables. Returns 1 on an unrecognised token, leaving them as they
# were, so a bad answer can simply be asked again.
parse_tool_selection() {
  local _raw _token _serena=0 _headroom=0 _codeburn=0
  _raw=$(printf '%s' "$1" | tr 'A-Z' 'a-z' | tr ',' ' ')
  case "$(printf '%s' "$_raw" | tr -d '[:space:]')" in
    ""|all|a)  INSTALL_SERENA=1; INSTALL_HEADROOM=1; INSTALL_CODEBURN=1; return 0 ;;
    none|n|0)  INSTALL_SERENA=0; INSTALL_HEADROOM=0; INSTALL_CODEBURN=0; return 0 ;;
  esac
  for _token in $_raw; do
    case "$_token" in
      1|serena)   _serena=1 ;;
      2|headroom) _headroom=1 ;;
      3|codeburn) _codeburn=1 ;;
      *)          return 1 ;;
    esac
  done
  INSTALL_SERENA=$_serena
  INSTALL_HEADROOM=$_headroom
  INSTALL_CODEBURN=$_codeburn
}

# Names of the tools whose INSTALL_* flag equals $1 (1 = selected, 0 = skipped),
# as a comma-separated list. Empty when none match.
tool_names_with() {
  _want="$1"; _names=""
  if [ "$INSTALL_SERENA"   = "$_want" ]; then _names="$_names, serena"; fi
  if [ "$INSTALL_HEADROOM" = "$_want" ]; then _names="$_names, headroom"; fi
  if [ "$INSTALL_CODEBURN" = "$_want" ]; then _names="$_names, codeburn"; fi
  printf '%s' "${_names#, }"
}

# The same question as an arrow-key checkbox menu. Everything below declines
# quietly — and restores the terminal on every path out, including a Ctrl-C —
# whenever the terminal cannot drive it; the type-in prompt is the fallback.
_TOOLS_MENU_NAMES=(serena headroom codeburn)
_TOOLS_MENU_DESCS=(
  "symbol-level code navigation over MCP (uv tool)"
  "tool-output compression over MCP (uv tool)"
  "token/cost tracking with a local dashboard (npm)"
)
# How long to wait for the rest of an escape sequence. Whole seconds are the
# only read timeout bash 3.2 (the macOS system bash) accepts, and that window
# is long enough for a real keystroke to land in it — hence the byte-at-a-time
# decoding below, which hands such a keystroke back instead of eating it. An
# arrow key never waits at all: its bytes are already in the buffer.
if [ "${BASH_VERSINFO[0]:-0}" -ge 4 ]; then
  _TOOLS_MENU_ESC_WAIT=0.01
else
  _TOOLS_MENU_ESC_WAIT=1
fi

# Undo what the menu did to the terminal. Trapped before raw mode is entered so
# an interrupt cannot leave the terminal unusable, and it stays repeatable on
# purpose: interrupting `read` makes bash put its own raw settings back as it
# unwinds, so the EXIT trap has to be able to undo that a second time.
_tools_menu_restore() {
  if [ -n "${_TOOLS_MENU_STTY:-}" ]; then
    stty "$_TOOLS_MENU_STTY" 2>/dev/null || true
  fi
  if command -v tput >/dev/null 2>&1; then
    tput cnorm 2>/dev/null || true
  fi
}

# Whether this terminal can drive the menu at all.
_tools_menu_supported() {
  [ -t 0 ] || return 1
  [ -z "${CI:-}" ] || return 1
  case "${TERM:-}" in
    ""|dumb) return 1 ;;
  esac
  command -v stty >/dev/null 2>&1 || return 1
  stty -g >/dev/null 2>&1 || return 1
}

# Reprint the item lines in place, over the ones already on screen.
_tools_menu_draw() {
  local _i=0 _box _point
  if [ "$_TOOLS_MENU_DRAWN" = "1" ]; then
    printf '\033[%dA' "${#_TOOLS_MENU_NAMES[@]}"
  fi
  while [ "$_i" -lt "${#_TOOLS_MENU_NAMES[@]}" ]; do
    if [ "${_TOOLS_MENU_CHECKED[$_i]}" = "1" ]; then _box="x"; else _box=" "; fi
    if [ "$_i" = "$_TOOLS_MENU_CURSOR" ]; then _point=">"; else _point=" "; fi
    printf '\033[2K%s [%s] %-9s %s\n' \
      "$_point" "$_box" "${_TOOLS_MENU_NAMES[$_i]}" "${_TOOLS_MENU_DESCS[$_i]}"
    _i=$((_i + 1))
  done
  _TOOLS_MENU_DRAWN=1
}

# Check ($1 = 1) or uncheck ($1 = 0) every item.
_tools_menu_set_all() {
  local _i=0
  while [ "$_i" -lt "${#_TOOLS_MENU_NAMES[@]}" ]; do
    _TOOLS_MENU_CHECKED[$_i]=$1
    _i=$((_i + 1))
  done
}

# Decode what follows an Esc, into _TOOLS_MENU_KEY: "UP"/"DOWN" for an arrow,
# "NONE" for a lone Esc, or the single byte that was typed too soon after it —
# which the caller then handles as the ordinary keystroke it is.
_tools_menu_read_escape() {
  local _b=""
  _TOOLS_MENU_KEY="NONE"
  IFS= read -rsn1 -t "$_TOOLS_MENU_ESC_WAIT" _b 2>/dev/null || return 0
  case "$_b" in
    "["|"O") ;;
    *)       _TOOLS_MENU_KEY="$_b"; return 0 ;;
  esac
  IFS= read -rsn1 -t "$_TOOLS_MENU_ESC_WAIT" _b 2>/dev/null || return 0
  case "$_b" in
    A) _TOOLS_MENU_KEY="UP" ;;
    B) _TOOLS_MENU_KEY="DOWN" ;;
  esac
}

# Run the menu and leave the answer in the three INSTALL_* variables. Returns 1
# without having printed anything when raw mode cannot be entered, so the caller
# can still ask the question the old way. The cursor stops at the ends of the
# list rather than wrapping.
select_tools_menu() {
  local _key _last=$(( ${#_TOOLS_MENU_NAMES[@]} - 1 ))
  _TOOLS_MENU_CURSOR=0
  _TOOLS_MENU_DRAWN=0
  _TOOLS_MENU_CHECKED=(1 1 1)
  _TOOLS_MENU_STTY=$(stty -g 2>/dev/null) || return 1
  # The EXIT trap also runs the temp-path cleanup (an EXIT trap replaces the one
  # set at the top), and on the way out the plain cleanup trap is put back
  # rather than cleared.
  trap '_tools_menu_restore; cleanup_temp_paths' EXIT
  trap '_tools_menu_restore; exit 130' INT TERM
  if ! stty -echo -icanon min 1 time 0 2>/dev/null; then
    _tools_menu_restore
    trap cleanup_temp_paths EXIT
    trap - INT TERM
    return 1
  fi
  if command -v tput >/dev/null 2>&1; then
    tput civis 2>/dev/null || true
  fi
  printf '\n'
  printf 'Select companion tools  (↑↓ move · space toggle · a all · n none · enter confirm)\n'
  printf '\n'
  while :; do
    _tools_menu_draw
    # EOF is not an answer, so it confirms what is on screen — the same
    # "closed stdin keeps the default" contract the type-in prompt has.
    IFS= read -rsn1 _key || break
    # Arrows arrive as ESC [ A / ESC [ B, so an Esc is resolved before the key
    # is dispatched; "NONE" is a lone Esc and means do nothing.
    if [ "$_key" = $'\033' ]; then
      _tools_menu_read_escape
      _key="$_TOOLS_MENU_KEY"
    fi
    case "$_key" in
      NONE) ;;
      ""|$'\r'|$'\n') break ;;
      " ")
        if [ "${_TOOLS_MENU_CHECKED[$_TOOLS_MENU_CURSOR]}" = "1" ]; then
          _TOOLS_MENU_CHECKED[$_TOOLS_MENU_CURSOR]=0
        else
          _TOOLS_MENU_CHECKED[$_TOOLS_MENU_CURSOR]=1
        fi
        ;;
      a|A) _tools_menu_set_all 1 ;;
      n|N) _tools_menu_set_all 0 ;;
      UP|k|K)   [ "$_TOOLS_MENU_CURSOR" -gt 0 ]       && _TOOLS_MENU_CURSOR=$((_TOOLS_MENU_CURSOR - 1)) || true ;;
      DOWN|j|J) [ "$_TOOLS_MENU_CURSOR" -lt "$_last" ] && _TOOLS_MENU_CURSOR=$((_TOOLS_MENU_CURSOR + 1)) || true ;;
    esac
  done
  _tools_menu_restore
  trap cleanup_temp_paths EXIT
  trap - INT TERM
  INSTALL_SERENA=${_TOOLS_MENU_CHECKED[0]}
  INSTALL_HEADROOM=${_TOOLS_MENU_CHECKED[1]}
  INSTALL_CODEBURN=${_TOOLS_MENU_CHECKED[2]}
  # A terminal that went away mid-menu (the EOF above) cannot be written to any
  # more; the selection it was showing still stands as the answer.
  printf '\n' || true
}

# --tools= is the explicit answer; --skip-tools still means "none" and wins over
# it, and --yes leaves the install-everything default alone.
if [ -n "$TOOLS_SELECTION" ]; then
  parse_tool_selection "$TOOLS_SELECTION" || {
    echo "ERROR: unrecognised --tools=$TOOLS_SELECTION" >&2
    echo "       expected: all | none | any mix of serena, headroom, codeburn" >&2
    exit 1
  }
fi
if [ "$SKIP_TOOLS" = "1" ]; then
  INSTALL_SERENA=0; INSTALL_HEADROOM=0; INSTALL_CODEBURN=0
fi

# The prompt is skipped whenever an answer cannot be read back (no TTY, CI) or
# has already been given (--skip-tools / --yes / --tools=); the unattended
# default stays what it has always been: install everything.
_tools_ask=0
if [ "$TOOLS_ANSWERED" = "0" ] && [ -t 0 ] && [ -z "${CI:-}" ]; then
  _tools_ask=1
fi
# The checkbox menu is the interactive path. It declines on a terminal that
# cannot drive it, and the type-in prompt below then asks the same question.
if [ "$_tools_ask" = "1" ] && _tools_menu_supported && select_tools_menu; then
  _tools_ask=0
fi
if [ "$_tools_ask" = "1" ]; then
  echo ""
  echo "Optional companion tools — the harness works without them:"
  echo "  1) serena    — symbol-level code navigation over MCP (uv tool)"
  echo "  2) headroom  — tool-output compression over MCP (uv tool)"
  echo "  3) codeburn  — token/cost tracking with a local dashboard (npm)"
  _tools_tries=0
  while :; do
    printf 'Select: all / none / numbers like "1,3"  [all]: '
    # EOF (closed stdin mid-run) is not an answer: take the unattended default
    # rather than re-asking a question nobody can answer.
    if ! read -r _tools_answer; then
      echo ""
      INSTALL_SERENA=1; INSTALL_HEADROOM=1; INSTALL_CODEBURN=1
      break
    fi
    if parse_tool_selection "$_tools_answer"; then
      break
    fi
    _tools_tries=$((_tools_tries + 1))
    if [ "$_tools_tries" -ge 3 ]; then
      echo "  Still unrecognised after 3 tries — installing all three."
      INSTALL_SERENA=1; INSTALL_HEADROOM=1; INSTALL_CODEBURN=1
      break
    fi
    echo "  Unrecognised: '$_tools_answer'. Enter all, none, or numbers/names like 1,3."
  done
  echo ""
fi

TOOLS_SELECTED="$(tool_names_with 1)"
TOOLS_SKIPPED="$(tool_names_with 0)"
if [ -z "$TOOLS_SELECTED" ]; then
  echo "  Companion tools: skipped ($TOOLS_SKIPPED)"
elif [ -n "$TOOLS_SKIPPED" ]; then
  echo "  Companion tools: installing $TOOLS_SELECTED; skipping $TOOLS_SKIPPED"
fi

# ── 0b. tmux (optional — used by omc qa-tester; Agent Teams run in-process) ──
echo "[0b] Checking tmux..."
if command -v tmux >/dev/null 2>&1; then
  echo "  tmux found: $(tmux -V)"
  TMUX_AVAILABLE=1
else
  echo "  tmux not found. Attempting install..."
  TMUX_AVAILABLE=0

  if [[ "$OSTYPE" == "darwin"* ]]; then
    if command -v brew >/dev/null 2>&1; then
      brew install tmux 2>/dev/null && TMUX_AVAILABLE=1 || true
    fi
  elif [[ -f /etc/os-release ]]; then
    if command -v apt-get >/dev/null 2>&1; then
      sudo apt-get install -y tmux 2>/dev/null && TMUX_AVAILABLE=1 || true
    elif command -v dnf >/dev/null 2>&1; then
      sudo dnf install -y tmux 2>/dev/null && TMUX_AVAILABLE=1 || true
    elif command -v pacman >/dev/null 2>&1; then
      sudo pacman -S --noconfirm tmux 2>/dev/null && TMUX_AVAILABLE=1 || true
    fi
  fi

  if [ "$TMUX_AVAILABLE" = "1" ]; then
    echo "  tmux installed: $(tmux -V)"
  else
    echo "  tmux install failed — optional, no action needed"
  fi
fi

# ── Upstream helper ──
make_temp CLONE_TMPDIR -d

# Provenance-tracked manifest: every path this script actually copies gets
# appended here (relative to $HOME/.claude). The manifest is NEVER built by
# scanning destination directories — that would also capture user-owned files
# that happen to live alongside managed ones (e.g. a custom agent dropped
# directly into ~/.claude/agents/), which would then be deleted on a later
# update. See MANIFEST_TMP write-outs throughout this script.
MANIFEST_TMP="$CLONE_TMPDIR/new-manifest.txt"
: > "$MANIFEST_TMP"

# Record every file a directory copy actually placed under $HOME/.claude.
# `cp -r <dir>` installs the whole subtree, so recording just the top-level
# SKILL.md left every other file (references/, scripts/, nested dirs)
# unmanaged: the manifest-diff cleanup below deleted the SKILL.md and left the
# rest behind as husk directories on every update. Paths are emitted relative
# to $HOME/.claude with forward slashes — the exact format the cleanup reads.
# It enumerates the destination subtree immediately after the copy, which only
# stays equivalent to the source while nothing else writes into that directory.
# A skill the agent runs `npm install` inside (archify) manifests from its
# source tree instead, so runtime files there stay user-owned.
manifest_dir() {
  local rel="$1"
  [ -d "$HOME/.claude/$rel" ] || return 0
  ( cd "$HOME/.claude" && find "$rel" -type f ) >> "$MANIFEST_TMP" || true
}

UPSTREAM_DIR=""
# Whether a submodule directory holds anything besides its .git. A clone that
# stopped before its checkout (an interrupted `git submodule update`, or one
# whose recorded commit the remote no longer has) holds nothing else.
submodule_has_files() {  # submodule_has_files <dir>
  [ -n "$(find "$1" -mindepth 1 -maxdepth 1 ! -name .git 2>/dev/null)" ]
}
init_upstream() {
  local name="$1" url="$2" pinned_ref="${3:-}" recorded_sha cloned_sha force=""
  local submod_path="$SCRIPT_DIR/upstream/$name"
  if [ -d "$submod_path/.git" ] || [ -f "$submod_path/.git" ]; then
    # Use the checked-out (pinned) submodule SHA as-is. Upstream updates land
    # deliberately via update-upstream.yml (PR + security review), never
    # silently at install time.
    if submodule_has_files "$submod_path"; then
      UPSTREAM_DIR="$submod_path"
      return 0
    fi
    # Copying from an incomplete clone would skip every file without a word,
    # so it takes the init and the clone fallback below instead. --force
    # --checkout checks the recorded commit out even when the clone's HEAD is
    # already at it, which a plain update leaves as it is; nothing is here to
    # overwrite.
    echo "  WARNING: upstream/$name has a .git but no checked-out files (an incomplete clone), retrying the submodule init (to repair it: cd \"$SCRIPT_DIR\" && git submodule update --init --force --checkout --depth 1 upstream/$name)"
    force="--force --checkout"
  fi
  # shellcheck disable=SC2086 # $force is empty or the two flags above
  if git -C "$SCRIPT_DIR" submodule update --init $force --depth 1 "upstream/$name" 2>/dev/null \
    && submodule_has_files "$submod_path"; then
    UPSTREAM_DIR="$submod_path"
    return 0
  fi
  echo "  WARNING: submodule init failed for $name, falling back to git clone..."
  UPSTREAM_DIR="$CLONE_TMPDIR/$name"
  recorded_sha="$(git -C "$SCRIPT_DIR" rev-parse -q --verify ":upstream/$name" 2>/dev/null || true)"
  # A tag-pinned upstream keeps its pin on this path too: cloning the default
  # branch here would quietly install a different release than the submodule.
  # A tag can be moved upstream, so when this checkout records a commit the
  # clone has to be at it.
  if [ -n "$pinned_ref" ]; then
    git clone --depth 1 --branch "$pinned_ref" "$url" "$UPSTREAM_DIR" 2>/dev/null || return 1
    cloned_sha="$(git -C "$UPSTREAM_DIR" --git-dir=.git rev-parse -q --verify 'HEAD^{commit}' 2>/dev/null || true)"
    if [ -n "$recorded_sha" ] && [ "$cloned_sha" != "$recorded_sha" ]; then
      echo "  WARNING: $name tag $pinned_ref is at ${cloned_sha:0:12}, not the recorded commit ${recorded_sha:0:12}, so $name is skipped"
      return 1
    fi
    return 0
  fi
  # Otherwise fetch exactly the commit this checkout records for the submodule,
  # the one the upstream scan covered; if that fails, the upstream is skipped.
  # The git calls name this directory's own .git and work tree, so an exported
  # GIT_DIR or GIT_WORK_TREE cannot send them to another one.
  if [ -n "$recorded_sha" ]; then
    if mkdir -p "$UPSTREAM_DIR" && git -C "$UPSTREAM_DIR" --git-dir=.git --work-tree=. init -q 2>/dev/null \
      && git -C "$UPSTREAM_DIR" --git-dir=.git fetch -q --depth 1 "$url" "$recorded_sha" 2>/dev/null \
      && git -C "$UPSTREAM_DIR" --git-dir=.git --work-tree=. checkout -q --detach FETCH_HEAD 2>/dev/null; then
      return 0
    fi
    echo "  WARNING: could not fetch $name at its recorded commit ${recorded_sha:0:12}"
    return 1
  fi
  # No recorded commit (this directory is not a git checkout): the default
  # branch would be neither pinned nor scanned, so the upstream is skipped.
  echo "  WARNING: no commit is recorded for upstream/$name here, so $name is skipped: a copy of its default branch would not be pinned or covered by the upstream scan"
  return 1
}

# Warn when an upstream submodule is checked out at another commit than the one
# this checkout records for it: `git pull` without a submodule update leaves it
# behind, `git submodule update --remote` moves it past the scanned commit.
# Skills, agents and the OMC version still come from the checkout; the gstack
# runtime is only ever built from the recorded commit.
warn_unsynced_submodule() {  # warn_unsynced_submodule <name>
  local recorded checked_out
  [ -e "$SCRIPT_DIR/upstream/$1/.git" ] || return 0
  recorded="$(git -C "$SCRIPT_DIR" rev-parse -q --verify ":upstream/$1" 2>/dev/null || true)"
  checked_out="$(git -C "$SCRIPT_DIR/upstream/$1" rev-parse -q --verify 'HEAD^{commit}' 2>/dev/null || true)"
  if [ -n "$recorded" ] && [ -n "$checked_out" ] && [ "$recorded" != "$checked_out" ]; then
    echo "  WARNING: upstream/$1 is checked out at ${checked_out:0:12}, not the recorded ${recorded:0:12} (to sync: cd \"$SCRIPT_DIR\" && git submodule update --init --depth 1)"
  fi
}

# Whether the user's settings enable the OMC Claude plugin, the only case in
# which it provides the OMC agents. A version under
# ~/.claude/plugins/cache/omc/oh-my-claudecode does not show that: step [5b]
# syncs the OMC npm package there for the HUD whether or not the plugin is
# installed, and Claude Code keeps the cache of a disabled plugin.
omc_plugin_enabled() {
  node -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    process.exit(s && s.enabledPlugins && s.enabledPlugins["oh-my-claudecode@omc"] === true ? 0 : 1);
  ' "$HOME/.claude/settings.json" 2>/dev/null
}

# ── 1. Plugin files (agents, skills, rules) ──
echo "[1/6] Installing plugin files..."
# Tiered agent structure:
#   ~/.claude/agents/      → core only (always loaded): core + omc + omo + vendored
#   ~/.claude/docs/nexus/  → reference material (never parsed as agents)
mkdir -p "$HOME/.claude/agents" "$HOME/.claude/skills" "$HOME/.claude/rules"

# ~/.claude/skills/gstack is the user's when it is a real directory this
# installer did not create: a gstack clone (it holds a .git), or anything the
# previous manifest never listed. Decided before the cleanup below, so neither
# the cleanup nor step 1e writes into, deletes from, moves or links over it.
GSTACK_ROOT_DIR="$HOME/.claude/skills/gstack"
GSTACK_ROOT_FOREIGN=0
if [ -d "$GSTACK_ROOT_DIR" ] && [ ! -L "$GSTACK_ROOT_DIR" ]; then
  if [ -e "$GSTACK_ROOT_DIR/.git" ] || ! _gstack_entries="$(cd "$GSTACK_ROOT_DIR" && find . -mindepth 1)"; then
    GSTACK_ROOT_FOREIGN=1
  else
    while IFS= read -r _entry; do
      [ -n "$_entry" ] || continue
      _path="$GSTACK_ROOT_DIR/${_entry#./}"
      # Finder's .DS_Store file is nobody's content.
      [ "${_entry##*/}" = .DS_Store ] && [ -f "$_path" ] && [ ! -L "$_path" ] && continue
      grep -qxF "skills/gstack/${_entry#./}" "$HOME/.claude/.my-claude-manifest" 2>/dev/null && continue
      # A router copy with gstack's generated banner is one a first install
      # left before it wrote any manifest.
      [ "$_entry" = ./SKILL.md ] && [ -f "$_path" ] && [ ! -L "$_path" ] \
        && grep -q 'AUTO-GENERATED from' "$_path" 2>/dev/null && continue
      GSTACK_ROOT_FOREIGN=1; break
    done <<EOF
$_gstack_entries
EOF
  fi
fi

# below_link <dir>: true when <dir> (relative to ~/.claude), or a directory
# above it below the top level, is a link, so a delete or rmdir there would act
# inside the link's target: step 1e links skills/gstack to the gstack runtime,
# and the manifest lists skills/gstack/SKILL.md.
below_link() {
  local d="$1"
  while [ "${d#*/}" != "$d" ] && [ ! -L "$HOME/.claude/$d" ]; do d="${d%/*}"; done
  [ "${d#*/}" != "$d" ]
}

# Manifest-based cleanup: remove only files from previous my-claude install.
# Diff behavior: every file recorded in the OLD manifest is deleted here; the
# copy steps below then recreate whichever of those paths are still part of
# the current install. Anything the old manifest listed but this run does not
# recreate stays deleted (stale). Files never listed in the manifest (i.e.
# user-owned) are never touched, because we never delete-by-directory-scan.
if [ -f "$HOME/.claude/.my-claude-manifest" ]; then
  while IFS= read -r rel_path; do
    # The learning loop's user-approved layer is never install-owned, even if
    # a manifest somehow listed it.
    case "$rel_path" in rules/user/*|skills/learned-*) continue ;; esac
    # Nor is a skills/gstack this installer did not create (see above).
    case "$rel_path" in skills/gstack/*) [ "$GSTACK_ROOT_FOREIGN" = "0" ] || continue ;; esac
    # Never delete through a link: skills/gstack/SKILL.md is the runtime's own
    # file while skills/gstack links to the runtime.
    below_link "${rel_path%/*}" && continue
    target="$HOME/.claude/$rel_path"
    [ -f "$target" ] && rm -f "$target"
  done < "$HOME/.claude/.my-claude-manifest"
  # Prune directories the deletions above emptied. Scoped strictly to
  # directories that appear in the manifest — never a blanket prune of
  # ~/.claude — and deepest-first (longest path first), so nested husks
  # collapse before their parents. Top-level roots (agents/, skills/, rules/,
  # ...) are deliberately excluded: later copy steps write into them. rmdir
  # only succeeds on an already-empty directory, so user-owned files sitting
  # alongside managed ones keep their directory alive.
  awk -F/ 'NF>1 { p=$1; for (i=2;i<NF;i++) { p=p"/"$i; print p } }' "$HOME/.claude/.my-claude-manifest" \
    | sort -u \
    | awk '{ print length($0) "\t" $0 }' | sort -rn -k1,1 | cut -f2- \
    | while IFS= read -r rel_dir; do
        below_link "$rel_dir" && continue
        rmdir "$HOME/.claude/$rel_dir" 2>/dev/null || true
      done
  # Remove empty agent-pack directories (only if empty after cleanup)
  find "$HOME/.claude/agent-packs" -type d -empty -delete 2>/dev/null || true
else
  echo "  No previous manifest found — skipping stale-file cleanup (safe default for first-time or legacy installs)"
fi

mkdir -p "$HOME/.claude/docs/nexus"

# ── 1a. Self-owned files (always installed) ──
echo "  [core] Installing self-owned files..."

# agents — core tier (always loaded)
find "$SCRIPT_DIR/agents/core" -maxdepth 1 -name '*.md' ! -name 'agent-teams-reference.md' -exec cp {} "$HOME/.claude/agents/" \;
find "$SCRIPT_DIR/agents/core" -maxdepth 1 -name '*.md' ! -name 'agent-teams-reference.md' -exec sh -c 'echo "agents/$(basename "$1")"' _ {} \; >> "$MANIFEST_TMP"
cp "$SCRIPT_DIR"/agents/omo/*.md "$HOME/.claude/agents/"
for f in "$SCRIPT_DIR"/agents/omo/*.md; do [ -f "$f" ] && echo "agents/$(basename "$f")" >> "$MANIFEST_TMP"; done

# skills/core
if [ -d "$SCRIPT_DIR/skills/core" ]; then
  for src in "$SCRIPT_DIR"/skills/core/*/; do
    [ ! -d "$src" ] && continue
    name=$(basename "$src")
    target="$HOME/.claude/skills/$name"
    if [ -L "$target" ] || { [ -e "$target" ] && [ ! -d "$target" ]; }; then
      rm -f "$target"
    fi
  done
  cp -r "$SCRIPT_DIR"/skills/core/* "$HOME/.claude/skills/"
  for src in "$SCRIPT_DIR"/skills/core/*/; do
    [ ! -d "$src" ] && continue
    manifest_dir "skills/$(basename "$src")"
  done
fi

# workflows — named deterministic workflows, user-scope (~/.claude/workflows/).
# Invoke via Workflow({name: "code-review-fanout"}) etc. from any project.
if [ -d "$SCRIPT_DIR/workflows" ]; then
  mkdir -p "$HOME/.claude/workflows"
  for wf in "$SCRIPT_DIR"/workflows/*.js; do
    [ -f "$wf" ] || continue
    cp "$wf" "$HOME/.claude/workflows/"
    echo "workflows/$(basename "$wf")" >> "$MANIFEST_TMP"
  done
fi

# docs/nexus — reference material (never parsed as agents)
cp "$SCRIPT_DIR/agents/core/agent-teams-reference.md" "$HOME/.claude/docs/nexus/"
echo "docs/nexus/agent-teams-reference.md" >> "$MANIFEST_TMP"

# ── 1b. Vendored third-party agents (kept in-tree, always loaded) ──
cp "$SCRIPT_DIR"/agents/vendored/*.md "$HOME/.claude/agents/"
for f in "$SCRIPT_DIR"/agents/vendored/*.md; do [ -f "$f" ] && echo "agents/$(basename "$f")" >> "$MANIFEST_TMP"; done

# ── 1c. ECC upstream ──
# From the pinned submodule only. Claude Code has no `claude plugin add`, and a
# plugin install would load every ECC skill and command from its marketplace at
# upstream HEAD — past the pin and the allowlists below — and none of the rules.
if [ "$SKIP_ECC" = "0" ]; then
  echo "  [ecc] Installing everything-claude-code..."
  if init_upstream "ecc" "https://github.com/affaan-m/everything-claude-code"; then
    # Allowlisted skills only — $ECC_SKILL_ALLOWLIST (scripts/skill-allowlists.sh)
    for name in $ECC_SKILL_ALLOWLIST $ECC_EXTRA_SKILLS; do
      src="$UPSTREAM_DIR/skills/$name"
      [ -d "$src" ] || continue
      target="$HOME/.claude/skills/$name"
      # Pre-clean: resolve file/symlink vs directory conflicts
      if [ -L "$target" ] || { [ -e "$target" ] && [ ! -d "$target" ]; }; then
        rm -f "$target"
      fi
      cp -r "$src" "$HOME/.claude/skills/"
      manifest_dir "skills/$name"
    done
    # continuous-learning v1 is self-declared deprecated in favor of v2; never
    # allowlisted — this also clears copies left by pre-allowlist installs.
    rm -rf "$HOME/.claude/skills/continuous-learning"
    # Allowlisted language rule dirs only — $ECC_RULES_ALLOWLIST
    for name in $ECC_RULES_ALLOWLIST; do
      src="$UPSTREAM_DIR/rules/$name"
      [ -d "$src" ] || continue
      cp -r "$src" "$HOME/.claude/rules/"
      manifest_dir "rules/$name"
    done
    # rules/common is injected into every session, so it is allowlisted per
    # file — $ECC_RULES_COMMON_ALLOWLIST — not copied wholesale. Files dropped
    # from that list are manifest-owned and disappear on the next install.
    if [ -d "$UPSTREAM_DIR/rules/common" ]; then
      mkdir -p "$HOME/.claude/rules/common"
      for rule_file in $ECC_RULES_COMMON_ALLOWLIST; do
        [ -f "$UPSTREAM_DIR/rules/common/$rule_file" ] || continue
        cp "$UPSTREAM_DIR/rules/common/$rule_file" "$HOME/.claude/rules/common/"
        echo "rules/common/$rule_file" >> "$MANIFEST_TMP"
      done
    fi
  else
    echo "  WARNING: ECC install failed"
  fi
fi

# ── 1c-post. Self-owned rules (override ECC rules if same name) ──
if [ -d "$SCRIPT_DIR/rules" ]; then
  cp -r "$SCRIPT_DIR"/rules/* "$HOME/.claude/rules/" 2>/dev/null || true
  for src in "$SCRIPT_DIR"/rules/*; do
    [ -e "$src" ] || continue
    name=$(basename "$src")
    if [ -d "$src" ]; then
      manifest_dir "rules/$name"
    else
      echo "rules/$name" >> "$MANIFEST_TMP"
    fi
  done
fi

# ── 1d. OMC upstream ──
if [ "$SKIP_OMC" = "0" ]; then
  echo "  [omc] Installing oh-my-claudecode..."
  if init_upstream "omc" "https://github.com/Yeachan-Heo/oh-my-claudecode"; then
    # Check if OMC plugin is installed and enabled (provides agents/skills natively)
    _omc_plugin_active=0
    if [ -d "$HOME/.claude/plugins/cache/omc/oh-my-claudecode" ]; then
      for _pv in "$HOME/.claude/plugins/cache/omc/oh-my-claudecode"/*/; do
        [ -d "$_pv" ] && _omc_plugin_active=1 && break
      done
    fi
    if [ "$_omc_plugin_active" = "1" ] && omc_plugin_enabled; then
      echo "  [omc] Plugin detected — skipping agent file copy (plugin provides agents)"
    else
      find "$UPSTREAM_DIR/agents" -maxdepth 1 -name '*.md' -exec cp {} "$HOME/.claude/agents/" \;
      find "$UPSTREAM_DIR/agents" -maxdepth 1 -name '*.md' -exec sh -c 'echo "agents/$(basename "$1")"' _ {} \; >> "$MANIFEST_TMP"
    fi
    # OMC skills are never copied into ~/.claude/skills/. The OMC plugin exposes
    # all of them as `oh-my-claudecode:<name>`; a bare local copy would add a
    # second description of the same skill to every session's context. See
    # $OMC_PLUGIN_SKILL_NAMES in scripts/skill-allowlists.sh for the routing
    # names. Copies left by older installs are manifest-owned and are removed by
    # the cleanup at the top of step 1.
  else
    echo "  WARNING: OMC install failed"
  fi
fi

# ── 1e. gstack upstream ──
if [ "$SKIP_GSTACK" = "0" ]; then
  echo "  [gstack] Installing gstack skills..."

  # 1) Remove ECC skills superseded by gstack (before gstack copy)
  for skill in benchmark canary-watch safety-guard browser-qa verification-loop security-review design-system; do
    target="$HOME/.claude/skills/$skill"
    if [ -L "$target" ]; then
      rm -f "$target"
    elif [ -d "$target" ]; then
      rm -rf "$target"
    fi
  done

  if init_upstream "gstack" "https://github.com/garrytan/gstack"; then
    # Pre-clean: resolve file/symlink vs directory conflicts
    for name in gstack $GSTACK_SKILL_ALLOWLIST; do
      target="$HOME/.claude/skills/$name"
      if [ -L "$target" ] || { [ -e "$target" ] && [ ! -d "$target" ]; }; then
        # A link to a gstack checkout other than the runtime is the user's own
        # install: the link goes, the checkout stays, and the user is told.
        if [ "$name" = gstack ] && [ -f "$target/setup" ] && [ -f "$target/VERSION" ] \
           && [ "$(cd "$target" && pwd -P)" != "$(cd "$HOME/.gstack/runtime" 2>/dev/null && pwd -P)" ]; then
          echo "  [gstack] NOTICE: $target linked to $(readlink "$target"), a gstack checkout; that link is replaced, the checkout itself is left as it is."
        fi
        rm -f "$target"
      fi
    done

    # Root gstack meta-skill, in a real directory while ./setup runs below. The
    # pre-clean above removed a link an earlier run left here, so this copy
    # never writes through one. Step 3) below links the path to the runtime.
    # The manifest lists it either way: the cleanup never deletes through the
    # link, and a run that stops before the link still owns the copy it made.
    if [ "$GSTACK_ROOT_FOREIGN" = "0" ]; then
      mkdir -p "$GSTACK_ROOT_DIR"
      cp "$UPSTREAM_DIR/SKILL.md" "$GSTACK_ROOT_DIR/" 2>/dev/null || true
      echo "skills/gstack/SKILL.md" >> "$MANIFEST_TMP"
    fi

    # Allowlisted skill subdirectories — $GSTACK_SKILL_ALLOWLIST (scripts/skill-allowlists.sh)
    for skill_name in $GSTACK_SKILL_ALLOWLIST; do
      skill_dir="$UPSTREAM_DIR/$skill_name"
      [ -f "$skill_dir/SKILL.md" ] || continue
      mkdir -p "$HOME/.claude/skills/$skill_name"
      cp "$skill_dir/SKILL.md" "$HOME/.claude/skills/$skill_name/"
      echo "skills/$skill_name/SKILL.md" >> "$MANIFEST_TMP"
    done
  else
    echo "  WARNING: gstack skills install failed"
  fi

  # 2) Runtime binary build (optional — needed for /browse and /qa)
  echo "  [gstack] Setting up runtime (browser binary)..."
  GSTACK_RUNTIME="$HOME/.gstack/runtime"

  # Install bun if missing (required for gstack browser)
  if ! command -v bun >/dev/null 2>&1; then
    echo "  [gstack] Installing bun..."
    curl -fsSL https://bun.sh/install | bash 2>/dev/null || true
    export BUN_INSTALL="$HOME/.bun"
    export PATH="$BUN_INSTALL/bin:$PATH"
  fi

  # Check the runtime out at the commit this checkout records for upstream/gstack
  # (the commit the upstream scan covered), fetched from the local submodule,
  # never from upstream: upstream changes reach it only through the sync PRs
  # that bump the pin. When the submodule does not hold that commit (a clone
  # that stopped at upstream's tip, a checkout behind it), the update fails and
  # setup is skipped. A runtime an older install cloned from upstream main is
  # moved to the pin the same way. The checkout is forced, so local edits to
  # tracked files in this installer-owned directory are discarded; untracked
  # build output (node_modules, dist/) stays. Every git call on the runtime
  # names its own .git and work tree, so a broken .git fails here instead of
  # resolving to a repository further up (a HOME kept under git, for one), and
  # an exported GIT_WORK_TREE or a core.worktree cannot redirect the checkout.
  GSTACK_PIN_DIR="$SCRIPT_DIR/upstream/gstack"
  GSTACK_PIN_SHA=""
  if [ -e "$GSTACK_PIN_DIR/.git" ]; then
    GSTACK_PIN_SHA="$(git -C "$SCRIPT_DIR" rev-parse -q --verify ':upstream/gstack' 2>/dev/null || true)"
  fi
  # What a failed update leaves in the runtime directory, for the warnings.
  gstack_runtime_state() {
    local head
    head="$(git -C "$GSTACK_RUNTIME" --git-dir=.git rev-parse -q --verify --short=12 'HEAD^{commit}' 2>/dev/null || true)"
    if [ -n "$head" ]; then
      echo "$GSTACK_RUNTIME is left at $head"
    else
      echo "no runtime checkout in $GSTACK_RUNTIME"
    fi
  }
  GSTACK_RUNTIME_PINNED=0
  if [ -z "$GSTACK_PIN_SHA" ]; then
    echo "  [gstack] WARNING: upstream/gstack is not checked out, or no commit is recorded for it — runtime not updated, setup skipped; $(gstack_runtime_state)"
  else
    warn_unsynced_submodule gstack
    # A .git that git cannot read (missing HEAD, empty directory) is set aside
    # with a timestamp, never deleted, and the runtime gets a fresh repository;
    # its work tree and build output stay.
    if [ -d "$GSTACK_RUNTIME/.git" ] && ! git -C "$GSTACK_RUNTIME" --git-dir=.git rev-parse --git-dir >/dev/null 2>&1; then
      _gstack_aside=".git.broken-$(date +%Y%m%d%H%M%S)"
      mv "$GSTACK_RUNTIME/.git" "$GSTACK_RUNTIME/$_gstack_aside"
      echo "  [gstack] NOTICE: $GSTACK_RUNTIME/.git was not a readable repository; moved to $GSTACK_RUNTIME/$_gstack_aside"
      git -C "$GSTACK_RUNTIME" --git-dir=.git --work-tree=. init -q 2>/dev/null || true
    fi
    if [ ! -d "$GSTACK_RUNTIME/.git" ]; then
      rm -rf "$GSTACK_RUNTIME"
      mkdir -p "$GSTACK_RUNTIME"
      git -C "$GSTACK_RUNTIME" --git-dir=.git --work-tree=. init -q 2>/dev/null || true
    fi
    if _gstack_err="$({ git -C "$GSTACK_RUNTIME" --git-dir=.git -c protocol.file.allow=always fetch -q --depth 1 "$GSTACK_PIN_DIR" "$GSTACK_PIN_SHA" \
      && git -C "$GSTACK_RUNTIME" --git-dir=.git --work-tree=. checkout -q -f --detach "$GSTACK_PIN_SHA"; } 2>&1)"; then
      GSTACK_RUNTIME_PINNED=1
    else
      echo "  [gstack] WARNING: could not check the runtime out at the pinned ${GSTACK_PIN_SHA:0:12} — setup skipped; $(gstack_runtime_state); git: $(echo "$_gstack_err" | tr '\n' ' ')"
    fi
  fi

  # Run gstack setup for binary compilation — only ever from the pinned commit
  GSTACK_BROWSER_OK=0
  if [ "$GSTACK_RUNTIME_PINNED" = "1" ] && command -v bun >/dev/null 2>&1 && [ -f "$GSTACK_RUNTIME/setup" ]; then
    if (cd "$GSTACK_RUNTIME" && ./setup --host claude 2>/dev/null); then
      GSTACK_BROWSER_OK=1
    fi
  fi
  if [ "$GSTACK_BROWSER_OK" = "0" ]; then
    echo "  [gstack] WARNING: Browser runtime not available. /browse and /qa skills will not work."
    echo "           Text-based gstack skills (review, ship, plan-*, etc.) are installed and functional."
  fi

  # 3) Link ~/.claude/skills/gstack to the pinned runtime: the gstack skills run
  # their helpers (bin/gstack-skill-start, ...) and read shared files through
  # that path. The helpers are files in the checkout, so the link needs the
  # runtime at the pin, not a finished setup (without bun, setup is skipped).
  # It comes after setup: setup leaves a real directory there alone, but when
  # the path is missing or links to its own tree it registers itself, linking
  # every gstack skill past the allowlist and adding its hooks to settings.json.
  # The next run's pre-clean removes the link, never what it points to, before
  # setup runs again. Without a runtime at the pin, step 1e's router copy stays
  # as before.
  GSTACK_ROOT_LINKED=0
  if [ "$GSTACK_ROOT_FOREIGN" = "1" ]; then
    echo "  [gstack] NOTICE: $GSTACK_ROOT_DIR was not created by this installer (it holds a .git or files it never installed), so it is left as it is and not linked to the pinned runtime $GSTACK_RUNTIME."
    echo "           The gstack skills look for their helpers there. To use the pinned runtime, move that directory out of ~/.claude/skills (e.g. mv \"$GSTACK_ROOT_DIR\" \"$HOME/gstack-skill-backup\"), then re-run install.sh."
  elif [ "$GSTACK_RUNTIME_PINNED" = "1" ]; then
    # Step 1e's directory holds the router copy, and maybe Finder's .DS_Store
    # file. Anything else makes the rmdir below fail.
    rm -f "$GSTACK_ROOT_DIR/SKILL.md" 2>/dev/null || true
    if [ -f "$GSTACK_ROOT_DIR/.DS_Store" ] && [ ! -L "$GSTACK_ROOT_DIR/.DS_Store" ]; then
      rm -f "$GSTACK_ROOT_DIR/.DS_Store" 2>/dev/null || true
    fi
    if ! rmdir "$GSTACK_ROOT_DIR" 2>/dev/null; then
      # Anything else in it is not ours: leave it, put the router copy back.
      cp "$UPSTREAM_DIR/SKILL.md" "$GSTACK_ROOT_DIR/" 2>/dev/null || true
      echo "  [gstack] NOTICE: $GSTACK_ROOT_DIR holds files this installer did not put there, so it keeps the router copy and is not linked to the pinned runtime $GSTACK_RUNTIME. Move those files out, then re-run install.sh."
    else
      ln -sfn "$GSTACK_RUNTIME" "$GSTACK_ROOT_DIR" 2>/dev/null || true
      if [ -L "$GSTACK_ROOT_DIR" ]; then
        GSTACK_ROOT_LINKED=1
        echo "  [gstack] $GSTACK_ROOT_DIR -> $GSTACK_RUNTIME"
      else
        # Git Bash without native symlinks copies the target instead, or fails:
        # remove what ln just made (rmdir above left the path empty) and keep
        # the router copy, as before the link existed.
        rm -rf "${GSTACK_ROOT_DIR:?}"
        mkdir -p "$GSTACK_ROOT_DIR"
        cp "$UPSTREAM_DIR/SKILL.md" "$GSTACK_ROOT_DIR/" 2>/dev/null || true
        echo "  [gstack] NOTICE: ln made no symlink at $GSTACK_ROOT_DIR, so the router is copied as before and the gstack skills run without their helpers. On Git Bash, export MSYS=winsymlinks:nativestrict (SETUP.md) and re-run install.sh."
      fi
    fi
  fi
  # With the helpers linked, every skill preamble runs gstack's update check,
  # which can offer /gstack-upgrade: that would move the runtime past the pin
  # and re-run setup through the link. A value already in config.yaml is the
  # user's and is left as it is.
  if [ "$GSTACK_ROOT_LINKED" = "1" ] \
     && ! "$GSTACK_RUNTIME/bin/gstack-config" has update_check 2>/dev/null \
     && "$GSTACK_RUNTIME/bin/gstack-config" set update_check false >/dev/null 2>&1; then
    echo "  [gstack] update_check turned off: gstack updates arrive through my-claude's upstream/gstack pin (undo: $GSTACK_RUNTIME/bin/gstack-config set update_check true)"
  fi

  # gstack auto-upgrade is never turned on: it would move gstack past the pin.
  # Older my-claude (and my-codex) installs wrote auto_upgrade=true into this
  # file; gstack keeps its own setting in config.yaml and never writes this
  # key, so a true here is theirs and is turned off. Any other value is the
  # user's and is left as it is.
  GSTACK_CONFIG="$HOME/.gstack/config.json"
  if [ -f "$GSTACK_CONFIG" ]; then
    node -e '
      const fs = require("fs");
      const file = process.argv[1];
      const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      if (cfg && cfg.auto_upgrade === true) {
        fs.writeFileSync(file, JSON.stringify({ ...cfg, auto_upgrade: false }, null, 2));
        console.log("  [gstack] auto_upgrade turned off in " + file + " (an earlier my-claude or my-codex install set it)");
      }
    ' "$GSTACK_CONFIG" 2>/dev/null || true
  fi
fi

# ── 1f. superpowers upstream ──
if [ "$SKIP_SUPERPOWERS" = "0" ]; then
  echo "  [superpowers] Installing superpowers..."
  if init_upstream "superpowers" "https://github.com/obra/superpowers"; then
    # Pre-clean: resolve file/symlink vs directory conflicts
    for src in "$UPSTREAM_DIR"/skills/*/; do
      [ ! -d "$src" ] && continue
      name=$(basename "$src")
      target="$HOME/.claude/skills/$name"
      if [ -L "$target" ] || { [ -e "$target" ] && [ ! -d "$target" ]; }; then
        rm -f "$target"
      fi
    done
    if [ -d "$UPSTREAM_DIR/agents" ]; then
      find "$UPSTREAM_DIR/agents" -maxdepth 1 -name '*.md' | while read -r agent_src; do
        agent_base=$(basename "$agent_src")
        if [ -f "$HOME/.claude/agents/$agent_base" ]; then
          echo "  [superpowers] Skipping $agent_base (higher-tier version already installed)"
        else
          cp "$agent_src" "$HOME/.claude/agents/"
          echo "agents/$agent_base" >> "$MANIFEST_TMP"
        fi
      done
    fi
    if [ -d "$UPSTREAM_DIR/skills" ]; then
      # All skills except $SUPERPOWERS_SKILL_EXCLUDE (scripts/skill-allowlists.sh)
      # shellcheck disable=SC2086  # deliberate re-split: newline list -> " a b " for case matching
      _sp_exclude=" $(echo $SUPERPOWERS_SKILL_EXCLUDE) "
      for src in "$UPSTREAM_DIR"/skills/*/; do
        [ -d "$src" ] || continue
        name=$(basename "$src")
        case "$_sp_exclude" in *" $name "*) continue ;; esac
        cp -r "${src%/}" "$HOME/.claude/skills/" 2>/dev/null || true
        manifest_dir "skills/$name"
      done
    fi
  else
    echo "  WARNING: superpowers install failed"
  fi
fi

# ── 1g. archify upstream (one skill directory) ──
if [ "$SKIP_ARCHIFY" = "0" ]; then
  echo "  [archify] Installing archify skill..."
  if init_upstream "archify" "https://github.com/tt-a1i/archify" "$ARCHIFY_PINNED_TAG"; then
    src="$UPSTREAM_DIR/$ARCHIFY_SKILL_SRC_DIR"
    target="$HOME/.claude/skills/$ARCHIFY_SKILL_NAME"
    if [ -d "$src" ]; then
      # Pre-clean: resolve file/symlink vs directory conflicts
      if [ -L "$target" ] || { [ -e "$target" ] && [ ! -d "$target" ]; }; then
        rm -f "$target"
      fi
      mkdir -p "$target"
      cp -r "$src/." "$target/" 2>/dev/null || true
      # Manifest from the SOURCE tree, not manifest_dir on the destination:
      # archify's SKILL.md tells the agent to run `npm install` inside the
      # installed skill, so the destination also holds node_modules/ and
      # rendered diagrams. Those runtime files are user-owned — never
      # manifest-owned, so the cleanup above never deletes them.
      # `|| true` for the same reason manifest_dir carries one: a find that
      # trips on an unreadable path must not abort the install under `set -e`.
      ( cd "$src" && find . -type f ) \
        | sed "s|^\./|skills/$ARCHIFY_SKILL_NAME/|" >> "$MANIFEST_TMP" || true
    else
      echo "  WARNING: archify skill directory not found at $src"
    fi
  else
    echo "  WARNING: archify install failed"
  fi
fi

# Dedup: remove agents/skills that duplicate OMC plugin-provided content
if [ -d "$HOME/.claude/plugins/cache/omc/oh-my-claudecode" ]; then
  _omc_has_version=0
  for _v in "$HOME/.claude/plugins/cache/omc/oh-my-claudecode"/*/; do
    [ -d "$_v" ] && _omc_has_version=1 && break
  done
  if [ "$_omc_has_version" = "1" ] && omc_plugin_enabled; then
    echo "  Deduplicating OMC plugin-provided files..."
    _omc_dedup_count=0
    for _agent in architect.md document-specialist.md explore.md executor.md debugger.md planner.md analyst.md critic.md verifier.md test-engineer.md designer.md writer.md qa-tester.md scientist.md security-reviewer.md code-reviewer.md git-master.md code-simplifier.md; do
      if [ -f "$HOME/.claude/agents/$_agent" ]; then
        rm -f "$HOME/.claude/agents/$_agent"
        _omc_dedup_count=$((_omc_dedup_count + 1))
      fi
    done
    for _skill in ai-slop-cleaner ask autopilot cancel configure-notifications deep-interview deepinit execute external-context hud omc-doctor omc-setup plan project-session-manager ralph ralplan release skill team verify visual-verdict; do
      if [ -d "$HOME/.claude/skills/$_skill" ]; then
        rm -rf "$HOME/.claude/skills/$_skill"
        _omc_dedup_count=$((_omc_dedup_count + 1))
      fi
    done
    [ "$_omc_dedup_count" -gt 0 ] && echo "  Removed $_omc_dedup_count plugin duplicates"
  fi
fi

echo "  Plugin files installed"

# ── 2. Hooks ──
echo "[2/6] Installing hooks..."
mkdir -p "$HOME/.claude/hooks"
cp "$SCRIPT_DIR/hooks/hooks.json"                "$HOME/.claude/hooks/"
# Dependency-free modules first, so a session that starts mid-copy never
# loads a hook whose require() target is not there yet.
cp "$SCRIPT_DIR/hooks/adoption-store.js"           "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/learning-store.js"           "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/agent-log.js"                "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/session-start.sh"           "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/stop-profile-update.js"     "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/stop-session-enforcement.js" "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/stop-final-report.js"        "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/advisor-gate.js"             "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/persona-rule.js"             "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/briefing-runtime.js"         "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/session-sync.js"             "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/session-end.js"              "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/context-budget.js"           "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/agent-budget-guard.js"        "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/agent-budget-notice.js"       "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/vault-enforcer.js"           "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/build-registry.js"           "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/route-hint.js"               "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/routing-map.json"            "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/adoption-tracker.js"         "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/adoption-cli.js"             "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/learning-cli.js"             "$HOME/.claude/hooks/"
cp "$SCRIPT_DIR/hooks/learning-review.js"          "$HOME/.claude/hooks/"
for f in hooks.json session-start.sh stop-profile-update.js stop-session-enforcement.js stop-final-report.js advisor-gate.js persona-rule.js briefing-runtime.js session-sync.js session-end.js context-budget.js agent-budget-guard.js agent-budget-notice.js vault-enforcer.js build-registry.js route-hint.js routing-map.json adoption-store.js adoption-tracker.js adoption-cli.js agent-log.js learning-store.js learning-cli.js learning-review.js; do
  echo "hooks/$f" >> "$MANIFEST_TMP"
done
mkdir -p "$HOME/.claude/scripts"
cp "$SCRIPT_DIR/scripts/validate-hooks.js" "$HOME/.claude/scripts/"
echo "  Hooks installed"

# ── 3. MCP servers ──
echo "[3/6] Registering MCP servers..."
# One `claude mcp add` per server. There is no bulk "import this .mcp.json"
# subcommand in Claude Code, so these calls are the registration, not a
# fallback. .mcp.json stays as the project-scope declaration of the same set;
# scripts/merge-settings.js writes the user-scope copy into settings.json.
claude mcp add context7  --transport http --scope user "https://mcp.context7.com/mcp" 2>/dev/null || true
claude mcp add exa       --transport http --scope user "https://mcp.exa.ai/mcp?tools=web_search_exa" 2>/dev/null || true
claude mcp add grep_app  --transport http --scope user "https://mcp.grep.app" 2>/dev/null || true
# stdio servers — the CLIs are installed by step [5e] below.
# --open-web-dashboard False: Claude Code spawns this server, so a browser tab
# popping open on every session start is noise; the dashboard still runs.
# `claude mcp add` is not an upsert: if the name already exists it errors and
# the 2>/dev/null||true below swallows that, so a changed argument list never
# reaches an already-installed machine. This harness owns these two
# registrations, so remove any existing one first and re-add with current args.
if [ "$INSTALL_SERENA" = "1" ]; then
  claude mcp remove serena -s user 2>/dev/null || true
  claude mcp add --scope user serena   -- serena start-mcp-server --context claude-code --project-from-cwd --open-web-dashboard False 2>/dev/null || true
fi
if [ "$INSTALL_HEADROOM" = "1" ]; then
  claude mcp remove headroom -s user 2>/dev/null || true
  claude mcp add --scope user headroom -- headroom mcp serve 2>/dev/null || true
fi
echo "  MCP servers registered"

# ── 4. Merge settings.json ──
echo "[4/6] Merging settings.json..."
node "$SCRIPT_DIR/scripts/merge-settings.js"

# ── 4b. Merge hooks from hooks.json into settings.json ──
echo "[4b] Merging hooks into settings.json..."
node "$SCRIPT_DIR/scripts/merge-hooks.js" "$SCRIPT_DIR/hooks/hooks.json"

# ── 4c. HUD (statusline) ──
echo "[4c] Installing HUD statusline..."
HUD_DIR="$HOME/.claude/hud"
mkdir -p "$HUD_DIR/lib"
if [ -f "$SCRIPT_DIR/upstream/omc/scripts/lib/hud-wrapper-template.txt" ]; then
  cp "$SCRIPT_DIR/upstream/omc/scripts/lib/hud-wrapper-template.txt" "$HUD_DIR/omc-hud.mjs"
  cp "$SCRIPT_DIR/upstream/omc/scripts/lib/config-dir.mjs" "$HUD_DIR/lib/config-dir.mjs"
  # Remove legacy .js version if present
  rm -f "$HUD_DIR/omc-hud.js" 2>/dev/null || true
  # Make executable on Unix
  chmod +x "$HUD_DIR/omc-hud.mjs" 2>/dev/null || true
  echo "  HUD wrapper installed"
else
  echo "  WARNING: OMC upstream not found, skipping HUD (run with submodules initialized)"
fi

# ── 5. Companion tools ──

# 5a. Anthropic Official Skills (proprietary — cannot be bundled)
echo "[5/6] Installing companion tools..."
echo "  [5a] Anthropic skills..."
# shellcheck source=scripts/anthropic-skills.sh
. "$SCRIPT_DIR/scripts/anthropic-skills.sh"
if anthropic_skills_installed; then
  echo "    Anthropic skills already installed"
else
  make_temp _tmp_skills -d
  git clone --depth 1 https://github.com/anthropics/skills.git "$_tmp_skills/skills" 2>/dev/null || true
  if [ -d "$_tmp_skills/skills/skills" ]; then
    mkdir -p "$HOME/.claude/skills"
    # Deliberately manifest-exempt: this clone only runs once (the
    # anthropic_skills_installed guard above skips it afterwards). Tracking
    # it would make every update delete these skills at cleanup time and
    # re-clone the whole anthropics/skills repo. Left fully untracked rather
    # than half-tracked. The same copy repairs a husk (a skill directory
    # whose SKILL.md was deleted): cp -r into the existing directory
    # restores SKILL.md and keeps the other files.
    cp -r "$_tmp_skills/skills/skills/"* "$HOME/.claude/skills/"
    echo "    Anthropic skills installed via git clone"
  else
    echo "    WARNING: Could not install Anthropic skills"
  fi
fi

# 5b. OMC CLI (npm package)
# The version upstream/omc pins (its package.json) when npm has it, otherwise
# the newest published version below it: upstream tags a release in git before
# it publishes it to npm. Never npm @latest and never anything above the pin.
# The pin bounds the version only: the npm tarball (its compiled dist/, its
# postinstall script, then `omc setup`) is not the git source the upstream scan
# reviewed, and its contents are trusted as the registry serves them. One
# `npm view` per run; when it cannot be read, the CLI is left as it is. npm
# failures never fail the install.
echo "  [5b] OMC CLI..."
_OMC_PIN_VER="$(node -e 'console.log(require(process.argv[1]).version || "")' "$SCRIPT_DIR/upstream/omc/package.json" 2>/dev/null || true)"
_OMC_HUD_OK=false
_OMC_PKG_DIR="$(npm root -g 2>/dev/null)/oh-my-claude-sisyphus"
_OMC_PKG_HUD="$_OMC_PKG_DIR/dist/hud/index.js"
[ -f "$_OMC_PKG_HUD" ] && _OMC_HUD_OK=true
_OMC_USE_VER=""
if [ -z "$_OMC_PIN_VER" ]; then
  echo "    WARNING: upstream/omc is not checked out, so the pinned OMC version is unknown — OMC CLI left as it is"
else
  warn_unsynced_submodule omc
  # Prints the pin if npm lists it, else the highest listed version below it
  # (compared per numeric field; a prerelease counts only when it is the pin),
  # else nothing.
  _OMC_USE_VER="$(npm view oh-my-claude-sisyphus versions --json 2>/dev/null | node -e '
    const pin = process.argv[1];
    let raw = "";
    process.stdin.on("data", (chunk) => { raw += chunk; }).on("end", () => {
      let list;
      try { list = JSON.parse(raw); } catch (e) { return; }
      if (typeof list === "string") list = [list];
      if (!Array.isArray(list)) return;
      if (list.includes(pin)) { console.log(pin); return; }
      const fields = (v) => (typeof v === "string" && /^\d+(\.\d+)*$/.test(v) ? v.split(".").map(Number) : null);
      const compare = (a, b) => {
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
          if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
        }
        return 0;
      };
      const core = fields(pin.split(/[-+]/)[0]);
      if (!core) return;
      const below = list.filter((v) => fields(v) && compare(fields(v), core) < 0);
      if (below.length) console.log(below.reduce((a, b) => (compare(fields(b), fields(a)) > 0 ? b : a)));
    });
  ' "$_OMC_PIN_VER" 2>/dev/null || true)"
  if [ -z "$_OMC_USE_VER" ]; then
    echo "    WARNING: npm listed no oh-my-claude-sisyphus version at or below the pinned $_OMC_PIN_VER (or could not be read) — OMC CLI left as it is"
  elif [ "$_OMC_USE_VER" != "$_OMC_PIN_VER" ]; then
    echo "    OMC $_OMC_PIN_VER (pinned) is not on npm yet; using $_OMC_USE_VER, the newest published version not above the pin"
  fi
fi
if [ -n "$_OMC_USE_VER" ]; then
  if command -v omc >/dev/null 2>&1 && [ "$_OMC_HUD_OK" = "true" ]; then
    # The version npm manages, not whichever omc comes first on PATH.
    _OMC_INSTALLED_VER="$(node -e 'console.log(require(process.argv[1]).version || "")' "$_OMC_PKG_DIR/package.json" 2>/dev/null || true)"
    echo "    OMC already installed (${_OMC_INSTALLED_VER:-unknown}; pinned $_OMC_PIN_VER)"
    if [ "$_OMC_INSTALLED_VER" != "$_OMC_USE_VER" ]; then
      if npm i -g "oh-my-claude-sisyphus@$_OMC_USE_VER"; then
        echo "    OMC set to $_OMC_USE_VER"
      else
        echo "    WARNING: npm could not install oh-my-claude-sisyphus@$_OMC_USE_VER (continuing with ${_OMC_INSTALLED_VER:-unknown})"
      fi
    fi
  else
    if command -v omc >/dev/null 2>&1 && [ "$_OMC_HUD_OK" = "false" ]; then
      echo "    OMC found but HUD missing (broken install), reinstalling..."
    fi
    if npm i -g "oh-my-claude-sisyphus@$_OMC_USE_VER"; then
      omc setup 2>/dev/null || true
      echo "    OMC $_OMC_USE_VER installed"
    else
      echo "    WARNING: npm could not install oh-my-claude-sisyphus@$_OMC_USE_VER"
    fi
  fi
fi

# Sync OMC npm package to plugin cache (HUD reads from cache first)
_OMC_NPM_DIR="$(npm root -g 2>/dev/null)/oh-my-claude-sisyphus"
_OMC_CACHE_BASE="$HOME/.claude/plugins/cache/omc/oh-my-claudecode"
if [ -d "$_OMC_NPM_DIR/dist" ]; then
  _OMC_VER="$(node -e "console.log(require('$_OMC_NPM_DIR/package.json').version)" 2>/dev/null || echo "")"
  if [ -n "$_OMC_VER" ] && [ ! -d "$_OMC_CACHE_BASE/$_OMC_VER/dist" ]; then
    echo "    Syncing OMC v$_OMC_VER to plugin cache..."
    mkdir -p "$_OMC_CACHE_BASE/$_OMC_VER"
    cp -r "$_OMC_NPM_DIR/"* "$_OMC_CACHE_BASE/$_OMC_VER/" 2>/dev/null || true
  fi
fi

# 5b-2. OMC plugin integrity: a plugin version cached without its dist/ folder
# (v5.8.6) breaks every hook script that imports it. Repairs only a broken
# plugin; a working one is never refreshed (scripts/check-omc-plugin.sh --update
# does that on request). Never fails the install.
if [ "$SKIP_OMC" = "0" ]; then
  bash "$SCRIPT_DIR/scripts/check-omc-plugin.sh" || true
fi

# 5c. omo CLI + dependencies (npm packages)
echo "  [5c] omo CLI..."
if command -v oh-my-opencode >/dev/null 2>&1; then
  echo "    omo already installed"
else
  # An exact version, like the other npm CLIs; upstream/SOURCES.json carries the same pin.
  npm i -g oh-my-opencode@3.17.3
  oh-my-opencode install --no-tui --claude=yes --openai=no --gemini=no --copilot=no 2>/dev/null || true
  echo "    omo installed"
fi
# codeburn is a companion tool; the other two are always installed.
if [ "$INSTALL_CODEBURN" = "1" ]; then
  npm i -g @ast-grep/cli@0.45.3 @code-yeongyu/comment-checker@0.8.2 codeburn@0.9.25 2>/dev/null || true
else
  npm i -g @ast-grep/cli@0.45.3 @code-yeongyu/comment-checker@0.8.2 2>/dev/null || true
fi
# codeburn's usage guard installs by default (no --statusline: OMC HUD owns
# the statusline). Its hard cap is estimated from the transcript at API
# list-price rates, so on a subscription plan a normal session reaches the
# $15 default in minutes and the guard starts denying every tool call — the
# session "works then stops". codeburn-guard-policy.js disables that default
# cap right after install; --no-codeburn-guard skips the guard entirely.
CODEBURN_GUARD_STATUS="skipped (not selected)"
if [ "$INSTALL_CODEBURN" = "1" ] && [ "$INSTALL_CODEBURN_GUARD" = "1" ]; then
  if command -v codeburn >/dev/null 2>&1; then
    _CB_GUARD_INSTALLED_LINE="$(codeburn guard status 2>/dev/null | grep 'installed:' || true)"
    case "$_CB_GUARD_INSTALLED_LINE" in
      *global*)
        echo "  codeburn guard hooks already installed"
        _CB_GUARD_INSTALL_OK=1
        ;;
      *)
        if codeburn guard install --global 2>/dev/null; then
          echo "  codeburn guard hooks installed"
          _CB_GUARD_INSTALL_OK=1
        else
          echo "  WARNING: codeburn guard install failed"
          _CB_GUARD_INSTALL_OK=0
        fi
        ;;
    esac
    if [ "$_CB_GUARD_INSTALL_OK" = "1" ]; then
      if _CB_CAP_LABEL="$(node "$SCRIPT_DIR/scripts/codeburn-guard-policy.js")"; then
        CODEBURN_GUARD_STATUS="installed (${_CB_CAP_LABEL})"
      else
        CODEBURN_GUARD_STATUS="installed (cap policy skipped — see warning above)"
      fi
    else
      CODEBURN_GUARD_STATUS="skipped (guard install failed)"
    fi
  else
    echo "  WARNING: codeburn not on PATH, skipping codeburn guard install"
    CODEBURN_GUARD_STATUS="skipped (codeburn not on PATH)"
  fi
elif [ "$INSTALL_CODEBURN" = "1" ]; then
  CODEBURN_GUARD_STATUS="skipped (--no-codeburn-guard)"
fi

# 5c-lsp. Language servers for the plugin's .lsp.json declaration (typescript + python).
# Binaries must be on PATH (docs: plugins-reference → LSP servers); a missing binary
# only disables that one server, so this stays non-fatal.
echo "  [5c-lsp] Language servers (typescript-language-server, pyright)..."
command -v typescript-language-server >/dev/null 2>&1 || npm i -g typescript-language-server typescript 2>/dev/null || true
command -v pyright-langserver >/dev/null 2>&1 || npm i -g pyright 2>/dev/null || true

# 5d. Karpathy guidelines (a marked block in CLAUDE.md)
echo "  [5d] Karpathy guidelines..."
# The block is found by a marker WE write, not by the fetched text: the
# upstream guidelines never contain the word "karpathy", so the old content
# sniff never matched and every install re-appended the whole block (10 copies
# accumulated in the wild).
# Sweep up the copies those pre-marker installs already appended (13 of them on
# one real machine). Runs from $SCRIPT_DIR like the other install-time node
# helpers; it never needs to exist in ~/.claude. Non-fatal under `set -e`.
node "$SCRIPT_DIR/scripts/dedupe-karpathy.js" "$HOME/.claude/CLAUDE.md" || true
# Pinned to a specific commit SHA + checksum to prevent supply chain attacks.
# To upgrade: update SHA and EXPECTED_CHECKSUM together. The fetch runs on
# every install rather than only when the marker is missing, so a bumped pin
# reaches a machine that already carries the block; only checksum-verified
# content is ever written, and a failed download leaves the installed block
# exactly where it is.
KARPATHY_SHA="aa4467f0b33e1e80d11c7c043d4b27e7c79a73a3"
KARPATHY_URL="https://raw.githubusercontent.com/forrestchang/andrej-karpathy-skills/${KARPATHY_SHA}/CLAUDE.md"
KARPATHY_EXPECTED_CHECKSUM="694a2d721e41c385f3db492838c23299826df5ba9809e3b0721aac70021e196a"
make_temp _tmp_karpathy
if curl -sL "$KARPATHY_URL" -o "$_tmp_karpathy" 2>/dev/null; then
  ACTUAL_CHECKSUM=$(sha256 "$_tmp_karpathy")
  if [ "$ACTUAL_CHECKSUM" = "$KARPATHY_EXPECTED_CHECKSUM" ]; then
    # Replaces the marked block in place, or appends it when it is absent, and
    # writes nothing when the file already holds this exact content.
    node "$SCRIPT_DIR/scripts/dedupe-karpathy.js" --install \
      "$HOME/.claude/CLAUDE.md" "$_tmp_karpathy" \
      || echo "    WARNING: could not write the Karpathy guidelines"
  else
    echo "    WARNING: Checksum mismatch, skipping Karpathy guidelines"
  fi
else
  echo "    WARNING: download failed, keeping the installed Karpathy guidelines"
fi

# 5e. uv + MCP tool CLIs (serena, headroom)
# Both MCP servers registered in step [3] are stdio servers that run a local
# Python CLI, so the harness has to bring its own uv and install them itself —
# a clone of this repo plus `bash install.sh` is the whole prerequisite list.
# Every command here is non-fatal: a missing CLI disables one MCP server, it
# does not break the install.
# uv itself is only worth installing when at least one of the two tools it
# carries was selected.
_UV_TOOL_NAMES=""
if [ "$INSTALL_SERENA"   = "1" ]; then _UV_TOOL_NAMES="$_UV_TOOL_NAMES, serena"; fi
if [ "$INSTALL_HEADROOM" = "1" ]; then _UV_TOOL_NAMES="$_UV_TOOL_NAMES, headroom"; fi
_UV_TOOL_NAMES="${_UV_TOOL_NAMES#, }"
if [ -z "$_UV_TOOL_NAMES" ]; then
  echo "  [5e] uv + MCP tool CLIs: SKIPPED (not selected)"
else
  echo "  [5e] uv + MCP tool CLIs ($_UV_TOOL_NAMES)..."
  if ! command -v uv >/dev/null 2>&1; then
    echo "    uv not found, installing via the official installer..."
    curl -LsSf https://astral.sh/uv/install.sh | sh >/dev/null 2>&1 || echo "    WARNING: uv install failed"
  fi
  # The uv installer drops uv and every `uv tool` shim in ~/.local/bin, which is
  # not on PATH in a non-login shell. Prepend it for the rest of this script.
  case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) PATH="$HOME/.local/bin:$PATH"; export PATH ;;
  esac

  if command -v uv >/dev/null 2>&1; then
    _UV_TOOLS="$(uv tool list 2>/dev/null || echo "")"
    # serena-agent — symbol-level code navigation and editing (LSP-backed).
    if [ "$INSTALL_SERENA" = "1" ]; then
      case "$_UV_TOOLS" in
        *"serena-agent v1.7.0"*) echo "    serena-agent 1.7.0 already installed" ;;
        *) uv tool install -p 3.13 serena-agent==1.7.0 >/dev/null 2>&1 \
             && echo "    serena-agent 1.7.0 installed" \
             || echo "    WARNING: serena-agent install failed" ;;
      esac
    fi
    # headroom-ai — tool-output compression exposed over MCP. The proxy mode
    # (`headroom proxy` + ANTHROPIC_BASE_URL) works on a subscription login too,
    # but it is left to the user: Claude Code cannot connect while the proxy is
    # down, so starting one automatically would be a new way to break a session.
    # MCP mode has no such failure mode and is what this installer wires up.
    if [ "$INSTALL_HEADROOM" = "1" ]; then
      case "$_UV_TOOLS" in
        *"headroom-ai v0.40.0"*) echo "    headroom-ai 0.40.0 already installed" ;;
        *) uv tool install --python 3.13 "headroom-ai[all]==0.40.0" >/dev/null 2>&1 \
             && echo "    headroom-ai 0.40.0 installed" \
             || echo "    WARNING: headroom-ai install failed" ;;
      esac
    fi

    # Serena keeps a global config; create it once and turn off the launch-time
    # browser pop-up there too. The registered server passes
    # `--open-web-dashboard False`, which overrides this setting, so the config
    # write is belt-and-braces for servers started by hand. Only written when
    # this run creates the file, so a config the user has tuned is never
    # rewritten.
    SERENA_CONFIG="$HOME/.serena/serena_config.yml"
    if [ "$INSTALL_SERENA" = "1" ] && command -v serena >/dev/null 2>&1 && [ ! -f "$SERENA_CONFIG" ]; then
      serena init >/dev/null 2>&1 || true
      if [ -f "$SERENA_CONFIG" ]; then
        # `serena config` only offers an interactive `edit`, so patch the key.
        sed -i.bak 's/^web_dashboard_open_on_launch: true$/web_dashboard_open_on_launch: false/' "$SERENA_CONFIG" \
          && rm -f "$SERENA_CONFIG.bak"
        # Report what actually landed: a future serena release that renames or
        # drops the key would leave the sed a no-op, and claiming success then
        # hides it.
        if grep -q '^web_dashboard_open_on_launch: false$' "$SERENA_CONFIG"; then
          echo "    serena config created (dashboard auto-open off)"
        else
          echo "    serena config created, but web_dashboard_open_on_launch not found — the MCP server still passes --open-web-dashboard False"
        fi
      fi
    fi

    # `uv tool` shims live in ~/.local/bin. Claude Code launches the stdio MCP
    # servers by bare command name, so that directory has to be on the PATH the
    # editor inherits. This script prepended it for itself above; tell the user
    # how to make it permanent rather than editing their shell profile for them.
    for _cli in $(printf '%s' "$_UV_TOOL_NAMES" | tr -d ','); do
      command -v "$_cli" >/dev/null 2>&1 \
        || echo "    WARNING: $_cli not on PATH — run 'uv tool update-shell' so its MCP server can start"
    done
  else
    echo "    WARNING: uv unavailable — the $_UV_TOOL_NAMES MCP server(s) will not start"
  fi
fi

# 5f. Shared local dashboards (my-claude + my-codex)
# The helper locks a cross-harness state directory, identifies an existing
# service before reusing it, and never kills an unknown port owner. Failures are
# diagnostic only: the CLI/MCP installation remains usable without dashboards.
# The helper takes the services to ensure as positional arguments; with none it
# still ensures both, which is what the my-codex copy relies on.
_SHARED_SERVICES=""
if [ "$INSTALL_CODEBURN" = "1" ]; then _SHARED_SERVICES="$_SHARED_SERVICES codeburn"; fi
if [ "$INSTALL_HEADROOM" = "1" ]; then _SHARED_SERVICES="$_SHARED_SERVICES headroom"; fi
if [ -z "$_SHARED_SERVICES" ]; then
  echo "  [5f] shared local dashboards: SKIPPED (not selected)"
else
  echo "  [5f] shared local dashboards ($(printf '%s' "${_SHARED_SERVICES# }" | tr ' ' ','))..."
  # shellcheck disable=SC2086 # deliberate word splitting: one argument per service
  bash "$SCRIPT_DIR/scripts/ensure-shared-local-services.sh" $_SHARED_SERVICES || \
    echo "    WARNING: shared local dashboard setup failed"
fi

# 5g. my-claude plugin refresh (keep the two install routes in sync)
# my-claude can be installed via this script (copies files into ~/.claude and
# merges hooks into settings.json) or via the Claude Code plugin system
# (`/plugin marketplace add` + `/plugin install`, which registers
# hooks/hooks.json on its own). If both routes were used and the plugin clone
# is stale, it keeps re-registering hooks this repo has already removed — so
# refresh it here too, best-effort, whenever it is present.
echo "  [5g] my-claude plugin (marketplace route, if installed)..."
PLUGIN_REFRESH_STATUS="not installed (skipped)"
if command -v claude >/dev/null 2>&1; then
  _PLUGIN_LIST="$(claude plugin list 2>/dev/null || true)"
  case "$_PLUGIN_LIST" in
    *my-claude@my-claude*)
      claude plugin marketplace update my-claude 2>/dev/null || true
      claude plugin update my-claude@my-claude 2>/dev/null || true
      _PLUGIN_LIST_AFTER="$(claude plugin list 2>/dev/null || true)"
      _PLUGIN_VERSION="$(printf '%s\n' "$_PLUGIN_LIST_AFTER" | awk '/my-claude@my-claude/{found=1; next} found && /Version:/{print $2; exit}')"
      if [ -n "$_PLUGIN_VERSION" ]; then
        PLUGIN_REFRESH_STATUS="refreshed to $_PLUGIN_VERSION"
      else
        PLUGIN_REFRESH_STATUS="refreshed"
      fi
      ;;
  esac
fi
echo "  my-claude plugin: $PLUGIN_REFRESH_STATUS"

# The OMC Claude plugin is not refreshed: `claude plugin update` moves a plugin
# to the newest version its marketplace lists, `claude plugin marketplace
# update` pulls that listing from upstream, and neither takes a version or ref
# (Claude Code 2.1.325), so a refresh would bypass the upstream/omc pin. Only
# `marketplace add` takes a ref, and re-adding means `marketplace remove`, which
# uninstalls the plugin. The installed version is reported against the pin.
echo "  [5h] OMC plugin (marketplace route, if installed)..."
OMC_PLUGIN_STATUS="not installed (skipped)"
if command -v claude >/dev/null 2>&1; then
  _PLUGIN_LIST="$(claude plugin list 2>/dev/null || true)"
  case "$_PLUGIN_LIST" in
    *oh-my-claudecode@omc*)
      _PLUGIN_VERSION="$(printf '%s\n' "$_PLUGIN_LIST" | awk '/oh-my-claudecode@omc/{found=1; next} found && /Version:/{print $2; exit}')"
      OMC_PLUGIN_STATUS="${_PLUGIN_VERSION:-installed}, left as is (pinned ${_OMC_PIN_VER:-unknown})"
      ;;
  esac
fi
echo "  OMC plugin: $OMC_PLUGIN_STATUS"

# Write the manifest from provenance-tracked entries (MANIFEST_TMP), not from
# scanning $HOME/.claude directories. A directory scan would also pick up
# user-owned files that happen to sit in the same folders (a custom agent
# dropped into ~/.claude/agents/, a hand-written skill, etc.), and those would
# then be deleted on a future update by the manifest-diff cleanup above.
# The final "still exists on disk" filter drops any entry that dedup steps
# removed after it was recorded (e.g. OMC-plugin-duplicate agents/skills).
sort -u "$MANIFEST_TMP" | while IFS= read -r rel_path; do
  [ -e "$HOME/.claude/$rel_path" ] && printf '%s\n' "$rel_path"
done > "$HOME/.claude/.my-claude-manifest"
echo "  Manifest saved ($(wc -l < "$HOME/.claude/.my-claude-manifest") entries)"
echo "$SCRIPT_DIR" > "$HOME/.claude/.my-claude-repo-path" 2>/dev/null || true
# Remember the optional skill lanes so a later plain `bash install.sh` keeps them.
printf '%s\n' "$SKILL_LANES" > "$SKILL_LANES_FILE" 2>/dev/null || true

# ── 6. Verification ──
# `command -v` only proves a file sits on PATH. Each probe below actually runs
# the tool: a cheap local call — no network, no server, no browser, well under
# a second. Every probe is non-fatal under `set -euo pipefail`; a FAIL is
# reported and the install still completes.
probe() {  # probe <binary> <command...>
  _probe_bin="$1"; shift
  command -v "$_probe_bin" >/dev/null 2>&1 || { echo "MISSING (not on PATH)"; return 0; }
  _probe_cmd="$*"
  if _probe_out=$("$@" 2>/dev/null); then
    # A one-line banner (`serena --version`) is the most useful thing to show;
    # anything longer (a JSON report) is summarised by the command that ran.
    _probe_lines=$(printf '%s\n' "$_probe_out" | wc -l | tr -d ' ')
    if [ "$_probe_lines" = "1" ] && [ -n "$_probe_out" ] && [ ${#_probe_out} -le 40 ]; then
      echo "OK ($_probe_out)"
    else
      echo "OK (ran \`$_probe_cmd\`)"
    fi
  else
    echo "FAIL (\`$_probe_cmd\` exited non-zero)"
  fi
}

# archify ships as a skill, not a binary: render its own bundled example into a
# registered temp directory and require a non-empty result. The verdict goes to
# ARCHIFY_PROBE_RESULT, and the function is called directly rather than inside
# $(...): a subshell would lose the temp-path registration.
ARCHIFY_PROBE_RESULT=""
probe_archify() {
  local _ar_dir="$HOME/.claude/skills/archify" _ar_tmp
  if [ ! -f "$_ar_dir/SKILL.md" ]; then
    ARCHIFY_PROBE_RESULT="MISSING (skill not installed)"
    return 0
  fi
  if [ ! -f "$_ar_dir/bin/archify.mjs" ] || [ ! -f "$_ar_dir/examples/agent-run.lifecycle.json" ]; then
    ARCHIFY_PROBE_RESULT="SKIPPED (SKILL.md present, renderer or example missing)"
    return 0
  fi
  make_temp _ar_tmp -d || { ARCHIFY_PROBE_RESULT="FAIL (no temp directory)"; return 0; }
  if ( cd "$_ar_dir" && node bin/archify.mjs render lifecycle examples/agent-run.lifecycle.json "$_ar_tmp/probe.html" ) >/dev/null 2>&1 && [ -s "$_ar_tmp/probe.html" ]; then
    ARCHIFY_PROBE_RESULT="OK (rendered examples/agent-run.lifecycle.json, $(wc -c < "$_ar_tmp/probe.html" | tr -d ' ') bytes)"
  else
    ARCHIFY_PROBE_RESULT="FAIL (bin/archify.mjs render produced no output)"
  fi
}

echo ""
echo "[6/6] Verification"
echo "  agents (core):    $(find "$HOME/.claude/agents" -name '*.md' 2>/dev/null | wc -l | tr -d ' ') files"
echo "  skills:           $(find "$HOME/.claude/skills" -maxdepth 1 -mindepth 1 -type d 2>/dev/null | wc -l | tr -d ' ') installed"
echo "  rules:            $(find "$HOME/.claude/rules"  -name '*.md' 2>/dev/null | wc -l | tr -d ' ') files"
echo "  skill lanes:      ${SKILL_LANES:-default}"
echo "  hooks:            $(find "$HOME/.claude/hooks"  -type f      2>/dev/null | wc -l | tr -d ' ') files"
echo "  omc:              $(command -v omc            >/dev/null 2>&1 && echo 'OK' || echo 'MISSING')"
echo "  omo:              $(command -v oh-my-opencode >/dev/null 2>&1 && echo 'OK' || echo 'MISSING')"
echo "  ast-grep:         $(command -v ast-grep       >/dev/null 2>&1 && echo 'OK' || echo 'MISSING')"
if [ "$INSTALL_CODEBURN" = "1" ]; then
  echo "  codeburn:         $(probe codeburn codeburn report --format json --period today)"
else
  echo "  codeburn:         SKIPPED (not selected)"
fi
echo "  codeburn guard:   $CODEBURN_GUARD_STATUS"
if [ -n "$_UV_TOOL_NAMES" ]; then
  echo "  uv:               $(command -v uv >/dev/null 2>&1 && echo "OK ($(uv --version 2>/dev/null))" || echo 'MISSING')"
else
  echo "  uv:               SKIPPED (not selected)"
fi
if [ "$INSTALL_SERENA" = "1" ]; then
  echo "  serena (MCP):     $(probe serena serena --version)"
else
  echo "  serena (MCP):     SKIPPED (not selected)"
fi
if [ "$INSTALL_HEADROOM" = "1" ]; then
  echo "  headroom (MCP):   $(probe headroom headroom --version)"
else
  echo "  headroom (MCP):   SKIPPED (not selected)"
fi
probe_archify
echo "  archify (skill):  $ARCHIFY_PROBE_RESULT"
echo "  tmux:             $(command -v tmux >/dev/null 2>&1 && echo "OK ($(tmux -V))" || echo 'NOT INSTALLED (optional)')"
echo "  hud:              $(test -f "$HOME/.claude/hud/omc-hud.mjs" && echo 'OK' || echo 'MISSING')"
echo "  my-claude plugin: $PLUGIN_REFRESH_STATUS"
TEAMMATE_MODE=$(node -e "try{const h=process.env.HOME||process.env.USERPROFILE;console.log(JSON.parse(require('fs').readFileSync(h+'/.claude/settings.json','utf8')).teammateMode||'in-process (default)')}catch(e){console.log('auto')}")
echo "  version:          v${INSTALLING_VERSION}"
echo "  teammateMode:     $TEAMMATE_MODE"
echo ""
if [ -z "$TOOLS_SELECTED" ]; then
  echo "  Companion tools were skipped; re-run with --yes to install them."
  echo ""
else
  echo "Open these"
  if [ "$INSTALL_SERENA" = "1" ]; then
    echo "  Serena dashboard:   http://localhost:24282/dashboard/index.html"
    echo "                      (live whenever a Claude session has the serena MCP server up)"
  fi
  if [ "$INSTALL_CODEBURN" = "1" ]; then
    echo "  codeburn dashboard: http://127.0.0.1:4747 (shared service started or reused above)"
  fi
  if [ "$INSTALL_HEADROOM" = "1" ]; then
    echo "  Headroom stats:      http://127.0.0.1:8787/stats"
    echo "                       (may be empty until a client explicitly routes through the proxy)"
  fi
  echo ""
  if [ -n "$_UV_TOOL_NAMES" ]; then
    echo "  The $_UV_TOOL_NAMES MCP server(s) start automatically with each Claude Code session."
  fi
  echo ""
fi
# Record installed version
echo "$INSTALLING_VERSION" > "$HOME/.claude/.my-claude-version"
git -C "$SCRIPT_DIR" rev-parse --short=12 HEAD 2>/dev/null > "$HOME/.claude/.my-claude-installed-sha" || true

echo "=== Install complete ==="
