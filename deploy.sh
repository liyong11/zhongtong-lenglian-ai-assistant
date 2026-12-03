#!/usr/bin/env bash
#
# 中通冷链 AI 智能助理 —— 一键部署 / 升级脚本
# 适用：Linux（x86_64 / arm64），已装 Docker Engine 24+ 与 Compose v2
#
# 用法：
#   sudo ./deploy.sh                首次部署（已存在则更新代码并重建）
#   sudo ./deploy.sh --config-only  只重建容器，不构建镜像（改 .env 后用）
#   sudo ./deploy.sh --upgrade      拉最新代码 + 重建镜像 + 重启
#   sudo ./deploy.sh --reset        删容器和镜像后全量重建（data/ 保留）
#   sudo ./deploy.sh --init-conf    把顶部参数导出成同目录 deploy.conf（之后随便换脚本）
#   sudo ./deploy.sh --help         看这段说明
#
set -euo pipefail

# ============================================================================
#                         ↓↓↓ 在这里改你的参数 ↓↓↓
# ============================================================================
REPO_URL="https://github.com/liyong11/zhongtong-lenglian-ai-assistant.git"
REPO_BRANCH="main"
INSTALL_DIR="/opt/zto-ai-assistant"          # 部署目录（代码 + data + .env 都在这）

APP_PORT="8787"                              # 业务口：气泡 / embed.js / 对话接口
APP_BIND="0.0.0.0"                           # 前面有同机 nginx 时建议改 127.0.0.1
ADMIN_PORT="8788"                            # 管理口：/admin 与后台接口
ADMIN_BIND="127.0.0.1"                       # 管理口绑定地址，保持回环最安全

# 对外域名：不用填。本服务是纯后端，域名由前面的 nginx 决定，
# 回调地址等需要域名的场景会按 nginx 传的 Host / X-Forwarded-Host 自动推导。
# 只在「反代不透传 Host 头」这类异常情况下才需要手动固定，例：https://ai.example.com
PUBLIC_ORIGIN=""                             # 留空即可

# 外部访问协议：http 或 https，只填协议不填域名。
# 用途仅两处：① 拼钉钉回调绝对地址 ② 决定会话 Cookie 是否加 Secure。
# nginx 用标准模板（只传 X-Real-IP / Host / X-Forwarded-For，不传 X-Forwarded-Proto）时，
# 只要浏览器访问的是 https，这里必须填 https，否则钉钉会报 redirect_uri 不匹配。
# 反过来，若入口是纯 http（内网调试），填 http 或留空都行。
PUBLIC_SCHEME=""                             # 例：https

ADMIN_NO_AUTH="1"                            # 1 = 打开 /admin 直接进（管理口仅内网时用）
ADMIN_TOKEN=""                               # 不用钉钉又不想免鉴权时填随机串
DINGTALK_APP_KEY=""
DINGTALK_APP_SECRET=""
DINGTALK_CORP_ID=""

CHAT_RATE_WINDOW="60"                        # 限流窗口（秒）
CHAT_RATE_LIMIT="120"                        # 每窗口每 IP 上限，0 = 不限
CHAT_RATE_EXEMPT=""                          # 豁免 IP/CIDR，例：1.2.3.4,10.0.0.0/8
ADMIN_LOGIN_RATE_LIMIT="10"                  # 后台鉴权失败限流（防爆破）

SSE_MAX_CONCURRENT="100"                     # 全局并发流上限
SSE_TIMEOUT_SEC="120"                        # 单条流最长秒数
MAX_BODY_MB="8"                              # JSON 请求体上限
MAX_UPLOAD_MB="2"                            # 后台上传图片上限
MAX_IMAGE_MB="8"                             # 图片代理单张上限
ADMIN_SESSION_TTL_HOURS="168"                # 后台登录态有效期（小时）

ACCESS_LOG="1"                               # 访问日志开关
ACCESS_LOG_SKIP_PING="1"                     # 健康检查不记日志（避免刷屏）

