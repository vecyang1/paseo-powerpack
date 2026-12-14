#!/usr/bin/env bash
set -euo pipefail

# Cross-device installer & background auto-updater for Paseo plugins
# Supports macOS (launchd) and Linux (systemd user timer or cron).
#
# Quick start on any machine running a Paseo daemon:
#   curl -fsSL https://raw.githubusercontent.com/vecyang1/paseo-powerpack/main/scripts/setup-autoupdate.sh | bash

DEFAULT_PLUGIN_SOURCE="git:vecyang1/paseo-powerpack"
DEFAULT_INTERVAL_SECONDS=7200
LABEL="com.vecyang.paseo-plugin-autoupdate"
SERVICE_NAME="paseo-plugin-autoupdate"

BIN_DIR="${HOME}/.local/bin"
UPDATER_PATH="${BIN_DIR}/paseo-plugin-autoupdate.sh"
CONFIG_DIR="${HOME}/.config/paseo"
ENV_FILE="${CONFIG_DIR}/auto-update.env"
MANIFEST_FILE="${CONFIG_DIR}/auto-plugins.txt"

INTERVAL_SECONDS="${PASEO_PLUGIN_UPDATE_INTERVAL:-$DEFAULT_INTERVAL_SECONDS}"
MANIFEST_URL="${PASEO_PLUGIN_MANIFEST_URL:-}"
MANIFEST_URL_SET=0
[ -n "${PASEO_PLUGIN_MANIFEST_URL+x}" ] && MANIFEST_URL_SET=1
INSTALL_DEFAULT=1
ENABLE_PLUGINS=0
RUN_ONCE=0
DO_UNINSTALL=0
DO_STATUS=0
EXPLICIT_PLUGINS=()

usage() {
  cat <<'EOF'
Usage: setup-autoupdate.sh [options]

Install Paseo Powerpack (and optional additional plugins) from Git and configure
periodic background auto-updates (`paseo plugin update --all --yes`) on this host.

Options:
  --plugin <source>      Plugin source to ensure installed (repeatable; default: git:vecyang1/paseo-powerpack)
  --no-install           Skip initial plugin install; only manage the auto-updater
  --manifest-url <url>   Optional remote URL of a newline-delimited plugin source list
  --interval <seconds>   Update check interval in seconds (default: 7200 = 2h, min: 300)
  --enable-plugins       Set pluginsEnabled=true in local daemon config.json and reload if disabled
  --once                 Run a single sync/update check immediately without registering a scheduler
  --status               Show scheduler status, installed plugins, and recent log lines
  --uninstall            Remove the scheduled auto-updater and installed helper script
  -h, --help             Show this help message

Environment variables:
  PASEO_PLUGIN_UPDATE_INTERVAL   Same as --interval
  PASEO_PLUGIN_MANIFEST_URL      Same as --manifest-url
  PASEO_BIN                      Explicit path to the paseo CLI binary
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --plugin)
      [ "$#" -ge 2 ] || { echo "Error: --plugin requires a value" >&2; exit 1; }
      EXPLICIT_PLUGINS+=("$2")
      INSTALL_DEFAULT=0
      shift 2
      ;;
    --no-install)
      INSTALL_DEFAULT=0
      shift
      ;;
    --manifest-url)
      [ "$#" -ge 2 ] || { echo "Error: --manifest-url requires a value" >&2; exit 1; }
      MANIFEST_URL="$2"
      MANIFEST_URL_SET=1
      shift 2
      ;;
    --interval)
      [ "$#" -ge 2 ] || { echo "Error: --interval requires a value" >&2; exit 1; }
      INTERVAL_SECONDS="$2"
      shift 2
      ;;
    --enable-plugins)
      ENABLE_PLUGINS=1
      shift
      ;;
    --once)
      RUN_ONCE=1
      shift
      ;;
    --status)
      DO_STATUS=1
      shift
      ;;
    --uninstall)
      DO_UNINSTALL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

case "$INTERVAL_SECONDS" in
  ''|*[!0-9]*)
    echo "Error: --interval must be an integer number of seconds" >&2
    exit 1
    ;;
