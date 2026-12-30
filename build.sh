#!/usr/bin/env bash
# 只安装本次构建的文件，保留其他版本的安装包。
set -euo pipefail
cd "$(dirname "$0")"
if [[ ! -x node_modules/.bin/tsc || ! -x node_modules/.bin/vsce ]]; then
    npm ci --no-audit --no-fund
fi
npm run package
file="vscode-svn-ai-$(node -p "require('./package.json').version").vsix"
test -f "$file"
for editor in cursor code; do
    if command -v "$editor" >/dev/null 2>&1; then
        "$editor" --install-extension "$PWD/$file" --force
        echo "已将 $file 安装到 $editor"
        exit 0
    fi
done
echo "未找到 Cursor 或 VS Code 命令，已生成 $PWD/$file"
