---
summary: "Manager guide for the Org edition: set up the hub machine (Windows or Docker), install the agent on employee Windows and Mac PCs, update and remove it. Ends with maintainer notes on building the installers."
read_when:
  - Setting up an org hub or installing org agents on employee PCs
  - Changing installers/**, deploy/** or src/org/agentDefaults.js
---

# Org edition — installation guide

Two pieces need installing:

- **The hub**, once, on an office machine that stays on. It collects the numbers and serves the manager dashboard.
- **The agent**, on every employee PC that uses a shared Claude or Cursor account. It runs silently in the background and sends usage numbers to the hub.

The agent sends **numbers only**: tokens used, and the Claude 5-hour and weekly percentages or the Cursor included-usage percentage. It never sends project names, file names, chat titles or prompts. On PCs that use Cursor it also sends the ids (random-looking codes, not titles) of that PC's recent Cursor chats, because Cursor reports the whole shared login's usage on every PC and the hub needs the ids to credit each chat to the right person. On PCs that use the Claude desktop app it sends, for each recent Claude Code session, a scrambled code for the Claude account it ran under, so the hub knows which shared account the PC uses without anyone signing in again.

## 1. Set up the hub

Pick a machine that is always on and that every employee PC can reach on the office network. Choose two secrets before you start:

| Setting | What it is | Who needs it |
|---|---|---|
| `TOKEN_MONITOR_SECRET` | A long random string, the "hub secret". | Typed once into every employee installer. |
| `TOKEN_MONITOR_ADMIN_PASSWORD` | The password for the dashboard. | Managers only. Never give it to employees. |

A quick way to make a random secret: `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`.

### Option A: a Windows PC

1. Install [Node.js 22 LTS](https://nodejs.org/) and [Git](https://git-scm.com/).
2. In PowerShell:

   ```powershell
   git clone https://github.com/mohd-arz/token-monitor.git C:\TokenMonitor
   cd C:\TokenMonitor
   npm ci --omit=dev
   copy deploy\windows\hub.env.example .env
   notepad .env
   ```

   Fill in `TOKEN_MONITOR_SECRET` and `TOKEN_MONITOR_ADMIN_PASSWORD`, then save.
3. Open PowerShell **as administrator** (right-click → Run as administrator) and run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\TokenMonitor\deploy\windows\install-hub.ps1
   ```

   This creates a "Token Monitor Org Hub" task that starts the hub when the PC boots, even before anyone signs in. It also opens the hub port (17321) in Windows Firewall for office (Domain and Private) networks. At the end it prints the dashboard address and the **hub address** to give employees.

To see what it would change without changing anything, add `-WhatIf`. To use an env file somewhere else, add `-EnvFile D:\path\hub.env`. The hub writes its data to `C:\TokenMonitor\data\` and its log to `C:\TokenMonitor\data\logs\org-hub.log`.

To remove it, run `deploy\windows\uninstall-hub.ps1` as administrator. That removes the task and the firewall rule and keeps the data.

### Option B: Docker

On any machine with Docker:

```bash
git clone https://github.com/mohd-arz/token-monitor.git
cd token-monitor
cp deploy/docker/.env.example deploy/docker/.env    # fill in the two secrets
docker compose -f deploy/docker/compose.yaml up -d --build
```

All hub data is kept in the `org-hub-data` Docker volume, so it survives rebuilds and restarts. To publish the hub on a different host port, change `HUB_PORT` in `deploy/docker/.env`. Make sure the host firewall allows that port from the office network.

### Check the hub

Open `http://<hub-address>:17321/admin` in a browser and log in with the admin password. With no agents installed yet the dashboard is empty.

## 2. Install the agent on employee PCs

You need two things for each PC: the **hub address** (for example `192.168.1.10`) and the **hub secret**. Each installer asks for the employee's name once. The PC then shows up in the dashboard as `<name>@<computer-name>`, for example `arun-k@ARUN-PC`. Use the same spelling of a person's name on all of their PCs; the dashboard matches people by name.

No administrator rights, Node.js, Git or npm are needed on employee PCs. Install the agent **while signed in as the employee**, because it reads that user's Claude Code and Cursor logins.

### Windows

1. Copy `TokenMonitorAgent-Setup-<version>-win-x64.exe` to the PC, for example from a shared folder.
2. Double-click it. If Windows shows "Windows protected your PC", click **More info → Run anyway**. The installer is not code-signed.
3. Enter the employee's name, the hub address and the hub secret, then click **Install**. The installer checks the hub and warns you if the address or secret is wrong.
4. The final message shows the name this PC reports as.

The agent starts at every sign-in and restarts itself if it stops. It is installed in `%LOCALAPPDATA%\Programs\TokenMonitorAgent`; logs are in its `logs` folder.

**Unattended install** (for IT tools or many PCs): unpack `TokenMonitorAgent-<version>-win-x64.zip` and run, as the employee:

```powershell
install.cmd -PersonName "Arun K" -HubUrl 192.168.1.10 -Secret <hub-secret> -Quiet
```

### macOS

1. Copy the package that matches the Mac to it. Apple-silicon Macs (M1 and later) use `TokenMonitorAgent-<version>-mac-arm64.tar.gz`; Intel Macs use `…-mac-x64.tar.gz`. To check which kind a Mac is, open the Apple menu → About This Mac.
2. Double-click the file to unpack it, then open the `TokenMonitorAgent` folder.
3. **Right-click** `Install Token Monitor Agent.command` → **Open** → **Open**. The right-click is needed the first time because the script is not signed by an Apple developer ID.
4. Answer the three questions (name, hub address, hub secret).

The agent starts at every login and restarts if it stops. It is installed in `~/Library/Application Support/TokenMonitorAgent`. If macOS asks whether `node` may use your keychain (to read the Claude Code login), choose **Always Allow**.

**Unattended install** (MDM or Terminal), as the employee:

```bash
TOKEN_MONITOR_SECRET=<hub-secret> "./Install Token Monitor Agent.command" --person "Arun K" --hub 192.168.1.10 --quiet
```

### Check that a PC reports

Within a few minutes of installing, the PC appears in the dashboard under **People & devices**. If the person isn't listed yet, it shows under "unregistered people"; create them in one click. A Claude account appears once that PC uses Claude Code, either through the Claude desktop app or a Claude Code sign-in. A Cursor account appears once Cursor is signed in.

The Claude limits (5-hour and weekly %) need one reading per account, not per PC. PCs that use Claude only through the desktop app cannot read them, so if nobody on an account is signed in to Claude Code, its card shows "no reading yet". Either sign in to Claude Code once on one PC that uses that account (`claude auth login`, choosing the subscription account), or add a **Central limit source** on the account's page in the dashboard.

## 3. Change, update or remove the agent

- **Wrong name or new hub address:** run the installer again. It remembers the previous answers. Leave the secret empty to keep the saved one.
- **New version:** run the new installer over the old one. Settings are kept.
- **Remove on Windows:** Settings → Apps → "Token Monitor Agent" → Uninstall. For IT: `%LOCALAPPDATA%\Programs\TokenMonitorAgent\uninstall.ps1 -Quiet`.
- **Remove on Mac:** double-click `Uninstall Token Monitor Agent.command` from the unpacked folder (or run `~/Library/Application Support/TokenMonitorAgent/uninstall.command`).

Removing the agent stops it and deletes its files. It does not remove the PC from the dashboard. Delete the device there if it should disappear. The tokscale cache (`%APPDATA%\tokscale` or `~/.config/tokscale`) is left in place because other tools may share it.

## Troubleshooting

| Symptom | What to check |
|---|---|
| Installer says it cannot reach the hub | The hub PC is on and the hub is running (`http://<hub>:17321/api/health` answers in a browser). Both machines are on the office network. The hub firewall allows port 17321. |
| Installer says the hub rejected the secret | The secret must match `TOKEN_MONITOR_SECRET` on the hub exactly. |
| The PC never appears in the dashboard | Read the last lines of `logs\agent.log` (Windows) or `logs/agent.log` (Mac) in the install folder. |
| Two PCs replace each other | They were installed with the same name on computers with the same name. Reinstall one with a distinct name. |
| A person's usage shows under the wrong name | Fix the device's owner in the dashboard; the manager's choice overrides the installer name. |

## Maintainers: building and how it works

Build the installers from a repository checkout after `npm ci`:

```bash
npm run org:build-installer:win   # on Windows: dist/org/TokenMonitorAgent-Setup-<v>-win-x64.exe and -win-x64.zip
npm run org:build-installer:mac   # any OS: dist/org/TokenMonitorAgent-<v>-mac-arm64.tar.gz and -mac-x64.tar.gz
```

Both builds bundle the official Node runtime pinned in `installers/node-runtime.json` and the tokscale build pinned in `scripts/vendor/tokscale.json`, and verify every download against the hash recorded in the repository. They also install the production `node_modules` for the target platform with `npm ci --omit=dev --ignore-scripts --os=<os> --cpu=<cpu>`. The Windows build also runs the staged agent once in dry-run mode against a sample profile (skip with `-- --no-smoke`). Downloads are cached in `dist/org/cache/`.

Choices worth knowing before changing them:

- **Windows packaging is IExpress plus PowerShell, not NSIS.** `iexpress.exe`, `tar.exe` and Windows PowerShell 5.1 ship with Windows 10 and 11, so the build adds no tooling. electron-builder's NSIS expects an Electron app and would need a custom NSIS script with custom pages for the three questions. The IExpress stub runs `asInvoker`, which keeps the install per-user without a UAC prompt. The `.exe` cannot take arguments, so unattended installs use the `.zip` with `install.cmd`.
- **macOS packaging is a `.command` script in a `.tar.gz`, not a `.pkg`.** `pkgbuild` exists only on macOS and a `.pkg` installs system-wide as root, while the agent must run as the logged-in user. Shell scripts cannot carry an Apple signature, so the first run needs right-click → Open. A signed and notarized `.pkg` needs an Apple Developer ID. `installers/lib/tar.js` writes the archive itself so execute bits survive a build on Windows.
- **The person name is turned into the device id by `src/org/agentDefaults.js`.** Both installers run it with the bundled Node, so the `<person-slug>@<hostname>` rule stays in one place (it uses `slugifyPerson` from `src/org/store.js`). Names with no Latin letters or digits are rejected, because the slug would be empty. macOS uses `scutil --get LocalHostName`, which does not change with the network the way `hostname` can.
- **Claude desktop-app sessions are credited per account (D20).** `launcher.js` also runs `src/org/claudeDesktopLocal.js`, which sends the hub which account each recent Claude Code session in the desktop app ran under, as hashed account keys and session ids. Problems reaching the hub are logged once in `agent.log` as `[claude-desktop] …`.
- **Cursor chats are credited per PC (D19).** `launcher.js` also runs `src/org/cursorLocal.js`, which sends the hub this PC's Cursor conversation ids from Cursor's local `state.vscdb`. A PC installed before this shows its Cursor usage as "Not matched to a PC" and its account carries a "needs the current agent" badge until it is reinstalled with a current installer. Problems reaching the hub are logged once in `agent.log` as `[cursor-local] …`.
- **The agent env holds only existing agent keys.** The fixed keys are `TOKEN_MONITOR_CLIENTS=claude,cursor`, `TOKEN_MONITOR_LIMITS_ENABLED=1`, `TOKEN_MONITOR_PROJECTS_ENABLED=0` and `TOKEN_MONITOR_SYNC_SESSION_TITLES=0` (D3, D5). Two more are set. `TOKEN_MONITOR_LIMIT_PROVIDERS=claude,cursor` keeps the agent from probing other providers' limits. `TOKEN_MONITOR_SHARED_DIR=<install>/state` keeps the agent's state inside the install folder, so uninstall removes it and it never mixes with a Token Monitor widget's data on the same PC. A test checks that every key is documented and read by the agent.
- **Keeping the agent alive.** Windows: a per-user logon scheduled task (no time limit, restart on failure) runs `run-agent.ps1` hidden, and that script restarts node whenever it exits. If a locked-down PC refuses the task, the installer falls back to a Startup-folder shortcut. macOS: a LaunchAgent with `KeepAlive`. On both, `launcher.js` runs the agent and caps `agent.log` at 5 MB (one `.1` backup), because the agent logs a line per upload.
- **One collector per user.** The agent and the regular Token Monitor widget (v0.110 or later) cannot run at the same time for one user account; whichever starts second refuses. A widget that is already running makes the agent retry, with `Token Monitor Widget is already collecting` in `agent.log`; a running agent makes the widget show an error and quit. Older widgets do not take part in this check. Uninstall the widget on PCs that report to the org hub.
- **Hub check during install.** `agentDefaults.js check` calls `/api/health` (reachability, and `deployment: "org"`) and `/api/devices` with the secret. A failed check warns but does not block, because a PC may be set up while the hub is down.
- **Docker** copies only `src/hub`, `src/shared` and `src/org` (see `deploy/docker/Dockerfile.dockerignore`) and runs `node src/org/server.js` directly, rather than through npm, so SIGTERM reaches the hub and it saves before stopping.