TRUST_PROXY="127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"

NPM_REGISTRY="https://registry.npmmirror.com"
NODE_IMAGE="docker.m.daocloud.io/library/node:22-alpine"
# ============================================================================
#                         ↑↑↑ 以上是全部可调项 ↑↑↑
# ============================================================================
# 上面是「默认值」。如果脚本同目录下存在 deploy.conf，会用它的内容覆盖上面的值。
# 这样替换脚本（手工覆盖 / 仓库更新 / 重新下载）都不会丢你的参数 ——
# 参数只活在 deploy.conf 里，和脚本彻底分开。
# 第一次跑时加 --init-conf 就能把当前参数导出一份 deploy.conf。
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SCRIPT_SELF="$SCRIPT_DIR/$(basename "$0")"
CONF_FILE="$SCRIPT_DIR/deploy.conf"
if [ -f "$CONF_FILE" ]; then
  # deploy.conf 是被 source 执行的（不是解析），所以先挡一层：
  # 只允许「# 注释 / 空行 / KEY=VALUE」，且赋值右侧不许出现 $( 或反引号。
  # 这样即使有人往里粘了别的东西，也不会在 root 下被当命令跑掉。
  _cbad="$(grep -nvE '^[[:space:]]*(#|$|[A-Za-z_][A-Za-z0-9_]*=)' "$CONF_FILE" 2>/dev/null | head -3 || true)"
  _ccmd="$(grep -nE '^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=.*(\$\(|`)' "$CONF_FILE" 2>/dev/null | head -3 || true)"
  if [ -n "$_cbad" ] || [ -n "$_ccmd" ]; then
    printf '\033[31m[失败]\033[0m %s 里有不像参数的内容，为免误执行命令已中止：\n' "$CONF_FILE" >&2
    [ -n "$_cbad" ] && printf '%s\n' "$_cbad" | sed 's/^/    /' >&2
    [ -n "$_ccmd" ] && printf '%s\n' "$_ccmd" | sed 's/^/    /' >&2
    printf '    该文件只应含 KEY="VALUE" 赋值行与 # 注释。\n' >&2
    exit 1
  fi
  # shellcheck disable=SC1090
  . "$CONF_FILE"
fi

MODE="deploy"
INIT_CONF=0
for arg in "$@"; do
  case "$arg" in
    --upgrade)     MODE="upgrade" ;;
    --config-only) MODE="config" ;;
    --reset)       MODE="reset" ;;
    --init-conf)   INIT_CONF=1 ;;
    -h|--help)     sed -n '3,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf '未知参数: %s\n可用: --upgrade / --config-only / --reset / --init-conf / --help\n' "$arg" >&2; exit 2 ;;
  esac
done