esac
if [ "$INTERVAL_SECONDS" -lt 300 ]; then
  echo "Error: --interval must be at least 300 seconds" >&2
  exit 1
fi

OS_NAME="$(uname -s)"
if [ "$OS_NAME" = "Darwin" ]; then
  LOG_FILE="${HOME}/Library/Logs/paseo-plugin-autoupdate.log"
else
  LOG_FILE="${XDG_STATE_HOME:-$HOME/.local/state}/paseo/plugin-autoupdate.log"
fi

build_extended_path() {
  local extra=""
  local cand
  for cand in \
    "${HOME}/.local/bin" \
    "/opt/homebrew/opt/node/bin" \
    "/opt/homebrew/bin" \
    "/opt/homebrew/sbin" \
    "/usr/local/bin" \
    "/Applications/Paseo.app/Contents/Resources/bin" \
    "${HOME}/.volta/bin" \
    "${HOME}/.local/share/fnm/aliases/default/bin" \
    "${HOME}/.local/share/mise/shims" \
    "${HOME}/.asdf/shims" \
    "${HOME}/.bun/bin" \
    "${HOME}/.npm-global/bin"
  do
    if [ -d "$cand" ]; then
      extra="${extra:+${extra}:}${cand}"
    fi
  done
  if [ -d "${HOME}/.nvm/versions/node" ]; then
    local latest_nvm
    latest_nvm="$(ls -1d "${HOME}/.nvm/versions/node/"*/bin 2>/dev/null | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1 || true)"
    if [ -n "$latest_nvm" ] && [ -d "$latest_nvm" ]; then
      extra="${extra:+${extra}:}${latest_nvm}"
    fi
  fi
  if [ -n "$extra" ]; then
    printf '%s:%s' "$extra" "${PATH:-/usr/bin:/bin}"
  else
    printf '%s' "${PATH:-/usr/bin:/bin}"
  fi
}

export PATH="$(build_extended_path)"

find_paseo_bin() {
  if [ -n "${PASEO_BIN:-}" ] && [ -x "${PASEO_BIN}" ]; then
    printf '%s' "${PASEO_BIN}"
    return 0
  fi
  if command -v paseo >/dev/null 2>&1; then
    command -v paseo
    return 0
  fi
  local cand
  for cand in \
    "${HOME}/.local/bin/paseo" \
    "/opt/homebrew/bin/paseo" \
    "/usr/local/bin/paseo" \
    "/Applications/Paseo.app/Contents/Resources/bin/paseo"
  do
    if [ -x "$cand" ]; then
      printf '%s' "$cand"
      return 0
    fi
  done
  return 1
}

