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

# 用户令牌认证：1 = 对话接口只接受业务系统登录令牌（/api/chat、/api/sidebar 都要令牌）
# 默认 0 保持匿名可调。开启前必须配好下面两项之一，否则服务会拒绝启动。
USER_AUTH="0"
# 预设协议：ztocc = 鲸天系统网关（校验地址可留空，走内置 gateway.ztocc.com）
USER_AUTH_PROVIDER=""                        # 例：ztocc
USER_AUTH_VERIFY_URL=""                      # 通用模式的令牌校验接口，ztocc 可留空
USER_AUTH_QUERY_PARAM="token"                # 通用模式：令牌查询参数名
USER_AUTH_TIMEOUT_MS="3000"                  # 校验接口超时（毫秒）
USER_AUTH_CACHE_SEC="300"                    # 校验结果缓存秒数，0 = 不缓存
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
VITE_BASE=""                                 # 子路径部署时填（如 ai），留空=根路径；改了要 --no-cache 重建
# ============================================================================
#                         ↑↑↑ 以上是全部可调项 ↑↑↑
# ============================================================================
# 这些参数只在「首次部署」和「--reset」时用来生成 .env。
# .env 一旦存在，脚本就不再碰它 —— 后续改配置请直接改 INSTALL_DIR/.env，
# 然后 docker compose up -d（或用 --config-only）。
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SCRIPT_SELF="$SCRIPT_DIR/$(basename "$0")"

MODE="deploy"
for arg in "$@"; do
  case "$arg" in
    --upgrade)     MODE="upgrade" ;;
    --config-only) MODE="config" ;;
    --reset)       MODE="reset" ;;
    -h|--help)     sed -n '3,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf '未知参数: %s\n可用: --upgrade / --config-only / --reset / --help\n' "$arg" >&2; exit 2 ;;
  esac
done

C_OK=$'\033[32m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'; C_INFO=$'\033[36m'; C_END=$'\033[0m'
info() { printf '%s[信息]%s %s\n' "$C_INFO" "$C_END" "$*"; }
ok()   { printf '%s[完成]%s %s\n' "$C_OK" "$C_END" "$*"; }
warn() { printf '%s[注意]%s %s\n' "$C_WARN" "$C_END" "$*"; }
die()  { printf '%s[失败]%s %s\n' "$C_ERR" "$C_END" "$*" >&2; exit 1; }

# 权限包装：root 直接跑，普通用户走 sudo
if [ "$(id -u)" -eq 0 ]; then
  SUDO=()
else
  command -v sudo >/dev/null 2>&1 || die "当前非 root 且没有 sudo，请用 root 执行"
  SUDO=(sudo)
fi
run() { if [ "${#SUDO[@]}" -eq 0 ]; then "$@"; else "${SUDO[@]}" "$@"; fi; }

# Compose 调用抽象：优先 v2（docker compose），CentOS 上常见 v1（docker-compose）也能跑。
# CentOS 7 用 yum 装的 compose 基本都是 v1，只写 docker compose 会直接 die 掉。
# DC_BIN 在下面第 0 步探测后赋值。
DC_BIN=""
dc()  { run $DC_BIN "$@"; }

# ---------- 0. 前置检查 ----------
info "检查运行环境"
command -v docker >/dev/null 2>&1 || die "未安装 Docker，请先装 Docker Engine"
run docker info >/dev/null 2>&1 || die "连不上 Docker 守护进程，请先 systemctl start docker"

if run docker compose version >/dev/null 2>&1; then
  DC_BIN="docker compose"
  _compose_ver="$(run docker compose version --short 2>/dev/null || echo 'v2')"
elif command -v docker-compose >/dev/null 2>&1; then
  DC_BIN="docker-compose"
  _compose_ver="$(docker-compose version --short 2>/dev/null || echo 'v1')"
  warn "检测到 docker-compose v1（${_compose_ver}），将以兼容模式运行。"
  echo "    v1 已停止维护，建议升级：https://docs.docker.com/compose/install/"
  # docker-compose.yml 第 1 行的 name: 字段是 v2 专属，v1 会报 "Additional property name is not allowed"
  # compose 文件里没有该字段时无需处理，有则需要 v1 用 --project-name 传（下面 dc() 已处理）