C_OK=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'; C_INFO=$'\033[36m'; C_END=$'\033[0m'
info() { printf '%s[信息]%s %s\n' "$C_INFO" "$C_END" "$*"; }
ok()   { printf '%s[完成]%s %s\n' "$C_OK" "$C_END" "$*"; }
warn() { printf '%s[注意]%s %s\n' "$C_WARN" "$C_END" "$*"; }
die()  { printf '%s[失败]%s %s\n' "$C_ERR" "$C_END" "$*" >&2; exit 1; }

# ---------- 参数导出：--init-conf ----------
# 把本脚本顶部的参数区原样导出成 deploy.conf，放在脚本同目录。
# 之后脚本读参数只认 deploy.conf，于是「换脚本」和「保参数」彻底解耦：
# 仓库更新、手工覆盖、重新下载新版 deploy.sh，你的参数都不受影响。
# 这一段要放在任何 docker 检查之前 —— 导出参数不需要 docker。
if [ "$INIT_CONF" = "1" ]; then
  if [ -f "$CONF_FILE" ]; then
    info "$CONF_FILE 已存在，参数已经在独立文件里了，无需再导出。"
    info "想重置成本脚本的默认值：先备份再删掉它，然后重跑 --init-conf。"
    exit 0
  fi
  awk '/^#.*↓↓↓ 在这里改你的参数/{flag=1; next} /^#.*↑↑↑ 以上是全部可调项/{flag=0} flag' \
      "$SCRIPT_SELF" > "$CONF_FILE.tmp" 2>/dev/null || true
  if [ ! -s "$CONF_FILE.tmp" ]; then
    rm -f "$CONF_FILE.tmp"
    die "没能从 $SCRIPT_SELF 里提取参数区（脚本结构可能被别人改过），请手动新建 deploy.conf"
  fi
  {
    echo "# deploy.sh 的参数文件 —— 与脚本分离，换脚本不丢参数。"
    echo "# 由 '$SCRIPT_SELF --init-conf' 生成于 $(date '+%Y-%m-%d %H:%M:%S')"
    echo "#"
    echo "# 用法：本文件放在 deploy.sh 同目录即自动生效，优先级高于脚本顶部默认值。"
    echo "#       改完直接重跑脚本（--config-only 即可让 .env 与容器跟上新值）。"
    echo "# 注意：只写 KEY=\"VALUE\" 形式的赋值行；这是被 source 执行的，别写命令。"
    echo "#"
    cat "$CONF_FILE.tmp"
  } > "$CONF_FILE"
  rm -f "$CONF_FILE.tmp"
  chmod 600 "$CONF_FILE"
  ok "参数已导出 → ${CONF_FILE}（权限 600）"
  echo "  以后 $CONF_FILE 就是你的参数唯一来源，脚本随便换。"
  echo "  想让新值进到 .env 并重启容器：sudo ./deploy.sh --config-only"
  exit 0
fi

# 权限包装：root 直接跑，普通用户走 sudo
if [ "$(id -u)" -eq 0 ]; then
  SUDO=()
else
  command -v sudo >/dev/null 2>&1 || die "当前非 root 且没有 sudo，请用 root 执行"
  SUDO=(sudo)
fi
run() { if [ "${#SUDO[@]}" -eq 0 ]; then "$@"; else "${SUDO[@]}" "$@"; fi; }
dc()  { run docker compose "$@"; }

# ---------- 0. 前置检查 ----------
info "检查运行环境"
command -v docker >/dev/null 2>&1 || die "未安装 Docker，请先装 Docker Engine"
run docker info >/dev/null 2>&1 || die "连不上 Docker 守护进程，请先 systemctl start docker"
run docker compose version >/dev/null 2>&1 || die "缺少 Docker Compose v2（docker compose 命令不可用）"
ok "Docker $(run docker version --format '{{.Server.Version}}' 2>/dev/null || echo '?') / Compose $(run docker compose version --short 2>/dev/null || echo '?')"

HAS_CURL=0
command -v curl >/dev/null 2>&1 && HAS_CURL=1 || warn "未装 curl，健康检查将改用容器内探测"

# ---------- 1. 准备代码 ----------
# 两种取码方式：git clone（可增量更新）与 tarball（只需 curl/wget）。
# 内网常出现 git 走代理 502 / 直连超时，所以 git 失败会自动回落 tarball。
tarball_url() {
  printf 'https://codeload.github.com/liyong11/zhongtong-lenglian-ai-assistant/tar.gz/refs/heads/%s' "$REPO_BRANCH"
}

fetch_by_tarball() {
  local dir="$1" tmp
  info "改用 tarball 下载"
  tmp="$(mktemp -d)"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$(tarball_url)" -o "$tmp/repo.tar.gz" || { rm -rf "$tmp"; return 1; }
  elif command -v wget >/dev/null 2>&1; then
    wget -q "$(tarball_url)" -O "$tmp/repo.tar.gz" || { rm -rf "$tmp"; return 1; }
  else
    warn "既没有 curl 也没有 wget，无法下载"
    rm -rf "$tmp"; return 1
  fi
  run mkdir -p "$dir"
  run tar xzf "$tmp/repo.tar.gz" -C "$dir" --strip-components=1
  rm -rf "$tmp"
}

fetch_code() {
  local dir="$1"
  if command -v git >/dev/null 2>&1; then
    info "git clone $REPO_BRANCH"
    if run git clone --depth 1 --branch "$REPO_BRANCH" "$REPO_URL" "$dir"; then
      return 0
    fi
    warn "git clone 失败（内网常见：代理 502 / 443 超时），改用 tarball"
    run rm -rf "$dir"
  fi
  fetch_by_tarball "$dir"
}

# 代码是否真的发生了变化：决定后面要不要重建镜像
CODE_UPDATED=0

# 更新代码会把 $INSTALL_DIR/deploy.sh 一起覆盖成仓库版本。
# 如果参数还在脚本顶部（没有 deploy.conf），这里先把参数区留一份，更新完再还原。
# 已经有 deploy.conf 的，参数不在脚本里，这一段就不需要了 —— 直接跳过。
PARAMS_BEGIN='# ============================================================================'
SAVED_PARAMS=""
if [ ! -f "$CONF_FILE" ] && [ -f "$SCRIPT_SELF" ]; then
  SAVED_PARAMS="$(mktemp)"
  # 取「↓↓↓ 在这里改你的参数 ↓↓↓」到「↑↑↑ 以上是全部可调项 ↑↑↑」之间的内容
  awk '/^#.*↓↓↓ 在这里改你的参数/{flag=1; next} /^#.*↑↑↑ 以上是全部可调项/{flag=0} flag' "$SCRIPT_SELF" > "$SAVED_PARAMS" 2>/dev/null || true
fi
# 退出时清掉临时文件
trap '[ -n "${SAVED_PARAMS:-}" ] && rm -f "$SAVED_PARAMS"' EXIT
restore_params() {
  # 参数已经在 deploy.conf 里，脚本里那份不重要，不用还原
  [ -f "$CONF_FILE" ] && return 0
  # 把用户填的参数区还原到新拉下来的 deploy.sh 里
  [ -s "${SAVED_PARAMS:-}" ] || return 0
  local target="$INSTALL_DIR/deploy.sh"
  [ -f "$target" ] || return 0
  # 新文件里同样两行标记存在才替换，避免结构变了乱插
  grep -q '^#.*↓↓↓ 在这里改你的参数' "$target" && grep -q '^#.*↑↑↑ 以上是全部可调项' "$target" || {
    warn "新版 deploy.sh 结构已变，参数未自动还原，请手动核对顶部变量"
    return 0
  }
  awk -v pfile="$SAVED_PARAMS" '
    /^#.*↓↓↓ 在这里改你的参数/ { print; while ((getline line < pfile) > 0) print line; skip=1; next }
    /^#.*↑↑↑ 以上是全部可调项/ { skip=0 }
    !skip { print }
  ' "$target" > "$target.new" && mv "$target.new" "$target" && chmod +x "$target"
  ok "已把你填的参数还原到新的 deploy.sh（原脚本留存于 deploy.sh.prev）"
}

if [ ! -f "$INSTALL_DIR/docker-compose.yml" ]; then
  info "首次部署，准备 $INSTALL_DIR"
  run mkdir -p "$INSTALL_DIR"
  # 目录非空（比如先把 deploy.sh 拷进来了）会导致 git clone 失败，
  # 回落 tarball 解包后代码是齐的，这种情况不该中止。
  fetch_code "$INSTALL_DIR" || die "代码下载失败，请检查网络/代理（git 与 tarball 都失败了）"
  # 下载完必须能看见 compose 文件，否则说明解包没落地，继续下去会 build 失败
  [ -f "$INSTALL_DIR/docker-compose.yml" ] || die "代码不完整：$INSTALL_DIR 下没有 docker-compose.yml。
       目录里可能有残留文件挡住了 git clone。清空该目录（保留 deploy.sh 无妨）后重跑。"
  CODE_UPDATED=1
  ok "代码就绪"
elif [ "$MODE" = "config" ]; then
  info "跳过代码更新（--config-only）"
elif [ -d "$INSTALL_DIR/.git" ]; then
  info "更新代码到 $REPO_BRANCH 最新（git 模式）"
  # 这里失败必须让整个脚本停下来：
  # ① git reset --hard 会把 deploy.sh 一起还原成仓库版本 → 你填在顶部的参数丢了
  #    ② 继续往下走会用仓库默认值重写 .env，运行中的服务被改配置，而你可能以为更新成功了
  _head_before="$(run git -C "$INSTALL_DIR" rev-parse HEAD 2>/dev/null || echo '')"
  if run git -C "$INSTALL_DIR" fetch --depth 1 origin "$REPO_BRANCH" \
     && run git -C "$INSTALL_DIR" reset --hard "origin/$REPO_BRANCH"; then
    _head_after="$(run git -C "$INSTALL_DIR" rev-parse HEAD 2>/dev/null || echo '')"
    _hb="$(printf '%.8s' "$_head_before")"
    _ha="$(printf '%.8s' "$_head_after")"
    if [ -n "$_head_before" ] && [ "$_head_before" = "$_head_after" ]; then
      ok "代码已是最新（${_ha}）"
    else
      ok "代码已更新 ${_hb} → ${_ha}"
      CODE_UPDATED=1
      [ -f "$INSTALL_DIR/deploy.sh" ] && run cp "$INSTALL_DIR/deploy.sh" "$INSTALL_DIR/deploy.sh.prev" 2>/dev/null || true
      restore_params
    fi
  else
    die "代码更新失败，已中止（未改动 .env，未重建容器）。
       常见原因：服务器访问不了 github.com。
       想用当前已部署的代码重建，加 --config-only；想继续更新，先排查网络。"
  fi
else
  # tarball 模式（git 不可用时的回落）：重新下载覆盖代码。
  # data/ 与 .env 都不在下面的清理清单里，天然保留，不用备份搬移。
  info "更新代码（tarball 模式，data/ 与 .env 保留原地）"
  [ -f "$INSTALL_DIR/deploy.sh" ] && run cp "$INSTALL_DIR/deploy.sh" "$INSTALL_DIR/deploy.sh.prev" 2>/dev/null || true
  CLEAN_LIST="Dockerfile docker-compose.yml .env.example .dockerignore package.json package-lock.json pnpm-lock.yaml pnpm-workspace.yaml vite.config.mjs index.html README.md deploy.sh src public docs bailian-proxy dist node_modules"
  for item in $CLEAN_LIST; do run rm -rf "$INSTALL_DIR/$item"; done
  if fetch_by_tarball "$INSTALL_DIR" && [ -f "$INSTALL_DIR/docker-compose.yml" ]; then
    CODE_UPDATED=1
    restore_params
    ok "代码已更新（data/ 与 .env 未改动）"
  else
    die "代码更新失败，已中止。$INSTALL_DIR 下的代码目录已被清理，
       请手动重新下载后再跑：$REPO_URL"
  fi
fi

cd "$INSTALL_DIR" || die "进不去 $INSTALL_DIR"

# ---------- 2. 写 .env ----------
ENV_FILE="$INSTALL_DIR/.env"
if [ -f "$ENV_FILE" ]; then
  cp "$ENV_FILE" "$ENV_FILE.bak.$(date +%Y%m%d%H%M%S)"
  info "已备份旧 .env"
  # 本步是「覆盖」不是「合并」：脚本顶部的值会盖掉服务器上改过的值。
  # 下面几个开关一旦被静默改回，后果比较重（后台失去鉴权 / 钉钉回调失败），单独提示。
  _old_auth="$(grep -E '^ADMIN_NO_AUTH=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" || true)"
  _old_scheme="$(grep -E '^PUBLIC_SCHEME=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" || true)"
  if [ -n "$_old_auth" ] && [ "$_old_auth" != "$ADMIN_NO_AUTH" ]; then
    warn "ADMIN_NO_AUTH 将被覆盖：服务器上原值 ${_old_auth} → 脚本顶部值 ${ADMIN_NO_AUTH}"
    if [ "$ADMIN_NO_AUTH" = "1" ] && [ "$_old_auth" = "0" ]; then
      warn "  这是从「有鉴权」降级为「免鉴权」，后台将不再校验登录。若不想这样，先把脚本顶部改成 0。"
    fi
  fi
  if [ -n "$_old_scheme" ] && [ "$_old_scheme" != "$PUBLIC_SCHEME" ]; then
    warn "PUBLIC_SCHEME 将被覆盖：服务器上原值 '${_old_scheme}' → 脚本顶部值 '${PUBLIC_SCHEME}'"
  fi