write_updater_script() {
  mkdir -p "$BIN_DIR"
  cat >"$UPDATER_PATH" <<'UPDATER_EOF'
#!/usr/bin/env bash
set -euo pipefail

# Managed by vecyang1/paseo-powerpack scripts/setup-autoupdate.sh
# Keeps Paseo plugins synchronized and up to date on this daemon host.

OS_NAME="$(uname -s)"
CONFIG_DIR="${HOME}/.config/paseo"
ENV_FILE="${CONFIG_DIR}/auto-update.env"
MANIFEST_FILE="${CONFIG_DIR}/auto-plugins.txt"

if [ -f "$ENV_FILE" ]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
fi

if [ "$OS_NAME" = "Darwin" ]; then
  LOG_FILE="${PASEO_PLUGIN_LOG_FILE:-$HOME/Library/Logs/paseo-plugin-autoupdate.log}"
else
  LOG_FILE="${PASEO_PLUGIN_LOG_FILE:-${XDG_STATE_HOME:-$HOME/.local/state}/paseo/plugin-autoupdate.log}"
fi

mkdir -p "$(dirname "$LOG_FILE")"
if [ -f "$LOG_FILE" ]; then
  LOG_SIZE="$(wc -c <"$LOG_FILE" 2>/dev/null | tr -d ' ' || echo 0)"
  if [ "${LOG_SIZE:-0}" -gt 1048576 ]; then
    mv -f "$LOG_FILE" "${LOG_FILE}.1"
  fi
fi

log() {
  local line
  line="[$(date '+%Y-%m-%d %H:%M:%S')] $*"
  printf '%s\n' "$line" >>"$LOG_FILE"
  if [ "${PASEO_AUTOUPDATE_VERBOSE:-0}" = "1" ]; then
    printf '%s\n' "$line"
  fi
}

build_extended_path() {
  local extra=""
  local cand
  for cand in \
    "${HOME}/.local/bin" \
    "/opt/homebrew/opt/node/bin" \
    "/opt/homebrew/bin" \
    "/opt/homebrew/sbin" \
    "/usr/local/bin" \
    "/Applications/Paseo.app/Contents/Resources/bin" \
    "${HOME}/.volta/bin" \
    "${HOME}/.local/share/fnm/aliases/default/bin" \
    "${HOME}/.local/share/mise/shims" \
    "${HOME}/.asdf/shims" \
    "${HOME}/.bun/bin" \
    "${HOME}/.npm-global/bin"
  do
    if [ -d "$cand" ]; then
      extra="${extra:+${extra}:}${cand}"
    fi
  done
  if [ -d "${HOME}/.nvm/versions/node" ]; then
    local latest_nvm
    latest_nvm="$(ls -1d "${HOME}/.nvm/versions/node/"*/bin 2>/dev/null | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1 || true)"
    if [ -n "$latest_nvm" ] && [ -d "$latest_nvm" ]; then
      extra="${extra:+${extra}:}${latest_nvm}"
    fi
  fi
  if [ -n "$extra" ]; then
    printf '%s:%s' "$extra" "${PATH:-/usr/bin:/bin}"
  else
    printf '%s' "${PATH:-/usr/bin:/bin}"
  fi
}

export PATH="$(build_extended_path)"

LOCK_DIR="${TMPDIR:-/tmp}/paseo-plugin-autoupdate-$(id -u).lock"
acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" >"${LOCK_DIR}/pid"
    return 0
  fi
  if [ -f "${LOCK_DIR}/pid" ]; then
    local old_pid
    old_pid="$(cat "${LOCK_DIR}/pid" 2>/dev/null || true)"
    if [ -n "$old_pid" ] && ! kill -0 "$old_pid" 2>/dev/null; then
      rm -rf "$LOCK_DIR"
      if mkdir "$LOCK_DIR" 2>/dev/null; then
        printf '%s\n' "$$" >"${LOCK_DIR}/pid"
        return 0
      fi
    fi
  fi
  return 1
}

if ! acquire_lock; then
  log "skip: another plugin auto-update instance is already running"
  exit 0
fi
trap 'rm -rf "$LOCK_DIR"' EXIT

PASEO_CMD="${PASEO_BIN:-}"
if [ -z "$PASEO_CMD" ] || [ ! -x "$PASEO_CMD" ]; then
  PASEO_CMD="$(command -v paseo || true)"
fi
if [ -z "$PASEO_CMD" ] && [ -x "/Applications/Paseo.app/Contents/Resources/bin/paseo" ]; then
  PASEO_CMD="/Applications/Paseo.app/Contents/Resources/bin/paseo"
fi
if [ -z "$PASEO_CMD" ]; then
  log "skip: paseo CLI not found on PATH"
  exit 0
fi

# Check whether the local daemon is reachable; never start or restart the daemon.
STATUS_JSON="$("$PASEO_CMD" daemon status --json 2>/dev/null || true)"
if [ -z "$STATUS_JSON" ]; then
  log "skip: paseo daemon status returned empty output"
  exit 0
fi