else
  die "缺少 Docker Compose（docker compose 或 docker-compose 都没有）。
       安装：https://docs.docker.com/compose/install/linux/"
fi
ok "Docker $(run docker version --format '{{.Server.Version}}' 2>/dev/null || echo '?') / Compose ${_compose_ver}"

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

# 更新代码会把 $INSTALL_DIR/deploy.sh 一起覆盖成仓库版本，顶部参数就丢了。
# 参数只在 --reset 时用得到（其他模式不重写 .env），但那时丢参数会拿默认值重建 .env，
# 后果不轻（ADMIN_NO_AUTH / PUBLIC_SCHEME 被改回默认），所以还是留一份还原。
SAVED_PARAMS=""
if [ -f "$SCRIPT_SELF" ]; then
  SAVED_PARAMS="$(mktemp)"
  # 取「↓↓↓ 在这里改你的参数 ↓↓↓」到「↑↑↑ 以上是全部可调项 ↑↑↑」之间的内容
  # 注意 LC_ALL=C：这里按 UTF-8 字节序列匹配中文标记。
  # CentOS 上若 LANG=zh_CN.GB18030（非 UTF-8），awk 会报 multibyte conversion failure，
  # 配合 2>/dev/null 变成「静默提取 0 字节」→ restore_params 直接跳过 → 用户填的参数全丢。
  # 实测：GB18030 下 0 字节，加 LC_ALL=C 后三种 locale 都能正确提取 3815 字节。
  LC_ALL=C awk '/^#.*↓↓↓ 在这里改你的参数/{flag=1; next} /^#.*↑↑↑ 以上是全部可调项/{flag=0} flag' "$SCRIPT_SELF" > "$SAVED_PARAMS" 2>/dev/null || true
fi
# 退出时清掉临时文件
trap '[ -n "${SAVED_PARAMS:-}" ] && rm -f "$SAVED_PARAMS"' EXIT
restore_params() {
  # 把用户填的参数区还原到新拉下来的 deploy.sh 里
  [ -s "${SAVED_PARAMS:-}" ] || return 0
  local target="$INSTALL_DIR/deploy.sh"
  [ -f "$target" ] || return 0
  # 两行标记都在才替换，避免结构变了乱插
  # 同上，LC_ALL=C 按字节匹配中文标记，避免非 UTF-8 locale 下匹配失败
  LC_ALL=C grep -q '^#.*↓↓↓ 在这里改你的参数' "$target" && LC_ALL=C grep -q '^#.*↑↑↑ 以上是全部可调项' "$target" || {
    warn "新版 deploy.sh 结构已变，参数未自动还原，请手动核对顶部变量"
    return 0
  }
  # 只覆盖「旧参数区里也有的同名变量」，新脚本新增的参数保留新默认值。
  # 之前的做法是把旧参数区整段塞进去，导致新版本新增的变量（如 USER_AUTH 系列）
  # 在新脚本里彻底消失 —— 配合 set -u，heredoc 引用时会直接 unbound variable。
  awk -v pfile="$SAVED_PARAMS" '
    BEGIN {
      n = 0
      while ((getline line < pfile) > 0) {
        if (line ~ /^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*=/) {
          k = line
          sub(/=.*/, "", k)
          gsub(/^[[:space:]]+|[[:space:]]+$/, "", k)
          keys[k] = line
          n++
        }
      }
      close(pfile)
    }
    # 命中旧参数里存在的变量名 → 用旧值覆盖。
    # 注意只认「VAR="带引号的字面量"」这种顶部参数写法：heredoc 里的 VAR=$VAR 不能碰，
    # 否则会把模板占位符替换成字面量，生成的 .env 直接写死。
    /^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*="/ {
      k = $0
      sub(/=.*/, "", k)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", k)
      if (k in keys) { print keys[k]; next }
      print
      next
    }
    { print }
  ' "$target" > "$target.new" && mv "$target.new" "$target" && chmod +x "$target"
  ok "已把你填的参数还原到 $INSTALL_DIR/deploy.sh（新版新增的变量采用其默认值）"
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
# 规则只有一条：.env 已存在就绝不动它，除非你明确要 --reset。
#   .env 不存在        → 生成（首次部署）
#   --reset            → 重写（全量重建＝重新部署，旧文件先备份）
#   其他所有情况        → 跳过。--config-only / --upgrade / 普通 deploy 都一样
# 原因：.env 是运维手改的配置文件。脚本每次跑都按顶部默认值覆盖它，
# 等于把人改的限流、令牌、PUBLIC_SCHEME 静默冲回默认 —— 这是最坑的一类事故。
# 要让改动生效，改完 .env 自己 docker compose up -d 即可，不需要脚本参与。
ENV_FILE="$INSTALL_DIR/.env"
WRITE_ENV=0
if [ ! -f "$ENV_FILE" ]; then
  WRITE_ENV=1
  info ".env 不存在，按脚本顶部参数生成"