fi
cat > "$ENV_FILE" <<EOF
# 由 deploy.sh 生成于 $(date '+%Y-%m-%d %H:%M:%S')
# 改完必须 docker compose up -d 才生效（restart 不重读 .env）

APP_PORT=$APP_PORT
APP_BIND=$APP_BIND
ADMIN_PORT=$ADMIN_PORT
ADMIN_BIND=$ADMIN_BIND

PUBLIC_ORIGIN=$PUBLIC_ORIGIN
PUBLIC_SCHEME=$PUBLIC_SCHEME

ADMIN_NO_AUTH=$ADMIN_NO_AUTH
ADMIN_TOKEN=$ADMIN_TOKEN
DINGTALK_APP_KEY=$DINGTALK_APP_KEY
DINGTALK_APP_SECRET=$DINGTALK_APP_SECRET
DINGTALK_CORP_ID=$DINGTALK_CORP_ID

CHAT_RATE_WINDOW=$CHAT_RATE_WINDOW
CHAT_RATE_LIMIT=$CHAT_RATE_LIMIT
CHAT_RATE_EXEMPT=$CHAT_RATE_EXEMPT
ADMIN_LOGIN_RATE_LIMIT=$ADMIN_LOGIN_RATE_LIMIT
TRUST_PROXY=$TRUST_PROXY