parse_daemon_status() {
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("fs");
      const path = require("path");
      try {
        const s = JSON.parse(fs.readFileSync(0, "utf8"));
        const reachable = s.connectedDaemon === "reachable" || s.localDaemon === "running";
        const home = s.home || "";
        let enabled = false;
        if (home) {
          try {
            const cfg = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
            enabled = cfg.pluginsEnabled === true;
          } catch {}
        }
        console.log(`${reachable ? "1" : "0"}\t${enabled ? "1" : "0"}\t${home}`);
      } catch {
        console.log("0\t0\t");
      }
    '
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, os, sys
try:
    s = json.load(sys.stdin)
    reachable = s.get("connectedDaemon") == "reachable" or s.get("localDaemon") == "running"
    home = s.get("home") or ""
    enabled = False
    if home:
        try:
            with open(os.path.join(home, "config.json"), "r", encoding="utf-8") as f:
                enabled = json.load(f).get("pluginsEnabled") is True
        except Exception:
            pass
    print(f"{1 if reachable else 0}\t{1 if enabled else 0}\t{home}")
except Exception:
    print("0\t0\t")
'
  else
    printf '1\t1\t%s\n' "${HOME}/.paseo"
  fi
}

IFS=$'\t' read -r DAEMON_REACHABLE PLUGINS_ENABLED DAEMON_HOME <<<"$(printf '%s' "$STATUS_JSON" | parse_daemon_status)"
if [ "${DAEMON_REACHABLE:-0}" != "1" ]; then
  log "skip: Paseo daemon is not running or unreachable"
  exit 0
fi
if [ "${PLUGINS_ENABLED:-0}" != "1" ]; then
  log "skip: pluginsEnabled is not true in ${DAEMON_HOME:-~/.paseo}/config.json"
  exit 0
fi

# Collect optional declarative plugin sources (local manifest + optional remote manifest URL)
DESIRED_SOURCES=()
append_manifest_lines() {
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    line="$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    [ -n "$line" ] || continue
    DESIRED_SOURCES+=("$line")
  done
}

if [ -f "$MANIFEST_FILE" ]; then
  append_manifest_lines <"$MANIFEST_FILE"
fi
if [ -n "${PASEO_PLUGIN_MANIFEST_URL:-}" ] && command -v curl >/dev/null 2>&1; then
  REMOTE_LIST="$(curl -fsSL --max-time 15 "${PASEO_PLUGIN_MANIFEST_URL}" 2>/dev/null || true)"
  if [ -n "$REMOTE_LIST" ]; then
    append_manifest_lines <<<"$REMOTE_LIST"
  else
    log "warn: failed to fetch remote manifest ${PASEO_PLUGIN_MANIFEST_URL}; continuing with installed plugins"
  fi
fi