elif [ "$MODE" = "reset" ]; then
  WRITE_ENV=1
  info "--reset：按脚本顶部参数重写 .env（旧文件已备份）"
else
  info "跳过 .env 生成（已存在则不改动；要重写用 --reset）"
fi

if [ "$WRITE_ENV" = "1" ]; then
  # 新版脚本加了参数（如 USER_AUTH 系列），而 --reset/更新时 restore_params 会把「用户旧脚本的
  # 参数区」整段搬过来 —— 旧脚本里没有这些变量，heredoc 里引用就撞上 set -u 报 unbound variable。
  # 统一在这里兜底给默认值，新增参数不用再逐处判空。
  : "${USER_AUTH:=0}"
  : "${USER_AUTH_PROVIDER:=}"
  : "${USER_AUTH_VERIFY_URL:=}"
  : "${USER_AUTH_QUERY_PARAM:=token}"
  : "${USER_AUTH_TIMEOUT_MS:=3000}"
  : "${USER_AUTH_CACHE_SEC:=300}"
  : "${VITE_BASE:=}"
  if [ -f "$ENV_FILE" ]; then
    _bak="$ENV_FILE.bak.$(date +%Y%m%d%H%M%S)"
    cp "$ENV_FILE" "$_bak"
    info "已备份旧 .env → $(basename "$_bak")"
    # 本步是「覆盖」不是「合并」：脚本顶部的值会盖掉服务器上改过的值。
    # 下面几个开关一旦被静默改回，后果比较重（后台失去鉴权 / 钉钉回调失败），单独提示。
    _old_auth="$(grep -E '^ADMIN_NO_AUTH=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" || true)"
    _old_scheme="$(grep -E '^PUBLIC_SCHEME=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" || true)"
    if [ -n "$_old_auth" ] && [ "$_old_auth" != "$ADMIN_NO_AUTH" ]; then
      warn "ADMIN_NO_AUTH 将被覆盖：服务器上原值 ${_old_auth} → 脚本顶部值 ${ADMIN_NO_AUTH}"
      if [ "$ADMIN_NO_AUTH" = "1" ] && [ "$_old_auth" = "0" ]; then
        warn "  这是从「有鉴权」降级为「免鉴权」，后台将不再校验登录。若不想这样，先停手改脚本顶部为 0。"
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

USER_AUTH=$USER_AUTH
USER_AUTH_PROVIDER=$USER_AUTH_PROVIDER
USER_AUTH_VERIFY_URL=$USER_AUTH_VERIFY_URL
USER_AUTH_QUERY_PARAM=$USER_AUTH_QUERY_PARAM
USER_AUTH_TIMEOUT_MS=$USER_AUTH_TIMEOUT_MS
USER_AUTH_CACHE_SEC=$USER_AUTH_CACHE_SEC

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
VITE_BASE=$VITE_BASE
EOF
  chmod 600 "$ENV_FILE"
  ok ".env 已写入（600）"
fi