SSE_MAX_CONCURRENT=$SSE_MAX_CONCURRENT
SSE_TIMEOUT_SEC=$SSE_TIMEOUT_SEC
MAX_BODY_MB=$MAX_BODY_MB
MAX_UPLOAD_MB=$MAX_UPLOAD_MB
MAX_IMAGE_MB=$MAX_IMAGE_MB
ADMIN_SESSION_TTL_HOURS=$ADMIN_SESSION_TTL_HOURS

ACCESS_LOG=$ACCESS_LOG
ACCESS_LOG_SKIP_PING=$ACCESS_LOG_SKIP_PING

NPM_REGISTRY=$NPM_REGISTRY
NODE_IMAGE=$NODE_IMAGE
EOF
chmod 600 "$ENV_FILE"
ok ".env 已写入（600）"

# 提前拦住必然启动失败的组合
if [ "$ADMIN_NO_AUTH" != "1" ] && [ -z "$ADMIN_TOKEN" ] \
   && { [ -z "$DINGTALK_APP_KEY" ] || [ -z "$DINGTALK_APP_SECRET" ] || [ -z "$DINGTALK_CORP_ID" ]; }; then
  die "ADMIN_NO_AUTH=0，但 ADMIN_TOKEN 和钉钉凭据都不完整，服务会拒绝启动。
       要免鉴权 → ADMIN_NO_AUTH=1；要令牌 → 填 ADMIN_TOKEN。"