# Ensure any declared plugins that are missing get installed once
if [ "${#DESIRED_SOURCES[@]}" -gt 0 ]; then
  INSTALLED_JSON="$("$PASEO_CMD" plugin ls --json 2>/dev/null || echo '[]')"
  filter_missing_sources() {
    if command -v node >/dev/null 2>&1; then
      node -e '
        const fs = require("fs");
        const installed = JSON.parse(fs.readFileSync(0, "utf8"));
        const desired = process.argv.slice(1);
        const normGit = (s) => {
          let v = String(s || "").trim();
          v = v.replace(/^git:/i, "").replace(/^github:/i, "");
          v = v.replace(/^https?:\/\/github\.com\//i, "");
          v = v.replace(/^git@github\.com:/i, "");
          v = v.replace(/\.git$/i, "").replace(/\/+$/, "");
          return v.toLowerCase();
        };
        const installedKeys = new Set();
        for (const p of Array.isArray(installed) ? installed : []) {
          if (p.id) installedKeys.add(`id:${String(p.id).toLowerCase()}`);
          const idt = p.installation && p.installation.identity ? p.installation.identity : {};
          const remote = idt.remote || p.remote || "";
          const sub = idt.pluginPath && idt.pluginPath !== "." ? `:${idt.pluginPath}` : "";
          if (remote) {
            installedKeys.add(`git:${normGit(remote)}${sub.toLowerCase()}`);
          }
          if (idt.packageName) installedKeys.add(`npm:${String(idt.packageName).toLowerCase()}`);
          if (idt.registry && idt.registry.id) {
            const regId = String(idt.registry.id).toLowerCase();
            installedKeys.add(`reg:${regId}`);
            if (idt.registry.url) {
              const host = String(idt.registry.url).replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
              if (host) installedKeys.add(`reg:${host}/${regId}`);
            }
          }
          if (idt.owner && idt.slug) installedKeys.add(`reg:${String(idt.owner).toLowerCase()}/${String(idt.slug).toLowerCase()}`);
          if (p.path) installedKeys.add(`path:${String(p.path)}`);
        }
        const seen = new Set();
        for (const src of desired) {
          if (seen.has(src)) continue;
          seen.add(src);
          let key = "";
          if (/^(git:|github:|https?:\/\/|git@)/i.test(src)) {
            const withoutScheme = src.replace(/^git:/i, "").replace(/^github:/i, "");
            const m = withoutScheme.match(/^([^:]+):(.+)$/);
            if (m && !/^https?$/i.test(m[1]) && !/^git@/i.test(m[1])) {
              key = `git:${normGit(m[1])}:${m[2].toLowerCase()}`;
            } else {
              key = `git:${normGit(src)}`;
            }
          } else if (/^npm:/i.test(src)) {
            const pkg = src.replace(/^npm:/i, "").replace(/(?!^)@[^/]+$/, "");
            key = `npm:${pkg.toLowerCase()}`;
          } else if (/^\//.test(src)) {
            key = `path:${src}`;
          } else {
            key = `reg:${src.replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase()}`;
          }
          if (!installedKeys.has(key)) {
            console.log(src);
          }
        }
      ' "$@"
    elif command -v python3 >/dev/null 2>&1; then
      python3 - "$@" <<'PY'
import json, re, sys
installed = json.load(sys.stdin)
desired = sys.argv[1:]
def norm_git(s):
    v = (s or "").strip()
    v = re.sub(r"^(git:|github:)", "", v, flags=re.I)
    v = re.sub(r"^https?://github\.com/", "", v, flags=re.I)
    v = re.sub(r"^git@github\.com:", "", v, flags=re.I)
    v = re.sub(r"\.git$", "", v, flags=re.I).rstrip("/")
    return v.lower()
keys = set()
for p in installed if isinstance(installed, list) else []:
    idt = (p.get("installation") or {}).get("identity") or {}
    remote = idt.get("remote") or p.get("remote") or ""
    sub = idt.get("pluginPath") or "."
    sub_s = f":{sub.lower()}" if sub and sub != "." else ""
    if remote:
        keys.add(f"git:{norm_git(remote)}{sub_s}")
    if idt.get("packageName"):
        keys.add(f"npm:{idt['packageName'].lower()}")
    reg = idt.get("registry") or {}
    if reg.get("id"):
        reg_id = str(reg["id"]).lower()
        keys.add(f"reg:{reg_id}")
        if reg.get("url"):
            host = re.sub(r"^https?://", "", str(reg["url"]), flags=re.I).rstrip("/").lower()
            if host:
                keys.add(f"reg:{host}/{reg_id}")
    if idt.get("owner") and idt.get("slug"):
        keys.add(f"reg:{idt['owner'].lower()}/{idt['slug'].lower()}")
    if p.get("path"):
        keys.add(f"path:{p['path']}")
seen = set()
for src in desired:
    if src in seen:
        continue
    seen.add(src)
    if re.match(r"^(git:|github:|https?://|git@)", src, flags=re.I):
        ws = re.sub(r"^(git:|github:)", "", src, flags=re.I)
        m = re.match(r"^([^:]+):(.+)$", ws)
        if m and not re.match(r"^(https?|git@)", m.group(1), flags=re.I):
            key = f"git:{norm_git(m.group(1))}:{m.group(2).lower()}"
        else:
            key = f"git:{norm_git(src)}"
    elif src.lower().startswith("npm:"):
        pkg = re.sub(r"(?<!^)@[^/]+$", "", src[4:])
        key = f"npm:{pkg.lower()}"
    elif src.startswith("/"):
        key = f"path:{src}"
    else:
        key = f"reg:{re.sub(r'^https?://', '', src, flags=re.I).rstrip('/').lower()}"
    if key not in keys:
        print(src)
PY
    fi
  }

  while IFS= read -r missing_src; do
    [ -n "$missing_src" ] || continue
    log "install: ensuring declared plugin ${missing_src}"
    if install_out="$("$PASEO_CMD" plugin install "$missing_src" 2>&1)"; then
      log "install ok: ${missing_src}"
    else
      log "install failed: ${missing_src}: $(printf '%s' "$install_out" | tr '\n' ' ' | cut -c1-400)"
    fi
  done < <(printf '%s' "$INSTALLED_JSON" | filter_missing_sources "${DESIRED_SOURCES[@]}")
fi

# Update all configured managed plugins (Git default HEAD / npm latest / registry)
UPDATE_OUT=""
if UPDATE_OUT="$("$PASEO_CMD" plugin update --all --yes 2>&1)"; then
  SUMMARY="$(printf '%s' "$UPDATE_OUT" | tr -s '[:space:]' ' ' | sed -e 's/^ //' -e 's/ $//' | cut -c1-500)"
  log "update ok: ${SUMMARY:-no output}"
else
  SUMMARY="$(printf '%s' "$UPDATE_OUT" | tr -s '[:space:]' ' ' | sed -e 's/^ //' -e 's/ $//' | cut -c1-500)"
  log "update error: ${SUMMARY:-unknown error}"
  exit 1
fi
UPDATER_EOF
  chmod 0755 "$UPDATER_PATH"
}