# 参数校验读的是 .env 的实际内容，不是脚本变量 ——
# 这样 --config-only / --upgrade 拿你手改的 .env 也能被正确拦住。
_env_get() {
  # 末尾的 || true 不能省：脚本开头是 set -euo pipefail，
  # 而 .env 里缺某个键时 grep 返回 1 → pipefail 判整条管道失败 → set -e 直接终止脚本。
  # 后果是「用旧版脚本部署过的服务器换新脚本更新」时，脚本跑到第一个缺失的键就静默退出
  # （无任何 [失败] 提示），代码没更新、容器没重建，运维还以为是跑完了。
  # 缺键按空值处理才是正确语义：调用方本来就对空串做了判断。
  grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r' \
    | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" || true
}
CHK_NO_AUTH="$(_env_get ADMIN_NO_AUTH)"
CHK_TOKEN="$(_env_get ADMIN_TOKEN)"
CHK_DT_KEY="$(_env_get DINGTALK_APP_KEY)"
CHK_DT_SEC="$(_env_get DINGTALK_APP_SECRET)"
CHK_DT_CORP="$(_env_get DINGTALK_CORP_ID)"
CHK_USER_AUTH="$(_env_get USER_AUTH)"
CHK_UA_PROVIDER="$(_env_get USER_AUTH_PROVIDER)"
CHK_UA_URL="$(_env_get USER_AUTH_VERIFY_URL)"

# ---------- 顶部参数 vs .env 漂移检测 ----------
# .env 已存在时脚本一行都不改它（这是对的：防止把运维手改的限流/令牌/域名静默冲回默认）。
# 但这意味着「在脚本顶部改的参数」会被静默丢弃 —— 用户以为开了 USER_AUTH，容器里其实还是旧值，
# 服务端不报错、日志不告警、脚本也不提示，最后就是「以为有鉴权，实际匿名可调」。
# 所以这里逐项比对，不一致就显式告警，避免安全开关静默失效。
#
# 判定依据是「顶部值 ≠ 出厂默认」，不能只看「顶部是否留空」：
# USER_AUTH / USER_AUTH_QUERY_PARAM / USER_AUTH_TIMEOUT_MS / USER_AUTH_CACHE_SEC
# 这 4 项的出厂默认本身就不是空串（0 / token / 3000 / 300），用「非空」判会让
# 只改了超时或缓存的用户也收到告警 —— 告警变噪音，真正的 USER_AUTH 告警反被淹掉。
if [ "$WRITE_ENV" = "0" ]; then
  _drift=0
  for _k in USER_AUTH USER_AUTH_PROVIDER USER_AUTH_VERIFY_URL USER_AUTH_QUERY_PARAM \
            USER_AUTH_TIMEOUT_MS USER_AUTH_CACHE_SEC VITE_BASE; do
    # 出厂默认值，必须与上方参数区保持一致
    case "$_k" in
      USER_AUTH)             _def="0" ;;
      USER_AUTH_QUERY_PARAM) _def="token" ;;
      USER_AUTH_TIMEOUT_MS)  _def="3000" ;;
      USER_AUTH_CACHE_SEC)   _def="300" ;;
      *)                     _def="" ;;   # PROVIDER / VERIFY_URL / VITE_BASE 默认空
    esac
    eval "_top=\"\${${_k}-}\""          # set -u 下，未定义的变量取空而不是报错
    _envv="$(_env_get "$_k")"
    # 顶部保持出厂默认 = 没打算从顶部改，不参与比对（否则老 .env 会刷一屏无意义告警）
    if [ "$_top" != "$_def" ] && [ "$_top" != "$_envv" ]; then
      warn "顶部 $_k=\"$_top\" 不会生效（.env 里是 \"$_envv\"）"
      _drift=1
    fi
  done
  if [ "$_drift" = "1" ]; then
    echo "    原因：.env 已存在时脚本不改动它（避免冲掉你手改的配置），顶部参数只在首次生成 .env 时用。"
    echo "    改法：直接编辑 ${ENV_FILE}，然后执行  ./deploy.sh --config-only"
  fi
  unset _drift _k _top _envv _def
fi

# 提前拦住必然启动失败的组合
if [ "$CHK_NO_AUTH" != "1" ] && [ -z "$CHK_TOKEN" ] \
   && { [ -z "$CHK_DT_KEY" ] || [ -z "$CHK_DT_SEC" ] || [ -z "$CHK_DT_CORP" ]; }; then
  die "ADMIN_NO_AUTH 不是 1，但 ADMIN_TOKEN 和钉钉凭据都不完整，服务会拒绝启动。
       要免鉴权 → .env 里 ADMIN_NO_AUTH=1；要令牌 → 填 ADMIN_TOKEN。"