fi

# ---------- 3. 初始化 data ----------
run mkdir -p "$INSTALL_DIR/data"
if [ ! -f "$INSTALL_DIR/data/config.json" ]; then
  run cp bailian-proxy/config.example.json data/config.json
  run chmod 600 data/config.json
  NEED_CFG=1
else
  NEED_CFG=0
fi
# 容器内是 uid 1000 的 node 用户，属主不对会 EACCES
run chown -R 1000:1000 "$INSTALL_DIR/data" || warn "chown 失败，若启动报 EACCES 请手动 chown -R 1000:1000 data"
[ "$NEED_CFG" = "1" ] && info "已生成 data/config.json 初始模板（apiKey 留空，稍后到后台上填）"

# ---------- 4. 构建与启动 ----------
# RESET 或「代码刚被更新过」都必须重建镜像，否则改了 server.js 也不会生效。
# 原来判断「镜像已存在就跳过构建」，导致更新代码后重跑脚本，容器里跑的还是旧镜像。
NEED_BUILD=0
case "$MODE" in
  reset|upgrade) NEED_BUILD=1 ;;
  config)        NEED_BUILD=0 ;;
  *)             [ "${CODE_UPDATED:-0}" = "1" ] && NEED_BUILD=1
                 [ -z "$(run docker images -q zto-ai-assistant:latest 2>/dev/null)" ] && NEED_BUILD=1 ;;