write_manifest_and_env() {
  mkdir -p "$CONFIG_DIR"
  if [ "${#EXPLICIT_PLUGINS[@]}" -gt 0 ] || [ "$INSTALL_DEFAULT" -eq 1 ]; then
    local to_add=()
    if [ "${#EXPLICIT_PLUGINS[@]}" -gt 0 ]; then
      to_add=("${EXPLICIT_PLUGINS[@]}")
    elif [ "$INSTALL_DEFAULT" -eq 1 ]; then
      to_add=("$DEFAULT_PLUGIN_SOURCE")
    fi
    touch "$MANIFEST_FILE"
    local src
    for src in "${to_add[@]}"; do
      if ! grep -Fxq "$src" "$MANIFEST_FILE" 2>/dev/null; then
        printf '%s\n' "$src" >>"$MANIFEST_FILE"
      fi
    done
  fi

  if [ "$MANIFEST_URL_SET" -eq 0 ] && [ -f "$ENV_FILE" ]; then
    local existing_url=""
    existing_url="$(bash -c 'source "$1" >/dev/null 2>&1 || true; printf "%s" "${PASEO_PLUGIN_MANIFEST_URL:-}"' _ "$ENV_FILE" 2>/dev/null || true)"
    MANIFEST_URL="$existing_url"
  fi

  {
    printf '# Managed by setup-autoupdate.sh\n'
    if [ -n "$MANIFEST_URL" ]; then
      printf 'PASEO_PLUGIN_MANIFEST_URL=%q\n' "$MANIFEST_URL"
    fi
  } >"$ENV_FILE"
}

install_macos_launchagent() {
  local plist_dir="${HOME}/Library/LaunchAgents"
  local plist_path="${plist_dir}/${LABEL}.plist"
  local uid
  uid="$(id -u)"
  mkdir -p "$plist_dir" "$(dirname "$LOG_FILE")"

  cat >"$plist_path" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>${UPDATER_PATH}</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>StartInterval</key>
    <integer>${INTERVAL_SECONDS}</integer>
    <key>ThrottleInterval</key>
    <integer>60</integer>
    <key>ProcessType</key>
    <string>Background</string>
    <key>StandardOutPath</key>
    <string>${LOG_FILE}</string>
    <key>StandardErrorPath</key>
    <string>${LOG_FILE}</string>
</dict>
</plist>
PLIST_EOF

  launchctl bootout "gui/${uid}/${LABEL}" >/dev/null 2>&1 || launchctl unload "$plist_path" >/dev/null 2>&1 || true
  if ! launchctl bootstrap "gui/${uid}" "$plist_path" >/dev/null 2>&1; then
    launchctl load -w "$plist_path"
  fi
  echo "Installed macOS LaunchAgent: ${plist_path} (every ${INTERVAL_SECONDS}s + at login)"
}

