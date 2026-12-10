#!/bin/bash
# Token Monitor org agent installer for macOS (per user, no admin rights).
#
# Double-click in Finder, or run from Terminal. It copies the bundled Node
# runtime, agent and tokscale into ~/Library/Application Support/TokenMonitorAgent,
# asks for your name, the hub address and secret, writes the agent settings
# and registers a launchd LaunchAgent that starts at login and restarts the
# agent if it exits. Running it again upgrades in place.
#
# Unattended (MDM / IT):
#   TOKEN_MONITOR_SECRET=xxxx ./install.command --person "Arun K" --hub 192.168.1.10 --quiet
# Options:
#   --person NAME, --hub ADDRESS   skip those questions
#   --quiet                        no dialogs; secret from $TOKEN_MONITOR_SECRET
#                                  (or the saved one on reinstall)
#   --skip-hub-check               do not contact the hub during install
#   --dry-run                      do everything except launchctl, xattr and
#                                  dialogs; for build checks. TM_INSTALL_DIR,
#                                  TM_LAUNCH_AGENTS_DIR and TM_NODE redirect
#                                  the install folder, plist folder and node.

set -euo pipefail
exec 3>&1  # dry-run lines stay visible when a command's output is redirected

LABEL="com.tokenmonitor.org-agent"
TITLE="Token Monitor Agent"
HERE="$(cd "$(dirname "$0")" && pwd)"
PAYLOAD="$HERE/payload"
INSTALL_DIR="${TM_INSTALL_DIR:-$HOME/Library/Application Support/TokenMonitorAgent}"
LAUNCH_AGENTS_DIR="${TM_LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}"
PLIST="$LAUNCH_AGENTS_DIR/$LABEL.plist"
APP="$INSTALL_DIR/app"
LOGS="$INSTALL_DIR/logs"
STATE="$INSTALL_DIR/state"
ENV_FILE="$APP/.env"

PERSON=""
HUB=""
QUIET=0
DRY_RUN=0
SKIP_CHECK=0
while [ $# -gt 0 ]; do
  case "$1" in
    --person) PERSON="${2:-}"; shift 2 ;;
    --hub) HUB="${2:-}"; shift 2 ;;
    --quiet) QUIET=1; shift ;;
    --dry-run) DRY_RUN=1; QUIET=1; shift ;;
    --skip-hub-check) SKIP_CHECK=1; shift ;;
    *) echo "Unknown option: $1" >&2; exit 64 ;;
  esac
done

mkdir -p "$LOGS"
INSTALL_LOG="$LOGS/install.log"
log() { printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$*" | tee -a "$INSTALL_LOG" >&2; }

has_gui() { [ "$QUIET" -eq 0 ] && command -v osascript >/dev/null 2>&1; }

# message TEXT [stop|caution|note]
message() {
  if has_gui; then
    osascript - "$1" "${2:-note}" >/dev/null <<'APPLESCRIPT' || true
on run argv
  set iconName to item 2 of argv
  if iconName is "stop" then
    display dialog (item 1 of argv) with title "Token Monitor Agent" buttons {"OK"} default button "OK" with icon stop
  else if iconName is "caution" then
    display dialog (item 1 of argv) with title "Token Monitor Agent" buttons {"OK"} default button "OK" with icon caution
  else
    display dialog (item 1 of argv) with title "Token Monitor Agent" buttons {"OK"} default button "OK" with icon note
  end if
end run
APPLESCRIPT
  else
    echo "$1"
  fi
}

# confirm TEXT -> exit status 0 for yes
confirm() {
  if has_gui; then
    osascript - "$1" >/dev/null 2>&1 <<'APPLESCRIPT'
on run argv
  display dialog (item 1 of argv) with title "Token Monitor Agent" buttons {"Cancel", "Install anyway"} default button "Install anyway" with icon caution
end run
APPLESCRIPT
  else
    return 0
  fi
}

# ask PROMPT DEFAULT [hidden] -> prints the answer; non-zero status on Cancel
ask() {
  if has_gui; then
    osascript - "$1" "$2" "${3:-}" <<'APPLESCRIPT'
on run argv
  if item 3 of argv is "hidden" then
    set r to display dialog (item 1 of argv) default answer (item 2 of argv) with title "Token Monitor Agent" buttons {"Cancel", "Continue"} default button "Continue" with hidden answer
  else
    set r to display dialog (item 1 of argv) default answer (item 2 of argv) with title "Token Monitor Agent" buttons {"Cancel", "Continue"} default button "Continue"
  end if
  return text returned of r
end run
APPLESCRIPT
  elif [ "$QUIET" -eq 0 ] && [ -t 0 ]; then
    local answer
    if [ "${3:-}" = "hidden" ]; then read -r -s -p "$1: " answer; echo >&2; else read -r -p "$1 [$2]: " answer; fi
    printf '%s' "${answer:-$2}"
  else
    printf '%s' "$2"
  fi
}

fail() {
  log "ERROR: $1"
  message "$1

Details: $INSTALL_LOG" stop
  exit 1
}

run() {
  if [ "$DRY_RUN" -eq 1 ]; then echo "[dry-run] $*" >&3; else "$@"; fi
}

json_field() { # json_field FILE KEY  (flat string fields only)
  [ -f "$1" ] || return 0
  sed -n "s/^[[:space:]]*\"$2\":[[:space:]]*\"\(.*\)\",\{0,1\}[[:space:]]*$/\1/p" "$1" | head -n 1
}

xml_escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

# --- checks ------------------------------------------------------------------

[ -d "$PAYLOAD/app" ] || fail "The installer files are incomplete: $PAYLOAD/app is missing. Unpack the whole download and run this file again."
BUILD_TARGET="$(json_field "$PAYLOAD/BUILD.json" target)"
BUILD_VERSION="$(json_field "$PAYLOAD/BUILD.json" version)"
BUILD_REVISION="$(json_field "$PAYLOAD/BUILD.json" revision)"
if [ "$DRY_RUN" -eq 0 ]; then
  [ "$(uname -s)" = "Darwin" ] || fail "This installer is for macOS."
  case "$(uname -m)" in
    arm64) HOST_TARGET="darwin-arm64" ;;
    x86_64) HOST_TARGET="darwin-x64" ;;
    *) HOST_TARGET="unknown" ;;
  esac
  if [ "$BUILD_TARGET" != "$HOST_TARGET" ]; then
    fail "This package is for $BUILD_TARGET but this Mac is $HOST_TARGET. Ask your manager for the $HOST_TARGET package."
  fi