esac

# --reset 前自动备份 data 与 .env：这一步会删容器删镜像，留个后手不亏
if [ "$MODE" = "reset" ] && [ -d "$INSTALL_DIR/data" ]; then
  _bk="$INSTALL_DIR/backup-$(date +%Y%m%d-%H%M%S).tgz"
  if run tar czf "$_bk" -C "$INSTALL_DIR" data .env 2>/dev/null; then
    ok "已备份 → $_bk"
  else
    warn "备份失败（不影响继续），如需备份请手动 tar czf backup.tgz data .env"
  fi
fi

case "$MODE" in
  reset)
    info "清理容器与本地镜像（data/ 保留）"
    dc down --rmi local --remove-orphans 2>/dev/null || true
    info "全量构建（2~5 分钟）"
    dc build --no-cache || die "镜像构建失败"
    dc up -d || die "容器启动失败"
    ;;
  upgrade)
    info "重新构建镜像"
    dc build || die "镜像构建失败"
    dc up -d || die "容器启动失败"
    ;;
  config)
    info "仅重建容器（代码未更新，不重建镜像）"
    dc up -d --force-recreate || die "容器启动失败"
    ;;
  *)
    if [ "$NEED_BUILD" = "1" ]; then
      if [ "${CODE_UPDATED:-0}" = "1" ]; then
        info "代码已更新，重建镜像（2~5 分钟）"
      else
        info "首次构建镜像（2~5 分钟，请耐心等）"
      fi
      dc build || die "镜像构建失败"
    else
      info "代码与镜像都是最新的，跳过构建"
    fi
    dc up -d || die "容器启动失败"
    ;;
esac

# ---------- 5. 等就绪 ----------
info "等待服务就绪"
HEALTHY=0
for _ in $(seq 1 40); do
  if [ "$HAS_CURL" = "1" ]; then
    curl -fsS --max-time 2 "http://127.0.0.1:${APP_PORT}/api/ping" >/dev/null 2>&1 && { HEALTHY=1; break; }
  else
    dc exec -T app node -e "fetch('http://127.0.0.1:8787/api/ping').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1 && { HEALTHY=1; break; }
  fi
  sleep 1
done

echo
if [ "$HEALTHY" = "1" ]; then
  ok "服务已就绪"
else
  warn "健康检查未通过，最近日志："
  dc logs --tail=30 app || true
fi

echo
dc ps || true

# ---------- 6. 参数回显 ----------
echo
info "生效参数（取自启动日志）"
dc logs app 2>&1 | grep -E "限流|可信反代|SSE|体积|后台会话|监听|鉴权|对外域名|外部协议" | sed 's/^/    /' || true