install_linux_scheduler() {
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    local unit_dir="${HOME}/.config/systemd/user"
    mkdir -p "$unit_dir"
    cat >"${unit_dir}/${SERVICE_NAME}.service" <<SERVICE_EOF
[Unit]
Description=Paseo Plugin Auto-Updater

[Service]
Type=oneshot
ExecStart=/usr/bin/env bash ${UPDATER_PATH}
SERVICE_EOF

    cat >"${unit_dir}/${SERVICE_NAME}.timer" <<TIMER_EOF
[Unit]
Description=Periodically update Paseo plugins

[Timer]
OnBootSec=2min
OnUnitActiveSec=${INTERVAL_SECONDS}s
Persistent=true

[Install]
WantedBy=timers.target
TIMER_EOF

    systemctl --user daemon-reload
    systemctl --user enable --now "${SERVICE_NAME}.timer"
    echo "Installed systemd user timer: ${SERVICE_NAME}.timer (every ${INTERVAL_SECONDS}s)"
  elif command -v crontab >/dev/null 2>&1; then
    local minutes=$(( (INTERVAL_SECONDS + 59) / 60 ))
    local schedule
    if [ "$minutes" -ge 1440 ]; then
      schedule="15 4 * * *"
    elif [ "$minutes" -ge 60 ]; then
      local hours=$(( (minutes + 59) / 60 ))
      [ "$hours" -gt 23 ] && hours=23
      schedule="7 */${hours} * * *"
    else
      [ "$minutes" -lt 5 ] && minutes=5
      schedule="*/${minutes} * * * *"
    fi
    local existing
    existing="$(crontab -l 2>/dev/null | grep -v "# ${SERVICE_NAME}" || true)"
    {
      [ -n "$existing" ] && printf '%s\n' "$existing"
      printf '@reboot sleep 60 && /usr/bin/env bash %q # %s\n' "$UPDATER_PATH" "$SERVICE_NAME"
      printf '%s /usr/bin/env bash %q # %s\n' "$schedule" "$UPDATER_PATH" "$SERVICE_NAME"
    } | crontab -
    echo "Installed cron schedule (${schedule} + @reboot) for ${UPDATER_PATH}"
  else
    echo "Warning: Neither systemd --user nor crontab is available; run ${UPDATER_PATH} manually or from your own scheduler." >&2
  fi
}

do_uninstall() {
  if [ "$OS_NAME" = "Darwin" ]; then
    local plist_path="${HOME}/Library/LaunchAgents/${LABEL}.plist"
    local uid
    uid="$(id -u)"
    launchctl bootout "gui/${uid}/${LABEL}" >/dev/null 2>&1 || launchctl unload "$plist_path" >/dev/null 2>&1 || true
    rm -f "$plist_path"
    echo "Removed macOS LaunchAgent: ${plist_path}"
  else
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user disable --now "${SERVICE_NAME}.timer" >/dev/null 2>&1 || true
      rm -f "${HOME}/.config/systemd/user/${SERVICE_NAME}.service" "${HOME}/.config/systemd/user/${SERVICE_NAME}.timer"
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
    if command -v crontab >/dev/null 2>&1; then
      local existing
      existing="$(crontab -l 2>/dev/null | grep -v "# ${SERVICE_NAME}" || true)"
      if [ -n "$existing" ]; then
        printf '%s\n' "$existing" | crontab -
      else
        crontab -r >/dev/null 2>&1 || true
      fi
    fi
    echo "Removed Linux scheduler entries for ${SERVICE_NAME}"
  fi
  rm -f "$UPDATER_PATH"
  echo "Removed ${UPDATER_PATH} (kept config in ${CONFIG_DIR} and logs at ${LOG_FILE})"
}