fi
log "Install $BUILD_VERSION ($BUILD_REVISION, $BUILD_TARGET) into $INSTALL_DIR"

# --- answers -----------------------------------------------------------------

PREVIOUS_INFO="$INSTALL_DIR/install.json"
[ -n "$PERSON" ] || PERSON="$(json_field "$PREVIOUS_INFO" personName)"
[ -n "$HUB" ] || HUB="$(json_field "$PREVIOUS_INFO" hubUrl)"
SECRET="${TOKEN_MONITOR_SECRET:-}"
HAD_ENV=0
[ -f "$ENV_FILE" ] && HAD_ENV=1

collect_answers() {
  PERSON="$(ask "Your name (as your manager knows you)" "$PERSON")" || return 1
  HUB="$(ask "Hub address from your manager (for example 192.168.1.10)" "$HUB")" || return 1
  local prompt="Hub secret from your manager"
  [ -f "$ENV_FILE" ] && prompt="Hub secret (leave empty to keep the saved one)"
  SECRET="$(ask "$prompt" "" hidden)" || return 1
}

if [ "$QUIET" -eq 0 ]; then
  message "This Mac will report Claude and Cursor usage numbers (no project names or chat titles) to your office hub. Your manager gives you the hub address and secret." note
  collect_answers || { log "Cancelled before any change."; exit 2; }
else
  [ -n "$PERSON" ] && [ -n "$HUB" ] || fail "Quiet install needs --person and --hub (or an earlier install to reuse)."
  [ -n "$SECRET" ] || [ "$HAD_ENV" -eq 1 ] || fail "Quiet install needs TOKEN_MONITOR_SECRET in the environment."
fi

# --- files -------------------------------------------------------------------

log "Stopping a running agent"
run launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true

log "Copying files"
SAVED_ENV=""
if [ "$HAD_ENV" -eq 1 ]; then SAVED_ENV="$(mktemp)"; cp "$ENV_FILE" "$SAVED_ENV"; fi
rm -rf "$INSTALL_DIR/app" "$INSTALL_DIR/node" "$INSTALL_DIR/launcher.js" "$INSTALL_DIR/uninstall.command" "$INSTALL_DIR/BUILD.json"
mkdir -p "$INSTALL_DIR" "$STATE" "$LAUNCH_AGENTS_DIR"
cp -R "$PAYLOAD/app" "$PAYLOAD/node" "$PAYLOAD/launcher.js" "$PAYLOAD/uninstall.command" "$PAYLOAD/BUILD.json" "$INSTALL_DIR/"
if [ -n "$SAVED_ENV" ]; then mv "$SAVED_ENV" "$ENV_FILE"; chmod 600 "$ENV_FILE"; fi
chmod 755 "$INSTALL_DIR/node/node" "$INSTALL_DIR/uninstall.command"
# Downloaded files carry Gatekeeper's quarantine flag; the agent runs unattended.
run xattr -dr com.apple.quarantine "$INSTALL_DIR" 2>/dev/null || true

