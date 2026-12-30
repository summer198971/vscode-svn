#!/usr/bin/env bash
# 在隔离的虚拟显示器中加载打包后的扩展，避免影响日常编辑器和键盘输入。
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p "require('./package.json').version")
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
mkdir -p "$dir"/{home,profile/User,ext}
unzip -q "vscode-svn-ai-$version.vsix" -d "$dir"
cp test/host.cjs test/dismiss.py "$dir/"
cd "$dir"
export HOME="$PWD/home" LC_ALL=C.UTF-8
export XDG_CONFIG_HOME="$HOME/.config" XDG_CACHE_HOME="$HOME/.cache" XDG_DATA_HOME="$HOME/.local/share"
unset VSCODE_IPC_HOOK_CLI VSCODE_PID ELECTRON_RUN_AS_NODE
cat > profile/User/settings.json <<'JSON'
{"telemetry.telemetryLevel":"off","update.mode":"none","extensions.autoCheckUpdates":false,"extensions.autoUpdate":false,"workbench.startupEditor":"none","security.workspace.trust.enabled":false,"git.enabled":false,"files.autoSave":"off"}
JSON
svnadmin create repo
svn checkout -q "file://$PWD/repo" peer
mkdir -p peer/first peer/second
for f in test.txt first/file.txt second/file.txt; do printf 'base' > "peer/$f"; done
svn add -q --force peer
svn commit -q -m '初始内容' peer
svn checkout -q "file://$PWD/repo" wc
for f in test.txt first/file.txt second/file.txt; do printf 'peer' > "peer/$f"; done
svn commit -q -m '其他客户端的修改' peer
mkdir discovery
svn checkout -q "file://$PWD/repo" discovery/nested
editor=${VSCODE_BIN:-/usr/share/code/code}
timeout -k 5 60 xvfb-run -a "$editor" --disable-gpu --disable-workspace-trust --disable-updates --disable-extensions \
  --skip-welcome --skip-release-notes --user-data-dir="$PWD/profile" --extensions-dir="$PWD/ext" \
  --extensionDevelopmentPath="$PWD/extension" \
  --extensionTestsPath="$PWD/host.cjs" "$PWD/wc" > run.log 2>&1 || { tail -n 50 run.log; if [[ -f host-result.log ]]; then cat host-result.log; fi; exit 1; }
cat host-result.log
grep -q '^结束 true$' host-result.log
