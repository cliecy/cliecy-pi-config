#!/usr/bin/env bash
# 公开版同步脚本 —— 只管理「仓库已发布」的文件集合（白名单，双向一致）：
#   ./sync.sh [commit message]   # 从 ~/.pi/agent 拉取已发布的扩展与 keybindings，提交并推送
#   ./sync.sh --no-push [msg]    # 仅拉取与提交
#   ./sync.sh --apply            # 把仓库中已发布的扩展与 keybindings 部署回 ~/.pi/agent/
#
# 本脚本【不管理】以下文件（含个人偏好或凭据，由使用者自行维护，参考 *.example）：
#   settings.json / mcp.json / models.json / auth.json 等
# 仓库中不存在的扩展（你在本机自建的）不会被拉取，也不会被 --apply 删除。
set -euo pipefail

SRC="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
REPO="$(cd "$(dirname "$0")" && pwd -P)"
cd "$REPO"

MODE=pull
PUSH=1
MSG=""
die() { echo "error: $*" >&2; exit 1; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply) MODE=apply ;;
    --no-push) PUSH=0 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    --*) die "未知选项：$1" ;;
    *) MSG="$1" ;;
  esac
  shift
done

# 仓库已发布的扩展条目（顶层 .ts 文件与子目录）
published_entries() {
  local entry name
  for entry in extensions/*; do
    [[ -e "$entry" ]] || continue
    name=${entry##*/}
    [[ "$name" != node_modules ]] || continue
    printf '%s\n' "$name"
  done
}

if [[ "$MODE" == apply ]]; then
  [[ -d "$SRC/extensions" ]] || die "目标扩展目录不存在：$SRC/extensions（先安装并运行过 pi）"
  # 1) 部署 keybindings（个人偏好文件 settings.json 等不动）
  cp keybindings.json "$SRC/keybindings.json"
  # 2) 部署已发布扩展；不删除仓库之外的个人扩展
  for name in $(published_entries); do
    if [[ -f "extensions/$name" ]]; then
      cp "extensions/$name" "$SRC/extensions/$name"
    elif [[ -d "extensions/$name" ]]; then
      rm -rf "$SRC/extensions/$name"
      cp -R "extensions/$name" "$SRC/extensions/$name"
    fi
  done
  echo "已部署已发布扩展与 keybindings 到 ${SRC}（未触碰 settings/mcp/models/auth 与你的个人扩展）"
  exit 0
fi

# ---- pull：只拉白名单内容 ----
[[ -d "$SRC/extensions" && -r "$SRC/extensions" ]] || die "无法读取源扩展目录：$SRC/extensions"

copied=()
# keybindings.json
if [[ -f "$SRC/keybindings.json" ]]; then
  cp "$SRC/keybindings.json" keybindings.json
  copied+=("keybindings.json")
fi
# 已发布扩展
for name in $(published_entries); do
  if [[ -f "$SRC/extensions/$name" || -d "$SRC/extensions/$name" ]]; then
    if [[ -f "extensions/$name" ]]; then
      cp "$SRC/extensions/$name" "extensions/$name"
      copied+=("extensions/$name")
    else
      rm -rf "extensions/$name"
      cp -R "$SRC/extensions/$name" "extensions/$name"
      copied+=("extensions/$name")
    fi
  fi
done

# 提示：源目录中存在但仓库未发布的个人扩展（跳过，不拉取）
for entry in "$SRC"/extensions/*; do
  name=${entry##*/}
  [[ "$name" == magpie.ts || "$name" == node_modules ]] && continue
  [[ -d "$entry" || "$name" == *.ts ]] || continue
  if [[ ! -e "extensions/$name" ]]; then
    echo "提示：跳过未发布的个人扩展 $name（如需发布，请先把文件加入仓库并提交）"
  fi
done

if [[ ${#copied[@]} -eq 0 ]]; then
  echo "没有可同步的白名单内容"
  exit 0
fi

git add -A -- keybindings.json extensions
[[ -z "$(git status --porcelain -- keybindings.json extensions)" ]] && { echo "无变更"; exit 0; }
git commit -m "${MSG:-sync: update published extensions}" >/dev/null
echo "已提交：${copied[*]}"
if [[ "$PUSH" == 1 ]]; then
  git push
fi