NODE="${TM_NODE:-$INSTALL_DIR/node/node}"
DEFAULTS="$APP/src/org/agentDefaults.js"
HOSTNAME_FOR_ID="$(scutil --get LocalHostName 2>/dev/null || hostname -s 2>/dev/null || hostname)"

# --- settings ----------------------------------------------------------------

while true; do
  log "Saving settings"
  if OUTPUT="$(TOKEN_MONITOR_SECRET="$SECRET" "$NODE" "$DEFAULTS" write --person "$PERSON" --hub "$HUB" \
      --hostname "$HOSTNAME_FOR_ID" --out "$ENV_FILE" --shared-dir "$STATE" 2>&1)"; then
    break
  fi
  REASON="$(printf '%s' "$OUTPUT" | sed 's/^Error: //')"
  log "Settings rejected: $REASON"
  [ "$QUIET" -eq 0 ] || fail "Settings rejected: $REASON"
  message "$REASON" caution
  if ! collect_answers; then
    if [ "$HAD_ENV" -eq 0 ]; then
      log "Cancelled on a fresh install; removing files."
      rm -rf "$INSTALL_DIR/app" "$INSTALL_DIR/node"
      exit 2
    fi
    log "Cancelled; keeping the previous settings."
    OUTPUT=""
    break
  fi
done
DEVICE_ID="$(printf '%s' "$OUTPUT" | sed -n 's/^[[:space:]]*"deviceId":[[:space:]]*"\(.*\)",\{0,1\}$/\1/p')"
HUB_URL="$(printf '%s' "$OUTPUT" | sed -n 's/^[[:space:]]*"hubUrl":[[:space:]]*"\(.*\)",\{0,1\}$/\1/p')"
[ -n "$DEVICE_ID" ] || DEVICE_ID="$(json_field "$PREVIOUS_INFO" deviceId)"
[ -n "$HUB_URL" ] || HUB_URL="$HUB"

if [ "$SKIP_CHECK" -eq 0 ]; then
  log "Checking the hub"
  if CHECK="$("$NODE" "$DEFAULTS" check --env "$ENV_FILE" 2>&1)"; then
    log "Hub check: $(printf '%s' "$CHECK" | sed -n 's/.*"message":[[:space:]]*"\(.*\)".*/\1/p')"
  else
    REASON="$(printf '%s' "$CHECK" | sed -n 's/.*"message":[[:space:]]*"\(.*\)".*/\1/p')"
    log "Hub check failed: ${REASON:-$CHECK}"
    if [ "$QUIET" -eq 0 ] && ! confirm "Hub check failed: ${REASON:-$CHECK}

Install anyway? The agent keeps retrying until the hub answers."; then
      fail "Install stopped. Run the installer again with the right hub address and secret."
    fi
  fi
fi

# --- launchd -----------------------------------------------------------------

log "Registering the login agent"
NODE_X="$(xml_escape "$INSTALL_DIR/node/node")"
cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_X</string>
    <string>$(xml_escape "$INSTALL_DIR/launcher.js")</string>
    <string>$(xml_escape "$APP")</string>
    <string>$(xml_escape "$LOGS/agent.log")</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "$APP")</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$LOGS/launchd.log")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$LOGS/launchd.log")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml_escape "$INSTALL_DIR/node:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")</string>
  </dict>
</dict>
</plist>
PLIST_EOF
if command -v plutil >/dev/null 2>&1; then run plutil -lint "$PLIST" >/dev/null || fail "The generated launch agent file is invalid: $PLIST"; fi
if ! run launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>>"$INSTALL_LOG"; then
  run launchctl load -w "$PLIST" 2>>"$INSTALL_LOG" || fail "launchctl could not start the agent; see $INSTALL_LOG"
fi

cat > "$INSTALL_DIR/install.json" <<INFO_EOF
{
  "personName": "$(printf '%s' "$PERSON" | sed 's/["\\]/\\&/g')",
  "hubUrl": "$HUB_URL",
  "deviceId": "$DEVICE_ID",
  "startup": "launchagent",
  "version": "$BUILD_VERSION",
  "revision": "$BUILD_REVISION",
  "installedAt": "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
}
INFO_EOF

log "Installed $BUILD_VERSION ($BUILD_REVISION) as $DEVICE_ID"
message "Installed. This Mac reports to the hub as:

    $DEVICE_ID

It starts automatically when you log in. To remove it, run \"Uninstall Token Monitor Agent.command\"." note
exit 0