fi

# USER_AUTH=1 却没有校验地址（且不是 ztocc 预设）→ 服务同样会 exit(1)
if [ "$CHK_USER_AUTH" = "1" ]; then
  if [ -z "$CHK_UA_URL" ] && [ "$CHK_UA_PROVIDER" != "ztocc" ]; then
    die "USER_AUTH=1 但没配 USER_AUTH_VERIFY_URL（且 USER_AUTH_PROVIDER 不是 ztocc），服务会拒绝启动。
       接鲸天 → .env 里 USER_AUTH_PROVIDER=ztocc；
       接其他系统 → 填 USER_AUTH_VERIFY_URL；
       不接认证 → USER_AUTH=0。"
  fi
  # compose 用的是显式 environment 清单，变量没列进去就传不进容器 —— 这里必须提醒
  if ! grep -q "USER_AUTH:" "$INSTALL_DIR/docker-compose.yml" 2>/dev/null; then
    die "docker-compose.yml 里没有 USER_AUTH 的 environment 条目，
       .env 里写了 USER_AUTH=$CHK_USER_AUTH 也传不进容器（会被静默忽略，认证形同未开）。
       请用仓库最新版 docker-compose.yml（至少含 USER_AUTH ~ USER_AUTH_CACHE_SEC 六行）。"
  fi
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

# VITE_BASE 是构建期参数（build arg），不走 UP -d 生效。改了它却没触发构建 = 页面路径不更新，
# 而且前端会在错误的前缀下请求资源，表现为白屏/404，很难联想到是"没重建镜像"。
if [ "$NEED_BUILD" = "0" ] && [ -n "$(_env_get VITE_BASE)" ]; then
  _img_base="$(run docker image inspect zto-ai-assistant:latest \
               --format '{{index .Config.Labels "vite.base"}}' 2>/dev/null || true)"
  if [ "$_img_base" != "$(_env_get VITE_BASE)" ]; then
    warn "VITE_BASE=$(_env_get VITE_BASE)，但当前镜像不是按这个值构建的（或无法确认）。"
    echo "    它是构建期参数，必须重建镜像才生效："
    echo "      sudo ./deploy.sh --upgrade        或  docker compose build --no-cache && docker compose up -d"
  fi
fi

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
dc logs app 2>&1 | grep -E "限流|可信反代|SSE|体积|后台会话|监听|鉴权|对外域名|外部协议|用户认证" | sed 's/^/    /' || true

# 钉钉登录 + 没配 PUBLIC_SCHEME → 回调地址可能按 http 推导，钉钉会报 redirect_uri 不匹配
# 判断读 .env 实际值：--config-only / --upgrade 时脚本变量不一定等于 .env 内容
_envkey="$(grep -E '^DINGTALK_APP_KEY=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r')"
_envscheme="$(grep -E '^PUBLIC_SCHEME=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r')"
if [ -n "$_envkey" ] && [ -z "$_envscheme" ]; then
  echo
  warn "已配置钉钉登录，但 PUBLIC_SCHEME 为空。"
  echo "    若 nginx 是 HTTPS 入口且未传 X-Forwarded-Proto（标准模板通常如此），"
  echo "    回调地址会被推导成 http://，钉钉报 redirect_uri 不匹配。"
  echo "    修法：$ENV_FILE 里加 PUBLIC_SCHEME=https，然后 cd $INSTALL_DIR && sudo docker compose up -d"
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

