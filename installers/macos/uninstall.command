#!/bin/bash
# Removes the Token Monitor org agent for the current macOS user: stops the
# LaunchAgent, deletes its plist and the install folder (including the
# agent's own state). The tokscale cache in ~/.config/tokscale is left alone,
# since other tools may share it. The hub keeps the device until the manager
# deletes it in the dashboard.
#
#   ./uninstall.command [--quiet] [--dry-run]
# --dry-run skips launchctl; TM_INSTALL_DIR and TM_LAUNCH_AGENTS_DIR redirect
# the folders, as in install.command.

set -euo pipefail
exec 3>&1  # dry-run lines stay visible when a command's output is redirected

LABEL="com.tokenmonitor.org-agent"
INSTALL_DIR="${TM_INSTALL_DIR:-$HOME/Library/Application Support/TokenMonitorAgent}"
LAUNCH_AGENTS_DIR="${TM_LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}"
PLIST="$LAUNCH_AGENTS_DIR/$LABEL.plist"

QUIET=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --quiet) QUIET=1 ;;
    --dry-run) DRY_RUN=1; QUIET=1 ;;
    *) echo "Unknown option: $arg" >&2; exit 64 ;;
  esac
done

run() {
  if [ "$DRY_RUN" -eq 1 ]; then echo "[dry-run] $*" >&3; else "$@"; fi
}

if [ "$QUIET" -eq 0 ] && command -v osascript >/dev/null 2>&1; then
  osascript -e 'display dialog "Remove Token Monitor Agent from this Mac?" with title "Token Monitor Agent" buttons {"Cancel", "Remove"} default button "Remove" with icon caution' >/dev/null 2>&1 || exit 2
fi

run launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || run launchctl unload "$PLIST" 2>/dev/null || true
rm -f "$PLIST"
rm -rf "$INSTALL_DIR"

if [ -e "$PLIST" ] || [ -e "$INSTALL_DIR" ]; then
  echo "Uninstall incomplete: remove $PLIST and $INSTALL_DIR by hand." >&2
  exit 1
fi
echo "Token Monitor Agent removed."
if [ "$QUIET" -eq 0 ] && command -v osascript >/dev/null 2>&1; then
  osascript -e 'display dialog "Token Monitor Agent was removed." with title "Token Monitor Agent" buttons {"OK"} default button "OK"' >/dev/null 2>&1 || true
fi
exit 0