# 钉钉登录 + 没配 PUBLIC_SCHEME → 回调地址可能按 http 推导，钉钉会报 redirect_uri 不匹配
if [ -n "$DINGTALK_APP_KEY" ] && [ -z "$PUBLIC_SCHEME" ]; then
  echo
  warn "已配置钉钉登录，但 PUBLIC_SCHEME 为空。"
  echo "    若 nginx 是 HTTPS 入口且未传 X-Forwarded-Proto（标准模板通常如此），"
  echo "    回调地址会被推导成 http://，钉钉报 redirect_uri 不匹配。"
  if [ -f "$CONF_FILE" ]; then
    echo "    修法：$CONF_FILE 里设 PUBLIC_SCHEME=\"https\"，然后 sudo ./deploy.sh --config-only"
  else
    echo "    修法：本脚本顶部 PUBLIC_SCHEME=\"https\"，或 .env 里加 PUBLIC_SCHEME=https，"
    echo "          然后 sudo ./deploy.sh --config-only"
  fi
fi

# ---------- 7. 验证隔离 ----------
echo
info "验证端口隔离"
if [ "$HAS_CURL" = "1" ]; then
  BIZ=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${APP_PORT}/admin" 2>/dev/null) || true
  ADM=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${ADMIN_PORT}/admin" 2>/dev/null) || true
  # curl 连不上时 http_code 是 000，视为未响应
  if [ -z "$BIZ" ] || [ "$BIZ" = "000" ]; then BIZ="ERR"; fi
  if [ -z "$ADM" ] || [ "$ADM" = "000" ]; then ADM="ERR"; fi
  if [ "$BIZ" = "404" ]; then ok "业务口 /admin → 404（后台已隔离）"; else warn "业务口 /admin → ${BIZ}（期望 404）"; fi
  if [ "$ADM" = "200" ]; then ok "管理口 /admin → 200（可访问）"; else warn "管理口 /admin → ${ADM}（期望 200，检查 ADMIN_BIND 与防火墙）"; fi
else
  info "无 curl，跳过 HTTP 验证"
fi

# ---------- 8. 收尾 ----------
echo
echo "============================================================"
printf '%s部署完成%s\n' "$C_OK" "$C_END"
echo "============================================================"
echo "  部署目录 : $INSTALL_DIR"
echo "  业务口   : http://127.0.0.1:${APP_PORT}"
echo "  管理口   : http://127.0.0.1:${ADMIN_PORT}/admin"
echo
# Key 在后台填，不在文件里填。这里只提示「还没配」，不教人改 JSON。
if grep -Eq '"apiKey"[[:space:]]*:[[:space:]]*(""|"sk-你的)' "$INSTALL_DIR/data/config.json" 2>/dev/null; then
  warn "大模型的 API Key 还没配，下一步必做："
  echo "    浏览器打开 http://<管理口地址>:${ADMIN_PORT}/admin →「模型设置」填 Key 与 appId/model"
  echo "    保存后立即生效，不用重启容器。"
  echo
fi
if [ -f "$CONF_FILE" ]; then
  echo "  改参数：编辑 $CONF_FILE 后 sudo ./deploy.sh --config-only"
else
  echo "  改参数：编辑 $INSTALL_DIR/.env 后 cd $INSTALL_DIR && sudo docker compose up -d"
  echo "          或改本脚本顶部变量后重跑 sudo ./deploy.sh --config-only"
  echo "  建议：先 sudo ./deploy.sh --init-conf 把参数抽成 deploy.conf，"
  echo "        之后换新版脚本不会丢参数。"
fi
echo
echo "  常用："
echo "    sudo docker compose -f $INSTALL_DIR/docker-compose.yml ps"
echo "    sudo docker compose -f $INSTALL_DIR/docker-compose.yml logs -f app"
echo