# ---------- 7b. 报告用户认证的实际状态 ----------
# 上面 388 行的漂移检测比对的是「脚本顶部 vs .env」这份**意图**，而这里查的是
# 容器里到底生效了什么 —— 这份**事实**才不会骗人。两者互补：
#   - 静态比对能提前发现「顶部改了但 .env 没改」（此时容器还没起，只有文本可看）
#   - 运行时自检能兜住「顶部想关认证但 .env 还是 1」这类静态上不可判定的情况
# 所以这里**无条件**报告实际状态，不再只在 .env 写了 1 时才检查。
if [ "$HAS_CURL" = "1" ]; then
  AUTHREQ=$(curl -s --max-time 3 "http://127.0.0.1:${APP_PORT}/api/ping" 2>/dev/null \
            | grep -o '"authRequired":[a-z]*' | cut -d: -f2) || true
  if [ -z "$AUTHREQ" ]; then
    warn "没能从 /api/ping 读到认证状态（容器可能没起来，或 APP_PORT=${APP_PORT} 不通）。"
    echo "    手动确认：docker compose exec app env | grep USER_AUTH"
  elif [ "$AUTHREQ" = "true" ]; then
    ok "用户认证已生效（/api/ping authRequired=true）"
    # 陈述事实 + 给出关闭路径，不假设用户意图。
    # 顶部 USER_AUTH 出厂默认恒为 0，所以已开认证的机器只要没动过顶部就会命中这里 ——
    # 不是低频场景，措辞必须中性，否则没打算关认证的运维每次部署都要多想一层。
    if [ "$CHK_USER_AUTH" = "1" ] && [ "$USER_AUTH" = "0" ]; then
      info "提示：.env 里 USER_AUTH=1，认证处于开启状态。若需关闭，编辑 ${ENV_FILE} 改为 0 后 --config-only（顶部参数对已存在的 .env 不生效）。"
    fi
  else
    # 走到这里说明容器里认证是关的。只有「本来想开」才算问题，避免无谓告警。
    if [ "$CHK_USER_AUTH" = "1" ] || [ "$USER_AUTH" = "1" ]; then
      warn "认证未开启（/api/ping authRequired=false），但你要开认证（.env 里是 \"${CHK_USER_AUTH}\"）。"
      echo "    最常见原因：docker-compose.yml 的 environment 里缺 USER_AUTH 条目（写了也传不进容器）。"
      echo "    排查：docker compose exec app env | grep USER_AUTH   # 空 = 没进容器"
      echo "    改法：编辑 ${ENV_FILE} 写入 USER_AUTH=1 与 USER_AUTH_PROVIDER=ztocc，再 ./deploy.sh --config-only"
    else
      info "用户认证未开启（authRequired=false），对话接口匿名可调 —— .env 里未配置 USER_AUTH（或为 0）"
    fi
  fi
else
  # 内网最小化镜像常常没装 curl，不能就这么静默跳过 —— 这恰恰是最需要诊断的时候
  info "无 curl，跳过认证状态自检。请手动确认："
  echo "    docker compose exec app env | grep USER_AUTH"
  echo "    期望看到 USER_AUTH=1 与 USER_AUTH_PROVIDER=ztocc（若已开启认证）"
fi

# ---------- 8. 收尾 ----------
echo
echo "============================================================"
printf '%s部署完成%s\n' "$C_OK" "$C_END"
echo "============================================================"
echo "  部署目录 : $INSTALL_DIR"
echo "  配置文件 : $INSTALL_DIR/.env"
echo "  业务口   : http://127.0.0.1:${APP_PORT}"
echo "  管理口   : http://127.0.0.1:${ADMIN_PORT}/admin"
echo
# Key 在后台填，不在文件里填。这里只提示「还没配」，不教人改 JSON。
if LC_ALL=C grep -Eq '"apiKey"[[:space:]]*:[[:space:]]*(""|"sk-你的)' "$INSTALL_DIR/data/config.json" 2>/dev/null; then
  warn "大模型的 API Key 还没配，下一步必做："
  echo "    浏览器打开 http://<管理口地址>:${ADMIN_PORT}/admin →「模型设置」填 Key 与 appId/model"
  echo "    保存后立即生效，不用重启容器。"
  echo
fi
echo "  改配置：编辑 $INSTALL_DIR/.env，然后 sudo docker compose -f $INSTALL_DIR/docker-compose.yml up -d"
echo "          （或 sudo ./deploy.sh --config-only，等价且不动 .env 内容）"
echo
echo "  常用："
echo "    sudo docker compose -f $INSTALL_DIR/docker-compose.yml ps"
echo "    sudo docker compose -f $INSTALL_DIR/docker-compose.yml logs -f app"
echo