do_status() {
  echo "=== Updater Script ==="
  if [ -x "$UPDATER_PATH" ]; then
    echo "Installed: ${UPDATER_PATH}"
  else
    echo "Not installed: ${UPDATER_PATH}"
  fi
  if [ -f "$MANIFEST_FILE" ]; then
    echo "Manifest (${MANIFEST_FILE}):"
    sed 's/^/  /' "$MANIFEST_FILE"
  fi
  echo "=== Scheduler ==="
  if [ "$OS_NAME" = "Darwin" ]; then
    local uid
    uid="$(id -u)"
    launchctl print "gui/${uid}/${LABEL}" 2>/dev/null | grep -E "state =|last exit code|runs =|interval =" || echo "LaunchAgent not loaded (${LABEL})"
  elif command -v systemctl >/dev/null 2>&1 && systemctl --user status "${SERVICE_NAME}.timer" >/dev/null 2>&1; then
    systemctl --user list-timers "${SERVICE_NAME}.timer" --no-pager || true
  elif command -v crontab >/dev/null 2>&1; then
    crontab -l 2>/dev/null | grep "# ${SERVICE_NAME}" || echo "No cron entry found"
  fi
  echo "=== Installed Plugins ==="
  if PASEO_FOUND="$(find_paseo_bin)"; then
    "$PASEO_FOUND" plugin ls || true
  else
    echo "paseo CLI not found"
  fi
  echo "=== Recent Logs (${LOG_FILE}) ==="
  if [ -f "$LOG_FILE" ]; then
    tail -n 15 "$LOG_FILE"
  else
    echo "(no logs yet)"
  fi
}

if [ "$DO_UNINSTALL" -eq 1 ]; then
  do_uninstall
  exit 0
fi

if [ "$DO_STATUS" -eq 1 ]; then
  do_status
  exit 0
fi

if ! PASEO_FOUND="$(find_paseo_bin)"; then
  echo "Error: paseo CLI not found. Install Paseo Desktop or @getpaseo/cli first." >&2
  exit 1
fi

# Optionally enable pluginsEnabled in local config.json when explicitly requested
if [ "$ENABLE_PLUGINS" -eq 1 ]; then
  DAEMON_HOME="$("$PASEO_FOUND" daemon status --json 2>/dev/null | (
    if command -v node >/dev/null 2>&1; then
      node -e 'try{const d=JSON.parse(require("fs").readFileSync(0,"utf8"));console.log(d.home||"")}catch{}'
    elif command -v python3 >/dev/null 2>&1; then
      python3 -c 'import json,sys; print((json.load(sys.stdin) or {}).get("home") or "")'
    fi
  ) 2>/dev/null || echo "${HOME}/.paseo")"
  CFG_PATH="${DAEMON_HOME:-$HOME/.paseo}/config.json"
  if [ -f "$CFG_PATH" ]; then
    if command -v node >/dev/null 2>&1; then
      node -e '
        const fs = require("fs");
        const p = process.argv[1];
        const data = JSON.parse(fs.readFileSync(p, "utf8"));
        if (data.pluginsEnabled !== true) {
          data.pluginsEnabled = true;
          fs.writeFileSync(p, JSON.stringify(data, null, 2) + "\n", "utf8");
          console.log("Enabled pluginsEnabled=true in " + p);
        }
      ' "$CFG_PATH"
    elif command -v python3 >/dev/null 2>&1; then
      python3 - "$CFG_PATH" <<'PY'
import json, sys
from pathlib import Path
p = Path(sys.argv[1])
data = json.loads(p.read_text(encoding="utf-8"))
if data.get("pluginsEnabled") is not True:
    data["pluginsEnabled"] = True
    p.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    print("Enabled pluginsEnabled=true in", p)
PY
    fi
    "$PASEO_FOUND" reload --json >/dev/null
  fi
fi

write_updater_script
write_manifest_and_env

# Run an immediate pass so the user gets immediate feedback and verification
PASEO_AUTOUPDATE_VERBOSE=1 PASEO_BIN="$PASEO_FOUND" /usr/bin/env bash "$UPDATER_PATH"

if [ "$RUN_ONCE" -eq 1 ]; then
  exit 0
fi

if [ "$OS_NAME" = "Darwin" ]; then
  install_macos_launchagent
else
  install_linux_scheduler
fi

echo "Done! Log file: ${LOG_FILE}"
echo "Check status anytime: bash <(curl -fsSL https://raw.githubusercontent.com/vecyang1/paseo-powerpack/main/scripts/setup-autoupdate.sh) --status"
