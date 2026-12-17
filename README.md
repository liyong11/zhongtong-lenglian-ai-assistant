# 中通冷链 AI 智能助理

内嵌到第三方页面的 AI 对话气泡 + 管理后台。Node.js 代理保护百炼 API Key，Vue 前端构建产物由代理直接托管。

## 功能

- **对话气泡**：右下角悬浮、可按住拖动换位（松手即停不吸附、按站点记忆位置），SSE 流式回复，可最小化/最大化/嵌入第三方页面（见 `docs/EMBEDDING.md`）
- **管理后台**（`/admin`）：模型接入、机器人形象（名称/头像）、值班表、人员设置（钉钉号）、下载汇总、常见问题
- **钉钉唤起**：为值班人员配置钉钉号后，聊天窗口中点击姓名直接拉起钉钉单聊（`dingtalk://dingtalkclient/action/sendmsg?dingtalk_id=…`，钉钉号在钉钉客户端「我的 → 我的信息」查看）
- **今日值班**：按精确日期优先、星期兜底展示当日技术支持人员；移动端在对话区顶部展示
- **后台管理员**：管理后台「人员设置」中勾选「管理员」的钉钉用户才能登录后台；首次登录时自动记录其钉钉 userId，之后按 userId 精确匹配（改名/钉钉号填错不影响）。**一个管理员都没勾选时，企业内所有钉钉用户都能进后台** —— 这是首次引导的兜底，上线后必须马上勾

## 快速开始

```bash
pnpm install        # 安装依赖
pnpm build          # 构建前端到 dist/（改完前端必须重新构建）
pnpm start          # 启动代理，默认端口 8787（PORT 环境变量可覆盖）
```

本地默认是**单端口模式**（不设 `ADMIN_PORT`），后台和气泡同在 8787：

- 气泡地址：http://localhost:8787/（嵌入用 `/widget`，同一个页面）
- 管理后台：http://localhost:8787/admin
- 嵌入脚本：http://localhost:8787/embed.js

> 单端口模式下 `isAdminPath` 的 404 隔离不生效 —— 后台路径和业务路径都在同一个口上，靠鉴权保护。生产部署请按下面「部署」配 `ADMIN_PORT`，把后台挪到独立端口。

开发模式：`pnpm dev`（Vite 5173，`/api` 自动代理到 8787，需同时跑 `pnpm dev:server`）。

## 我要做什么？

| 你的情况 | 看这里 |
| --- | --- |
| 第一次部署到服务器 | [部署](#部署) → 路线 A（脚本）或路线 B（手工） |
| 部署完了，要填 Key、开后台 | [上线后配置](#上线后配置都在后台做) —— **Key 在后台填，不用改文件** |
| 要配 nginx / HTTPS | [配 nginx](#配-nginx双入口) |
| 要配钉钉扫码登录 | [配钉钉登录](#3-配钉钉登录可选) |
| 要改限流、令牌、超时、体积上限 | [环境变量](#环境变量) → 改 `$INSTALL_DIR/.env` → `docker compose up -d`（脚本不会覆盖它） |
| 升级、备份、出问题了 | [日常运维](#日常运维) |
| 在本地开发调试 | 上面的快速开始就够了 |

## 部署

### 先看懂这张图（30 秒）

一个容器、两个端口、一份数据：

```
访客  → nginx:443 HTTPS（业务域名）  → app:8787  气泡、embed.js、对话接口
管理员 → nginx:443 HTTPS（内网域名）  → app:8788  后台、登录、配置
                                        └→ ./data（config、sidebar、sessions、uploads）
```

nginx 侧具体用哪个端口对外（443 / 8443 / 内网 IP）由你们的网关决定，本服务不关心，它只认 `app:8787` 和 `app:8788` 这两个上游。

| 端口 | 承载 | 默认暴露范围 |
| --- | --- | --- |
| `8787` 业务口 | `/`、`/widget`、`/embed.js`、`/api/ping`、`/api/sidebar`(GET)、`/api/imgproxy`、`/uploads/*`、`POST /api/chat`、`POST /api/chat/stream` | 按 `APP_BIND`：回环则仅本机 nginx 可达，`0.0.0.0` 则所有网卡可达 |
| `8788` 管理口 | `/admin`、`/login`、`/api/admin/*`、`/api/auth/*`、`/api/upload`、`/api/sidebar`(POST) | 按 `ADMIN_BIND`：默认 `127.0.0.1`，**仅本机 nginx 可达** |

> **`/` 和 `/widget` 是同一个页面**。服务端没有 `/widget` 这条路由，任何不带扩展名的 GET 都会 fallback 到 `index.html`，再由 `App.vue` 按路径决定渲染 `ChatWidget`（非 `/login`、非 `/admin` 都走气泡）。`embed.js` 的 iframe 指向 `/widget`，只是为了让浏览器里的路径可读、便于区分直开与嵌入，不涉及额外服务端逻辑。

三条必须知道的行为：

1. **管理口开启后，业务口访问 `/admin`、`/api/admin/*`、`/api/auth/*`、`/api/upload` 一律 404** —— 是路由层不给，不是靠鉴权兜底。nginx 配错了也不会漏。
2. **管理口默认绑 `127.0.0.1`**，只有宿主机上的 nginx 能转发进来，公网扫描器打不到 8788。
3. 开了管理口却没有任何鉴权（无 token、无钉钉、也没显式 `ADMIN_NO_AUTH=1`）时，**服务直接启动失败**，不会裸奔。

> 钉钉扫码的回调走**管理员浏览器**，不是服务器出网，所以管理口要能让管理员访问到。管理员都在内网 → 管理口只开内网；要在外网登录后台 → 管理口也得有 HTTPS 域名。

#### ⚠️ 业务口本身就是一道敞开的门

上面三条讲的是**后台**的隔离。业务口 `POST /api/chat` 和 `POST /api/chat/stream` 是**设计上匿名可调用**的 —— iframe 里的气泡没有登录态，靠的就是这一点。实测（`curl` 打 8787）：任意 `Origin`（含伪造的）都能拿到 200，响应里不带 `Access-Control-*`、`X-Frame-*`。

这意味着**只要 8787 能被外部访问到，谁都能拿你的 Key 消耗你的百炼额度**。现有防线只有两道：
- `CHAT_RATE_LIMIT`（默认每人 120 次/分钟，按 IP 分桶）
- `SSE_MAX_CONCURRENT`（默认全局 100 条流）

`allowedDomains` / `embedToken`（后台的「允许嵌入域名」/「嵌入口令」）挡的是「谁能把气泡嵌进自己页面」（CSP `frame-ancestors` + `/embed.js` 口令），**不挡服务端直接打接口**。真要收紧，只能在 nginx 层对 `/api/chat*` 做来源校验（`Referer` 白名单）或加统一网关鉴权 —— 这属于你们的网关策略，本项目内部不做，因为内网直连场景需要它开放。

---

### 路线 A：脚本部署（推荐，5 分钟）

仓库根目录的 `deploy.sh` 把下面「路线 B」的十几条命令都包好了。脚本可以放在**任何目录**运行，不需要放进部署目录。

```bash
mkdir -p ~/zto-tools && cd ~/zto-tools
curl -fsSL https://raw.githubusercontent.com/liyong11/zhongtong-lenglian-ai-assistant/main/deploy.sh -o deploy.sh
chmod +x deploy.sh
vi deploy.sh      # 只改顶部参数区，首次部署用
sudo ./deploy.sh
```

> ⚠️ **顶部参数区只在「首次部署」（`$INSTALL_DIR/.env` 不存在）时生效。**
> 服务器上已经有 `.env` 时，脚本一行都不改它（防止冲掉你手改的限流/令牌/域名），
> 此时在顶部填的值会被**静默丢弃** —— 脚本会打 `[注意] 顶部 XXX 不会生效` 提醒你。
>
> **已部署过的服务器要改配置（比如开启 SSO），正确做法是直接编辑 `.env`**：
>
> ```bash
> sudo vi /opt/zto-ai-assistant/.env     # 改 USER_AUTH / USER_AUTH_PROVIDER 等
> sudo ./deploy.sh --config-only         # 等价于 docker compose up -d，重读 .env 并重建容器
> ```
>
> 别用 `docker compose restart`——它只重启进程，不重读 `.env`；也别用 `--reset`，
> 它会按顶部参数重写 `.env`，把你手改的配置打回默认。

**需要改的只有这几个变量**（脚本顶部，`#` 后面就是说明）：

| 变量 | 改成什么 | 说明 |
| --- | --- | --- |
| `INSTALL_DIR` | `/opt/zto-ai-assistant` | 部署目录，代码 + `data/` + `.env` 都在这 |
| `APP_BIND` | 脚本默认 `0.0.0.0` | 前面有同机 nginx **想彻底关掉直连**就改 `127.0.0.1`；nginx 在**别的机器**上、或要内网其他机器直连业务口，保持 `0.0.0.0`（默认值） |
| `ADMIN_BIND` | `127.0.0.1` | 管理口宿主机绑定。内网其他机器要直连就填具体内网网卡 IP（如 `10.4.146.63`），**别用 `0.0.0.0`** |
| `PUBLIC_SCHEME` | `https` 或留空 | 浏览器访问的是 https 就填 `https`。**只填协议，不填域名** |
| `ADMIN_NO_AUTH` | `1` | 「打开 `/admin` 直接进」就保持 `1`（前提：管理口只在内网可达） |
| `DINGTALK_*` | 按需 | 配了就走钉钉登录；不配就靠 `ADMIN_NO_AUTH=1` 或 `ADMIN_TOKEN` |

其余参数（限流、超时、体积上限）都有合理默认值，先不用管。

脚本会做这些事：拉代码（git 失败自动回落 tarball）→ `.env` 不存在才生成 → `chown 1000:1000 data` → 拦住「必然启动失败」的组合 → 按需构建 → 启动 → 健康检查 → **端口隔离自检** → 回显生效参数。

#### 关键规则：`.env` 只在两种情况下被写

这是最容易踩的地方，先说清：

| 场景 | `.env` 会被改吗 |
| --- | --- |
| `.env` 不存在（首次部署） | **会**，按脚本顶部参数生成 |
| `--reset`（全量重建＝重新部署） | **会**，重写前自动备份成 `.env.bak.时间戳` |
| 普通 `sudo ./deploy.sh` | **不会** |
| `--config-only` | **不会** |
| `--upgrade` | **不会** |

所以 **`.env` 是你的，脚本不抢**。后续改限流、改令牌、改 `PUBLIC_SCHEME`，直接编辑 `$INSTALL_DIR/.env`，然后：

```bash
cd /opt/zto-ai-assistant && sudo docker compose up -d
# 或　sudo ./deploy.sh --config-only   （等价，且同样不动 .env 内容）
```

> ⚠️ **`.env` 写了不等于容器读得到。** `docker-compose.yml` 用的是显式 `environment:` 清单，只有清单里列出的变量才会注入容器。新增一个变量时必须**同时**改两处：`.env`（填值）+ `docker-compose.yml`（加一行透传）。漏了后者，值会被静默丢弃 —— 不报错、不警告，只是不生效。
>
> 验证：`docker compose exec app env | grep 变量名`。

想改回默认值重来一遍？这才用 `--reset`。它会先 `tar` 备份 `data/` 与 `.env`。

常用模式：

| 命令 | 用途 |
| --- | --- |
| `sudo ./deploy.sh` | 首次部署；已部署则更新代码 + 按需重建 |
| `sudo ./deploy.sh --config-only` | 只重建容器，不构建镜像、不动 `.env` |
| `sudo ./deploy.sh --upgrade` | 拉最新代码 + 重建镜像 + 重启，不动 `.env` |
| `sudo ./deploy.sh --reset` | 删容器和镜像后全量重建，**重写 `.env`**（先自动备份） |

> **`docker compose restart` 不重读 `.env`。** 改完必须 `up -d`，这是最常见的"我明明改了却不生效"。

---

### 路线 B：手工部署

不想用脚本，或者要改部署方式，按这五步走。

**前提**：Linux 服务器（Ubuntu 22.04+，2 核 4G 起）；安全组放行 `22`/`80`/`443`，**`8787` 和 `8788` 都不需要对公网放行**（走 nginx 转发即可）。

```bash
export APP_DIR=/opt/zto-ai-assistant
export DOMAIN=ai.example.com           # 业务域名（nginx 上用，本服务不需要）
export ADMIN_DOMAIN=admin.example.com  # 管理域名，仅外网访问后台时需要
```

#### 1. 装 Docker

```bash
apt update && apt install -y git curl
curl -fsSL https://get.docker.com | sh -s -- --mirror Aliyun
systemctl enable --now docker
docker --version && docker compose version
```

`docker compose` 报不存在：`apt install -y docker-compose-plugin`。

#### 2. 拉代码

```bash
git clone https://github.com/liyong11/zhongtong-lenglian-ai-assistant.git "$APP_DIR"
cd "$APP_DIR"
```

#### 3. 写 `.env`

```bash
cp .env.example .env
chmod 600 .env
vi .env
```

**最少只改这几行**，其余留默认：

```bash
APP_PORT=8787
APP_BIND=127.0.0.1          # 同机 nginx → 回环；nginx 在别的机器 → 0.0.0.0

ADMIN_PORT=8788
ADMIN_BIND=127.0.0.1        # 保持回环最安全，公网不可达

PUBLIC_SCHEME=https         # 浏览器访问 https 就填 https（只填协议，不填域名）

ADMIN_NO_AUTH=1             # 先让后台能进（管理口仅内网时用），配好钉钉后改成 0
ADMIN_TOKEN=                # 不用钉钉又不想免鉴权时，填个随机串
```

**关于 `PUBLIC_SCHEME`**：这是唯一一个"看起来多余但必须配"的变量。

nginx 传的 `Host` 是 `ai.example.com`，**不带端口也不带协议**。但钉钉扫码要回一个绝对回调地址，`http://` 和 `https://` 差一个字母就报 `redirect_uri` 不匹配。所以后端必须知道协议。它只影响两件事：拼回调地址、Cookie 是否加 `Secure`，**不参与路由和限流**。

不填的后果：启动日志会打 `回调地址按 http 推导` 警告，扫码失败。

**关于钉钉凭据**：`DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET` / `DINGTALK_CORP_ID` 三项。

> **填了凭据 ≠ 强制钉钉登录。** 真正决定"要不要登录"的是 `ADMIN_NO_AUTH`：它是 `1` 时 `isAdmin()` 第一行就放行，钉钉校验根本不跑。所以两种配法：
>
> - 一次配齐：三个 `DINGTALK_*` 填全 + `ADMIN_NO_AUTH=0` → 直接走钉钉登录
> - 分两步（推荐，便于先验证扫码能不能通）：先 `ADMIN_NO_AUTH=1` + 填凭据，起服务确认扫码正常，再改成 `0`
>
> **不能反过来**：`ADMIN_NO_AUTH=0` 又缺凭据、`ADMIN_TOKEN` 也空 → 服务直接启动失败（启动守卫 `exit(1)`）。

#### 4. 启动

```bash
docker compose up -d --build
```

首次构建前端约 2~5 分钟。看状态：

```bash
docker compose ps                    # app 应为 healthy
docker compose logs -f app           # 启动横幅会回显所有生效参数
```

启动横幅长这样，**照着核对一遍就知道 `.env` 有没有被读到**：

```
  中通冷链 AI 智能助理 · 百炼代理已启动
  ─────────────────────────────────────────
  气泡地址 : http://localhost:8787/
  管理后台 : http://127.0.0.1:8788/admin（公共端口已屏蔽）
  嵌入脚本 : http://localhost:8787/embed.js
  接入模式 : 未配置（请到后台「模型设置」填写）
  Key 状态 : 未配置
  ─────────────────────────────────────────
  管理鉴权 : 已关闭（ADMIN_NO_AUTH=1，仅限内网可达）
  对外域名 : 未设置（按反代 Host / X-Forwarded-Host 动态推导，纯后端推荐这样）
  外部协议 : https（PUBLIC_SCHEME 强制）
  对话限流 : 每 IP 120 次 / 60 秒
  后台防爆破: 每 IP 10 次失败/分钟
  可信反代 : 127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16
  SSE 并发 : 上限 100，单条流最长 120 秒
  体积上限 : 请求体 8MB / 头像 2MB / 图片代理 8MB
  后台会话 : 登录态 168 小时
  管理监听 : 0.0.0.0:8788（公共端口已屏蔽后台路径）
  [提示] 容器内监听 0.0.0.0 属正常（docker-proxy 需要）。
  宿主机侧的绑定地址决定实际可达范围，用 docker port 或 ss -lntp 确认：
    期望只见 127.0.0.1:8788 或某个内网网卡 IP，不应是 0.0.0.0。
```

> **`接入模式 : 未配置` 是正常的。** 首次部署时 `config.json` 里的 `apiKey` 为空，`/api/ping` 的 `configured` 也是 `false`，去后台填完 Key 才会变。
> 如果显示 `占位符未替换`，说明 `config.json` 里还是 `你的智能体应用ID（可选）` 这类老模板内容 —— 别当已配置，一样去后台改。
>
> **`管理监听 : 0.0.0.0` 加上那两行 `[提示]` 也是正常的。** 容器内必须监听 `0.0.0.0`，否则 docker-proxy 转发不进来；真正的隔离在宿主机侧的 `ADMIN_BIND` 上。确认方式就是它提示的那条 `ss -lntp | grep 8788`。

#### 5. 本机验证

```bash
# 业务口：页面与接口正常
curl -s -o /dev/null -w 'GET /             -> %{http_code}\n' http://127.0.0.1:8787/
curl -s -o /dev/null -w 'GET /api/ping     -> %{http_code}\n' http://127.0.0.1:8787/api/ping

# 业务口访问后台路径：必须全 404（隔离生效）
curl -s -o /dev/null -w 'GET /admin        -> %{http_code}\n' http://127.0.0.1:8787/admin
curl -s -o /dev/null -w 'GET /api/admin/*  -> %{http_code}\n' http://127.0.0.1:8787/api/admin/settings

# 管理口：页面 200
curl -s -o /dev/null -w 'GET :8788/admin   -> %{http_code}\n' http://127.0.0.1:8788/admin

# 确认 8788 只绑在回环或某个具体内网网卡上（不应是 0.0.0.0:8788）
ss -lntp | grep 8788
```

**期望：业务口 `/admin` 全 404，管理口 200。** `ss` 的输出取决于 `ADMIN_BIND`：

| `ADMIN_BIND` | `ss -lntp` 应显示 | 含义 |
| --- | --- | --- |
| `127.0.0.1`（默认） | `127.0.0.1:8788` | 仅宿主机可达，同机 nginx 能转发 |
| 具体内网 IP，如 `10.4.146.63` | `10.4.146.63:8788` | 该内网网卡可达，内网其他机器能直连 |
| `0.0.0.0` | `0.0.0.0:8788` | **危险**，所有网卡可达，只在临时调试时用 |

出现 `0.0.0.0:8788` 而你没打算这样配，说明 `ADMIN_BIND` 没被 `.env` 读到（检查是否为空的 `${ADMIN_BIND:-127.0.0.1}` 兜底失败），或改完没用 `up -d`。

> 此时 `/api/ping` 里 `configured` 还是 `false` —— 正常，Key 要去后台填，见下一节。

---

### 配 nginx（双入口）

已有 HTTPS 网关就把下面两组规则搬过去。**只需要转发头，不需要为 SSE 改任何缓冲配置**（原因见下）。

**每个 `location` 转发三个头**：

```nginx
proxy_set_header Host              $host;                        # 域名 → 钉钉回调
proxy_set_header X-Real-IP         $remote_addr;                 # 真实IP → 限流分桶（必需）
proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;   # 链路回溯
```

> 这三个就够，**不需要 `X-Forwarded-Proto`**。协议由 `.env` 的 `PUBLIC_SCHEME` 指定，不用动模板。
> 哪天模板里加上了 `X-Forwarded-Proto`，把 `PUBLIC_SCHEME` 删掉即可，代码会自动优先用请求头。

**缺了会怎样**：

| 缺 | 后果 |
| --- | --- |
| `X-Real-IP` | 限流退化成按 nginx IP 计数，全公司共用一个桶，一人刷满全员 429 |
| `Host` | 钉钉回调推不出域名，日志报 `推导不出回调域名` |

#### SSE 流式回复：不用改 nginx

服务端已经在 `/api/chat/stream` 的响应里带了 `X-Accel-Buffering: no`，nginx 见到这个头会**对这一条响应自动禁用 `proxy_buffering`**，不需要你在 nginx 里写 `proxy_buffering off`。同时每 15 秒发一次 `: ping` 心跳（SSE 注释行，客户端忽略），足够撑过 nginx 默认 60s 的 `proxy_read_timeout`，也不怕中间网关的 60s 空闲断连。

**所以标准模板直接搬，一行缓冲/超时配置都不用加。** 如果你手上是能改的配置且想显式写出，加了也无害：

```nginx
location = /api/chat/stream {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Connection "";
    proxy_buffering off;        # 可选，服务端响应头已等效
    proxy_read_timeout 300s;    # 可选，15s 心跳已覆盖
}
```

完整配置：

```nginx
# ---------- 入口 A：公网，只放业务面 ----------
server {
    listen 443 ssl;
    server_name ai.example.com;
    client_max_body_size 10m;

    ssl_certificate     /etc/nginx/cert/ai.fullchain.pem;
    ssl_certificate_key /etc/nginx/cert/ai.privkey.pem;

    # 后台路径应用层已经 404，这几条是防御性冗余，加不加都安全。
    # 若你们模板不允许 deny 这类指令，直接删掉不影响隔离效果。
    location ^~ /admin      { return 404; }
    location ^~ /api/admin  { return 404; }
    location ^~ /api/auth   { return 404; }
    location ^~ /api/upload { return 404; }

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 120s;
    }
}

# ---------- 入口 B：内网，全量（含后台）----------
server {
    listen 443 ssl;
    server_name admin.example.com;

    ssl_certificate     /etc/nginx/cert/admin.fullchain.pem;
    ssl_certificate_key /etc/nginx/cert/admin.privkey.pem;

    # 只允许公司网段 / 办公出口 IP
    allow 10.0.0.0/8;
    allow 172.16.0.0/12;
    allow 192.168.0.0/16;
    # allow <公司公网出口IP>;
    deny all;

    location / {
        proxy_pass http://127.0.0.1:8788;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 120s;
    }
}
```

> 上面两个 `listen` 都写 `443`，靠 `server_name` 区分。如果你们的网关给管理线分了别的端口（比如 `8443`），照你们模板写即可，本服务不看端口。

```bash
ln -s /etc/nginx/sites-available/ai-assistant.conf /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
certbot --nginx -d "$DOMAIN" --redirect          # 业务域名
certbot certonly --nginx -d "$ADMIN_DOMAIN"      # 管理域名（走公网 DNS 时）
```

两个容易忽略的点：

- **反代在别的服务器上**（不是同机）：只要那台的 IP 落在 `10.x` / `172.16-31.x` / `192.168.x`，`TRUST_PROXY` 默认值就覆盖了，**不用改**。跨到云 SLB（`100.64.0.0/10`）之类才需要往 `.env` 追加。
- **办公网 NAT**：所有人共用出口 IP 会一起消耗同一个限流桶。把出口 IP 或整段内网填进 `CHAT_RATE_EXEMPT`，如 `CHAT_RATE_EXEMPT=1.2.3.4,10.0.0.0/8`（只跳过每 IP 计数，`SSE_MAX_CONCURRENT` 总量保护仍生效）。

验证：

```bash
curl -fsS "https://$DOMAIN/api/ping"
curl -s -o /dev/null -w 'public /admin -> %{http_code}\n' "https://$DOMAIN/admin"             # 期望 404
curl -s -o /dev/null -w 'admin  /admin -> %{http_code}\n' "https://$ADMIN_DOMAIN/admin"      # 期望 200

# 确认流式没被缓冲（应立刻回事件，而不是等整段结束）
curl -N -s "https://$DOMAIN/api/chat/stream" -H 'Content-Type: application/json' \
     -d '{"messages":[{"role":"user","content":"你好"}]}' | head -5
```

---

## 上线后配置（绝大部分在后台做）

**填 Key、形象、值班表、人员、常见问题、下载汇总 —— 全部在 `/admin` 里点，不用改文件。** 只有配钉钉凭据和 `ADMIN_NO_AUTH` 开关要动 `.env`。

打开 `https://你的管理域名/admin`（或内网直连、或宿主机上 `http://127.0.0.1:8788/admin`）：

- `ADMIN_NO_AUTH=1` → 直接进
- 配了 `ADMIN_TOKEN` → 输入令牌
- 配了钉钉 → 扫码（钉钉客户端内自动免登）

### 1. 填大模型 Key（必做）

**后台 →「模型设置」**，一次填三样：

| 字段 | 填什么 |
| --- | --- |
| 接入模式 | 用百炼智能体应用选「智能体」（推荐，支持云端多轮记忆 + 人设/知识库）；直调模型选「模型直调」 |
| 应用 ID / 模型名 | 智能体：百炼控制台的应用 ID；直调：如 `qwen-plus` |
| API Key | `sk-` 开头的百炼 Key |

保存后刷新页面，`/api/ping` 的 `configured` 会变成 `true`：

```bash
curl -s http://127.0.0.1:8787/api/ping
# {"success":true,"mode":"app","configured":true,...}
```

> **Key 存在 `data/config.json`，只在服务端，不下发前端。** 后台输入框是密码框，显示「已配置，留空保持不变」时留空保存即可，不会覆盖已有 Key。
>
> **不用手工编辑 `config.json`。** 首次部署时它是个空模板（`apiKey` 为空），`/api/ping` 的 `configured` 为 `false`、启动日志显示「未配置」，这都是正常初始状态，不是故障。去后台填完就变 `true`。
>
> 老版本模板里 `apiKey` 是 `sk-你的百炼APIKey` 这种占位符，系统同样会识别为「未配置」（日志显示 `Key 状态: 是占位符`）—— 直接拿占位符去调接口会 401，别把它当已配置。

### 2. 勾管理员

后台 →「人员设置」→ 勾选「管理员」并保存。

> ⚠️ **上线前必须做。** 配了钉钉但一个管理员都没勾选时，企业内所有登录用户都能进后台（这是为了首次引导）。勾完之后按钉钉 userId 精确匹配，改名或钉钉号填错都不影响。

### 3. 配钉钉登录（可选）

不用钉钉就跳过，用 `ADMIN_TOKEN` 或 `ADMIN_NO_AUTH=1`。

要配的话，四步。**注意：配凭据和开关鉴权是两件事，凭据填完不等于钉钉生效** —— 详见下面第 4 点后面的说明。

1. **钉钉开放平台** → 创建企业内部应用 → 拿 `AppKey`、`AppSecret`、企业 `CorpId`，填进 `.env` 三个 `DINGTALK_*`，然后 `docker compose up -d`。
2. **「登录与分享」→ 授权回调地址**填：
   ```
   https://你的业务域名/api/auth/dingtalk/callback
   ```
   服务端按 `Host` 自动推导同一个地址，`.env` 里不用再写一遍域名。
   > 回调必须填**业务域名**（8787 那条入口），因为 `/api/auth/dingtalk/callback` 在管理口上只有 `8788` 才响应。如果你的 nginx 把 `/api/auth/*` 也转发到了管理口，那填管理域名也行 —— 关键是这个地址要能真的到达 `8788`。
3. **「安全设置」→ 服务器出口 IP** 填服务器公网出口 IP（容器走宿主机 NAT）：
   ```bash
   curl -s ifconfig.me
   ```
   不填会报 `60020 访问ip不在白名单之中`。
4. **开通通讯录读取权限**并发布应用版本，否则扫码后拿不到用户信息。

**然后在 `.env` 里把 `ADMIN_NO_AUTH` 改成 `0`**，`docker compose up -d`。

> ⚠️ **这一步最容易漏。** `isAdmin()` 的第一行就是 `if (ADMIN_NO_AUTH) return true;` —— 只要它是 `1`，钉钉校验**根本不执行**，填了凭据也白填，后台还是不登录就进。
>
> 反过来说，**改 `0` 之前必须先填全三个 `DINGTALK_*`**。因为启动守卫的顺序是：开了管理口 + `ADMIN_NO_AUTH` 不是 1 + `ADMIN_TOKEN` 空 + 钉钉凭据不完整 → 直接 `exit(1)`。所以正确顺序是「先填凭据 → 起服务确认能扫码 → 再改 0」，反过来会让服务起不来。

改完之后：`ADMIN_TOKEN` 可以留空，后台只认钉钉。确认生效看启动横幅的 `管理鉴权` 那一行，应显示：

```
管理鉴权 : 钉钉登录已启用（管理员 N 人，其余钉钉用户禁止登录）
```

### ⚠️ `ADMIN_NO_AUTH=1` 会让 `ADMIN_TOKEN` 完全失效

这是最容易踩的坑，而且是**静默**的：`.env` 里明明写了 `ADMIN_TOKEN`，启动横幅却只显示

```
管理鉴权 : 已关闭（ADMIN_NO_AUTH=1，仅限内网可达）
```

原因在 `isAdmin()` 第一行：`if (ADMIN_NO_AUTH) return true;` —— 直接放行，后面的 `ADMIN_TOKEN` 比对代码根本走不到。

**实测**（`ADMIN_NO_AUTH=1` + `ADMIN_TOKEN=secret123`）：

| 请求 `/api/admin/settings` 时带的令牌 | 结果 |
| --- | --- |
| 不带 | `200` |
| 带错误令牌 | `200` |
| 带正确令牌 | `200` |

也就是说**三行全一样**，`ADMIN_TOKEN` 在这个组合下等于没配。想让它真正生效，`.env` 必须是：

```bash
ADMIN_NO_AUTH=0
ADMIN_TOKEN=你的随机串
```

然后 `docker compose up -d`。改完横幅应变为 `管理鉴权 : 令牌（ADMIN_TOKEN）`。

> 只有一种情况可以保留 `ADMIN_NO_AUTH=1`：管理口 `ADMIN_PORT` 只绑回环/内网，**网络层就打不到**。这时「免鉴权」是被网络边界兜住的。一旦管理口对外可达，这里就是敞开的——而且因为横幅不报错，你不会知道。

如果显示 `钉钉登录已启用（未配置管理员，登录后请到「人员设置」勾选）`，说明第 2 步还没做，先按上面勾管理员。

### 4. 其余配置

同样在后台点：机器人形象（名称/头像）、值班表、下载汇总、常见问题、人员。

- 要限制嵌入站点 → 填「允许嵌入域名」
- 要给嵌入加口令 → 设「嵌入口令」

所有后台改动都写进 `data/`，重启和重新构建都不丢。

### 5. 嵌入到第三方页面

在对方页面 `</body>` 前：

```html
<script src="https://ai.example.com/embed.js" data-title="小冷"></script>
```

设了嵌入口令则 `.../embed.js?token=口令`。对方站点有 CSP 时放行：

```text
script-src https://ai.example.com
frame-src  https://ai.example.com
```

HTTPS 页面只能嵌 HTTPS 地址，所以本服务必须走 HTTPS 反代。

### 6. 接入业务系统用户登录（跨域名场景）

默认对话接口匿名可调。要让只有已登录业务系统的用户才能对话，开启用户令牌认证：

**接鲸天系统（最简配置）**：

```bash
USER_AUTH=1
USER_AUTH_PROVIDER=ztocc
```

鲸天登录令牌存在 `localStorage.MICRO_APP_MAIN_TOKEN_KEY`（cookie 里的 `token` 优先）。服务端拿它 POST 到 `http://gateway.ll.ztosys.com/uas/user/queryDetailInfo`（内网明文），带 `authtoken` 和裸 `Authorization` 头（**没有 Bearer 前缀**）。

> ⚠️ **别用公网域名 `gateway.ztocc.com`**。服务器跑在业务内网，那个域名出不去（会 3 秒超时，日志里只看到 `校验异常 ... aborted`，网关上一条请求都没有），表现为「登录已失效 / 认证服务暂时不可用」。内网入口是 `gateway.ll.ztosys.com`，而且是 **http 不是 https**。用 `USER_AUTH_VERIFY_URL` 显式写就能绕开默认值；留空则走默认的内网 http 地址。

**判定方式**：网关对有效令牌返回 **HTTP 200**、无效令牌返回 **401/403**，服务端只看状态码。该接口业务体是加密的，明文请求会拿到空 body——这是正常的，**不影响身份判定**，不要因为 body 为空就当成令牌失效。

服务端把网关结果分成三类，**不会一律当「令牌无效」**：

| 网关响应 | 服务端处理 | 用户看到的提示 |
| --- | --- | --- |
| `200` | 放行，结果按 `USER_AUTH_CACHE_SEC` 缓存 | — |
| `401 / 403` | 判定令牌无效，**短缓存 10 秒**（防止无效令牌刷网关） | `登录已失效，请重新登录业务系统` |
| `5xx` | **不缓存**，如实报告上游故障 | `用户认证服务暂时不可用，请稍后再试` |
| 超时 / 连不上 | **不缓存**，恢复后立即可用 | `用户认证服务暂时不可用，请稍后再试` |

> 5xx 单独区分很重要：网关抖十几秒时，如果把它当成「令牌无效」并缓存，用户会被踢出去、被要求重新登录，而重新登录根本没用（令牌本来是对的），排查方向被彻底带偏。

宿主页面（jt.ztocc.com）只需加一行，embed.js 会自动读宿主 localStorage 的令牌并推给气泡 iframe（每 **3 秒**同步一次，覆盖续期与令牌恢复）：

```html
<script src="https://气泡域名/embed.js" data-title="小冷" data-auto-token></script>
```

`data-auto-token` 依次读取 `MICRO_APP_MAIN_TOKEN_KEY`、`APP_TOKEN_KEY`、`authorization` 三个 localStorage key。若宿主把令牌存在别的 key 里，用 `data-token-key` 显式声明，避免猜错：

```html
<script src="https://气泡域名/embed.js" data-title="小冷"
        data-auto-token data-token-key="MY_APP_TOKEN"></script>
```

> 兜底用的 `authorization` 可能是任意结构的 JSON，加 `data-token-key` 可以彻底规避「从看起来像的 key 里取到一串不是令牌的东西」这类误判。

若不希望自动读取，可去掉该属性，改为手动传：

```html
<script src="https://气泡域名/embed.js" data-title="小冷"></script>
<script>
  window.ZtoChatAuth.setToken(localStorage.getItem('MICRO_APP_MAIN_TOKEN_KEY'))
  // 用户登出时：window.ZtoChatAuth.clearToken()
</script>
```

#### 令牌投递机制（为什么不需要额外处理 iframe 重建）

跨域 iframe 里气泡读不到宿主的 localStorage，令牌只能靠 `postMessage` 送进去。这里有个容易踩的坑：**`postMessage` 没有缓冲**，iframe 还没加载完就推，消息直接消失，之后也不会重发——表现就是「第一次打开没认证，刷新一次好了」。

本项目的做法是**请求-应答握手**，不依赖单向推送的时序：

```
iframe 加载完成 / 用户点开气泡
        │  postMessage { source:'zto-ai-widget', type:'auth-request' }   ← 主动索要
        ▼
宿主 embed.js 收到请求 → 重新读一趟 localStorage → postMessage 令牌 → 标记「这一帧已同步」
        │
        ▼
iframe 收到令牌 → postMessage { type:'token-ack' } 回执 → 用令牌请求 /api/sidebar
```

要点：

- **`auth-request` 由 iframe 主动发起**，所以无论 iframe 是首次加载、被 SPA 路由销毁重建、还是原地 reload，都一定会重新握一次手。
- **`frameSynced` 与「令牌值」解耦**。原先只在令牌值变化时才补推，iframe 换了一帧但令牌没变就永远补不上；现在按帧记录，新帧一律重推。
- **重复执行 embed.js 不会复用旧闭包**。状态挂在 `window.__ztoAiAuthState`，二次执行时重新绑定当前 iframe，不再指向已被移除的旧 frame。
- 3 秒轮询仍在，但只用来看护令牌续期/登出，握手不依赖它。

所以宿主侧只要正确放置 `embed.js`，**不需要**在路由切换后手动调 `setToken`。若确实遇到特殊情况（例如宿主自己接管了 iframe），可以调 `window.ZtoChatAuth.resync()` 强制重推一次。

#### 备选：同域反代部署（本项目未采用，供参考）

若气泡没有独立域名、而是挂在宿主域名子路径（如 `jt.ztocc.com/ai/`）下，iframe 与宿主同源，气泡会直接读宿主 localStorage（`tryReadParentToken`），同样无需 `setToken`。

构建时指定子路径（**不带前导斜杠**，写 `/ai/` 会被 Git Bash 改写成 Windows 绝对路径）：

| 部署方式 | 怎么设 |
| --- | --- |
| 本地 / 手工 `pnpm build` | `VITE_BASE=ai pnpm build` |
| Docker Compose | `.env` 里加 `VITE_BASE=ai`，再 `docker compose build --no-cache && docker compose up -d` |
| 裸 `docker build` | `docker build --build-arg VITE_BASE=ai -t zto-ai-assistant .` |

> Docker 下**必须走 build arg**（已在 `Dockerfile` 与 `docker-compose.yml` 里声明）。直接改 `.env` 里其他变量不会触发前端重新构建 —— `VITE_BASE` 是构建期注入的，改完要 `--no-cache` 重建。

产物资源与 API 路径自动带上 `/ai/` 前缀。nginx 只需一段：

```nginx
location /ai/ {
    proxy_pass http://127.0.0.1:8787/;   # 末尾斜杠必须带：剥掉 /ai/ 前缀再转发
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    # SSE 无需额外配置：服务端已返回 X-Accel-Buffering: no + 15s 心跳
}
```

页面引入 `<script src="/ai/embed.js" data-title="小冷"></script>`，无需 `data-auto-token`。部署后验证 `/ai/api/ping` 返回 `authRequired:true`。

**接其他系统（通用模式）**，服务端配置（`$INSTALL_DIR/.env`，改完 `docker compose up -d`，不要用 `restart`）：

```bash
USER_AUTH=1
USER_AUTH_VERIFY_URL=https://订单系统域名/api/user/verify
USER_AUTH_TIMEOUT_MS=3000
USER_AUTH_CACHE_SEC=300
```

业务系统的校验接口约定：`GET <URL>?token=<令牌>`，同时带 `Authorization: Bearer <令牌>`。HTTP 2xx 视为有效；返回 JSON 里 `valid:false`、`success:false`，或 `code` 为非 0 且非 200 的数字，视为无效。无严格要求返回结构，`200` 空响应也算通过。

**宿主页面**（业务系统页面，登录成功后调用一次；令牌刷新时再调一次）：

```html
<script src="https://ai.example.com/embed.js" data-title="小冷"></script>
<script>
  // 把当前登录用户的令牌交给气泡，只走 postMessage，不写 localStorage
  window.ZtoChatAuth.setToken('<当前用户的登录令牌>')
  // 用户登出时：window.ZtoChatAuth.clearToken()
</script>
```

开启 `USER_AUTH` 后：

- 未收到令牌时气泡输入框禁用并提示先登录；直接打 `/api/chat`、`/api/chat/stream` 一律 401。`/api/ping` 保持匿名，仅用于前端探测连接状态。
- **`GET /api/sidebar` 例外：未登录也返回 200，但只下发 `brand`（机器人名称/头像/悬浮按钮图），值班表、下载链接、FAQ、人员名单一律不给**，响应体带 `authed:false` 以示降级。机器人外观不含任何业务信息，若连它一起 401，气泡端会静默放弃、回落到代码兜底值（名「小冷」、头像「AI」），表现为「后台改完形象不生效」且前后端都不报错。
- 只拿到气泡静态页面（`/widget`）而没有令牌时，页面可见但无法对话、拉不到业务数据——这正是防「从 F12 抄走域名直接访问」的边界。
- 令牌只存在 iframe 内存，页面刷新后需宿主重新调用 `setToken`。
- 校验接口不可达或超时一律不放行（fail-closed）；恢复后自动可用。成功结果按令牌缓存 `USER_AUTH_CACHE_SEC` 秒，避免每条 SSE 都打业务系统接口。
- 不配 `USER_AUTH` 时行为完全不变，适合本地/内网调试。

> ⚠️ **管理后台例外**：`GET /api/sidebar` 对**持管理凭据**（`X-Admin-Token` 或钉钉会话）的请求放行，不受 `USER_AUTH` 约束。这是必须的——后台页面拿不到业务系统令牌，若一并拦截则后台读不到配置（空数据），而 `POST /api/sidebar` 走的是管理鉴权、能够通过，于是「看不到数据却能保存」，管理员点一下「保存」就把值班表/下载/FAQ/人员全部清空。**注意 `ADMIN_NO_AUTH=1` 不构成管理凭据**，否则开它等于把 `USER_AUTH` 一起关掉。
>
> 开启认证前请先备份：`cp data/sidebar.json data/sidebar.json.bak.$(date +%F)`

---

## 日常运维

### 更新与回滚

用脚本的话就一条命令，它会自己备份 `--reset`、更新代码、判断要不要重建镜像：

```bash
sudo ./deploy.sh          # 有更新就重建；代码没变就只重启容器
```

手工更新：

```bash
cd /opt/zto-ai-assistant

# 先备份（data 和 .env 都含密钥）
tar czf "backup-$(date +%F-%H%M).tgz" data .env

git pull
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:8787/api/ping
```

回滚：

```bash
git log --oneline -5
git checkout <上一个提交号>
docker compose up -d --build
```

`data/` 不在 git 里，更新和回滚都不会动配置。旧镜像可清：`docker image prune -f`。

**升级后复查隔离**（防止新版本把后台路径漏回业务口）：

```bash
curl -s -o /dev/null -w 'biz /admin   -> %{http_code}\n' http://127.0.0.1:8787/admin   # 期望 404
curl -s -o /dev/null -w 'admin /admin -> %{http_code}\n' http://127.0.0.1:8788/admin   # 期望 200
ss -lntp | grep 8788                                                                   # 见上表，不应是 0.0.0.0
```

### 改配置的三条生效规则（最容易踩）

| 改了什么 | 用什么命令 | 为什么 |
| --- | --- | --- |
| `.env`（端口 / 令牌 / 钉钉 / 限流 / `PUBLIC_SCHEME`） | `docker compose up -d` | 环境变量在**容器创建时**注入，`restart` 不重读 |
| 后台里的配置（Key / 形象 / 值班表 / 人员） | 不用重启 | 直接写 `data/`，进程每次读文件 |
| `NODE_IMAGE` / `NPM_REGISTRY`（换镜像源） | `docker compose build --no-cache && docker compose up -d` | 是 build arg，命中缓存不生效 |

用脚本的话，`sudo ./deploy.sh --config-only` 等价于第一行的 `up -d --force-recreate`，且**不会改动 `.env` 内容** —— 它读的就是你手改的那份。

### 备份、恢复、迁移

备份（含 API Key，注意保管）：

```bash
cd /opt/zto-ai-assistant
tar czf "backup-$(date +%F-%H%M).tgz" data .env
```

恢复到新机器：装 Docker → 拉代码 → 解开备份到 `$APP_DIR` → `chown -R 1000:1000 data` → `docker compose up -d --build`。

从旧服务器迁移，只拷三样到 `data/`（旧部署路径可能是 `/opt/aitalk/bailian-proxy`）：

```bash
scp root@旧服务器:<旧部署目录>/config.json  data/
scp root@旧服务器:<旧部署目录>/sidebar.json data/
scp -r root@旧服务器:<旧部署目录>/uploads   data/
chown -R 1000:1000 data
docker compose up -d
```

迁移后要更新：钉钉回调地址、服务器出口 IP 白名单、DNS。

### 故障排查

| 现象 | 原因与处理 |
| --- | --- |
| 打不开域名 | DNS 没指过来、80/443 没放行、nginx 没起。先 `dig +short 域名` 和 `nginx -t` |
| 访问 502 | `docker compose ps` 看是否 healthy，`docker compose logs --tail 100 app` |
| 拉镜像超时 | 已默认用 DaoCloud 国内镜像；仍失败就改 `.env` 的 `NODE_IMAGE` 或配 Docker 加速 |
| 起不来，日志 `EACCES /data` | `chown -R 1000:1000 data` 后 `docker compose restart app` |
| `/api/ping` 的 `configured` 为 false | 后台没填 Key，或填的还是模板占位符（启动日志会写 `Key 状态: 是占位符`）。去「模型设置」重填真实 Key |
| 对话报 401 / 鉴权失败 | Key 错了或过期；或 appId/model 与 Key 不匹配 |
| 后台没登录就进去了 | `ADMIN_NO_AUTH=1`，`isAdmin()` 直接短路放行。这是配置出来的行为，但要确保管理口只有内网能到 |
| 钉钉凭据填了但后台还是不登录就进 | `ADMIN_NO_AUTH` 还是 `1`。它会让 `isAdmin()` 第一行返回 `true`，钉钉校验完全不执行。改成 `0` + `up -d` |
| 服务起不来，日志 `[启动失败] 已开启管理端口（ADMIN_PORT），但没有 ADMIN_TOKEN 或钉钉凭据` | 开了 `ADMIN_PORT`，但 `ADMIN_NO_AUTH` 不是 `1`、`ADMIN_TOKEN` 空、钉钉三个凭据也没填全。三选一：显式 `ADMIN_NO_AUTH=1`（仅内网可用）/ 填 `ADMIN_TOKEN` / 填全三个 `DINGTALK_*` |
| 扫码报 `redirect_uri` 不匹配 | ① **协议错**：`.env` 加 `PUBLIC_SCHEME=https` 后 `up -d`（日志有 `回调地址按 http 推导`）；② **域名错**：nginx 没传 `Host`（日志有 `推导不出回调域名`），设 `PUBLIC_ORIGIN` 兜底 |
| 钉钉报 `60020` | 钉钉后台「服务器出口 IP」没加宿主机公网 IP |
| 扫码后没反应 | 检查 `DINGTALK_CORP_ID`、应用权限、应用是否已发布 |
| 回答不逐字输出、一次性冒出来 | 服务端已带 `X-Accel-Buffering: no` 且每 15s 发心跳，正常情况下不需要改 nginx。仍被缓冲的话按顺序查：① 前面是否还有一层代理（CDN / WAF / 云 SLB）在缓冲，这类设备常不认 `X-Accel-Buffering`；② 中间设备把空闲超时压到了 15s 以下（心跳都撑不住）；③ 确认打的是 `/api/chat/stream` 而不是 `/api/chat`（后者本来就是一次性返回） |
| 上传头像失败 | `chown -R 1000:1000 data` |
| 全员被 429 | ① nginx 没传 `X-Real-IP`（最常见）；② 反代不在 `TRUST_PROXY` 网段；③ 办公网 NAT 共用出口 IP → 填 `CHAT_RATE_EXEMPT` |
| 8787 被占用 | `.env` 改 `APP_PORT`，如 `8790`，再 `up -d` |
| 配置改坏了 | 服务会留 `data/config.json.corrupt-时间戳` 备份，从备份恢复或重填 |

常用命令：

```bash
docker compose ps
docker compose logs -f app
docker compose restart app     # 改 data/ 里的文件后用
docker compose up -d           # 改 .env 后用
docker compose down            # 停止（data 不受影响）
```

### 不想用 Docker

`git show bb8860f:README.md` 里有 systemd + nginx 的裸机方案（需要 Node 20+、nginx、certbot，功能一致，步骤更多）。注意那个提交在远端历史里，本地仓库若是 tarball 解包则没有 `.git`，拉不到这个对象。

## 配置参考

日常不用碰这些文件，后台点一点就改完了。这一节是给需要手工干预时查的。

`data/config.json`（Docker 部署实际路径；模板见 `bailian-proxy/config.example.json`。`data/` 已被 .gitignore 忽略，**严禁提交**）：

| 字段 | 说明 |
| --- | --- |
| `apiKey` | 百炼 API Key。**后台「模型设置」填，不用手工改这里** |
| `appId` | 智能体应用 ID（推荐，支持云端多轮记忆与人设/知识库） |
| `model` | 模型直调名称（如 `qwen-plus`），与 `appId` 二选一 |
| `systemPrompt` | 模型直调模式的系统提示词 |
| `adminUsers` | 钉钉 userId 白名单数组；留空表示企业内所有登录用户均可进后台 |
| `allowedDomains` | 允许 iframe 嵌入本组件的站点域名（空格/逗号分隔）；留空不限制。配置后通过 CSP `frame-ancestors` 生效，白名单外站点 iframe 本页会被浏览器拒绝渲染 |
| `embedToken` | 嵌入口令；设置后 `/embed.js` 必须带 `?token=` 才下发。它只防「别人抄走 script 地址」，**不防直接调 `/api/chat`** |

钉钉登录凭据不放在这里，用 `.env` 的 `DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET` / `DINGTALK_CORP_ID`（见「上线后配置 → 配钉钉登录」）。旧部署写在 `config.json` 的同名字段仍兼容，且优先级高于环境变量。

### 管理后台钉钉登录

登录流程移植自 `houpe-auth` 中央认证服务（`bailian-proxy/dingtalk.js`）：

- **PC 浏览器**：后台展示「使用钉钉登录」→ 跳转钉钉扫码 → 回调 `GET /api/auth/dingtalk/callback` 换取用户信息 → 写入会话（`sessions.json`，7 天有效，重启不掉登录）
- **钉钉客户端内**：自动加载钉钉 JSAPI 免登（`POST /api/auth/dingtalk/auto`），无需扫码
- 鉴权优先级：`ADMIN_NO_AUTH=1` 时**直接放行，后续全部跳过**；否则 `X-Admin-Token` 请求头与登录会话任一通过即可；**配置了钉钉凭据后，非白名单钉钉用户会被拒绝**。三者都没有且 `ADMIN_NO_AUTH` 不是 `1` 时，开了管理口的服务会**拒绝启动**（单端口模式下才允许后台开放，仅限本地调试）
- 退出登录：后台侧栏底部「退出」，调 `POST /api/auth/logout`

**上线前必须在钉钉开放平台登记回调地址**（应用开发 → 登录与分享 → 授权回调地址）：

```
https://你的域名/api/auth/dingtalk/callback
```

回调地址由服务端按请求来源自动推导（读取 `Host` / `X-Forwarded-Host`，协议由 `PUBLIC_SCHEME` 指定），**不需要配域名**。只有反代不透传 `Host` 时才用 `PUBLIC_ORIGIN` 手动固定。本地开发时 localhost 未登记回调，扫码会提示 redirect_uri 错误，属预期；可在钉钉后台临时添加内网穿透地址调试。

**同时检查应用的服务器出口 IP 白名单**（应用开发 → 安全设置 → 服务器出口IP）：钉钉企业内部应用的 topapi（免登、unionId 换姓名）有 IP 白名单限制，部署服务器的公网出口 IP 必须加入，否则报 `60020 访问ip不在白名单之中`。

其余运行时配置（值班表、人员、FAQ、机器人形象等）存于 `sidebar.json`，全部通过管理后台维护，无需手工编辑：Docker 部署实际文件是 `data/sidebar.json`（容器内 `/data/sidebar.json`），旧部署在 `bailian-proxy/sidebar.json`。

### 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 业务口：气泡、embed.js、对话接口。容器内写死 `8787`，改宿主机映射用 `APP_PORT` |
| `ADMIN_PORT` | `8788` | 管理口。留空或 `0` = 单端口模式（后台与业务同口，仅建议本地调试） |
| `ADMIN_TOKEN` | 空 | 过渡用后台令牌。钉钉配好后不需要。**注意：开了管理口但 token 和钉钉凭据都为空、且 `ADMIN_NO_AUTH` 不是 1 时，服务会直接启动失败**（不是「后台开放」） |
| `ADMIN_NO_AUTH` | `0` | `1` = 后台不做任何鉴权。仅限管理口只在内网可达时使用 |
| `DATA_DIR` | `server.js` 所在目录 | 运行时数据目录（config/sidebar/sessions/uploads）；Docker 固定 `/data` |
| `PUBLIC_ORIGIN` | 空 | **选填**。纯后端不需要域名，按 nginx 传的 `Host` / `X-Forwarded-Host` 自动推导；仅在反代不透传 `Host` 时手动固定 |
| `PUBLIC_SCHEME` | 空 | **入口是 HTTPS 时填 `https`**。只填协议不填域名，用于拼钉钉回调绝对地址与决定 Cookie 是否加 `Secure`。nginx 标准模板不传 `X-Forwarded-Proto` 时，这是协议的唯一来源，不填会导致钉钉 `redirect_uri` 不匹配 |
| `DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET` / `DINGTALK_CORP_ID` | 空 | 钉钉凭据；`config.json` 对应字段非空时以 `config.json` 为准 |
| `CHAT_RATE_WINDOW` | `60` | 对话限流窗口（秒） |
| `CHAT_RATE_LIMIT` | `120` | 每窗口每 IP 请求上限，`0` 关闭 |
| `CHAT_RATE_EXEMPT` | 空 | 限流豁免的 IP / CIDR（逗号分隔），用于办公网 NAT 共用出口 IP 场景；豁免只跳过每 IP 计数，`SSE_MAX_CONCURRENT` 仍然生效 |
| `ADMIN_LOGIN_RATE_LIMIT` | `10` | 每 IP 每分钟后台鉴权失败上限，防暴力破解，`0` 关闭 |
| `SSE_MAX_CONCURRENT` | `100` | 全局 SSE 流并发上限，超出返回 429「咨询人数较多」；2核4G 机器可调到 50~100。`.env` 未填时程序内置兜底是 50，`.env.example` 与 compose 都写 100 |
| `ACCESS_LOG` | 开启 | 设为 `0` 关闭访问日志 |
| `ACCESS_LOG_SKIP_PING` | `1` | `/api/ping` 健康检查不记日志，避免刷屏；设 `0` 则记录 |
| `SSE_TIMEOUT_SEC` | `120` | 单条流的生命周期上限（秒），超时强制断开 |
| `MAX_BODY_MB` | `8` | JSON 请求体上限（MB） |
| `MAX_UPLOAD_MB` | `2` | 后台上传头像/图标的单文件上限（MB） |
| `MAX_IMAGE_MB` | `8` | 图片代理 `/api/imgproxy` 单张上限（MB） |
| `ADMIN_SESSION_TTL_HOURS` | `168` | 后台登录态有效期（小时），默认 7 天 |
| `TRUST_PROXY` | 本机 + RFC1918 | 可信反代网段，见上文说明 |
| `USER_AUTH` | `0` | `1` = 对话接口要求业务系统登录令牌。开启后 `/api/chat`、`/api/chat/stream`、`/api/sidebar` 都需令牌，`/api/ping` 保持匿名。详见[接入业务系统用户登录](#6-接入业务系统用户登录跨域名场景) |
| `USER_AUTH_PROVIDER` | 空 | 预设协议。填 `ztocc` 接鲸天网关（校验地址可留空，走内置内网 `gateway.ll.ztosys.com`） |
| `USER_AUTH_VERIFY_URL` | 空 | 令牌校验接口。留空时 `ztocc` 走内置内网地址 `http://gateway.ll.ztosys.com/...`。`USER_AUTH=1` 且 `USER_AUTH_PROVIDER` 不是 `ztocc` 时此项必须填，否则**服务拒绝启动** |
| `USER_AUTH_QUERY_PARAM` | `token` | 通用模式：令牌的查询参数名 |
| `USER_AUTH_TIMEOUT_MS` | `3000` | 校验接口超时（毫秒）。超时按失败处理（fail-closed） |
| `USER_AUTH_CACHE_SEC` | `300` | 令牌校验结果缓存秒数，`0` = 不缓存。避免每条 SSE 都打业务系统接口。⚠️ 缓存只按「成功/失败」布尔值写，**不区分「令牌真的无效」与「网关 5xx 抖动」**——网关返 502 时该令牌会被判无效并锁 5 分钟，期间网关已恢复也仍 401。首次上线观察期建议设 `0` |

> 以上参数全部可在 `.env` 调整，改完 `docker compose up -d` 生效，**不需要改代码、不需要重新 build**。

> ⚠️ **前提是 `docker-compose.yml` 的 `environment:` 里已经有这一项。** 本项目用的是**显式变量清单**（不是 `env_file`），compose 只把清单里列出的变量注入容器。`.env` 里写了、清单里没有 → **静默丢弃，容器里读不到，且日志无任何报错**。
>
> 历史上就踩过这个坑：`USER_AUTH` 系列最初只加进了 `server.js` 和 `.env.example`，没同步到 compose，结果 `.env` 里设 `USER_AUTH=1` 后 `/api/ping` 的 `authRequired` 永远是 `false`，认证形同未开。现已补齐。
>
> **自查命令**（改完任何新变量都建议跑一遍）：
>
> ```bash
> docker compose exec app env | grep USER_AUTH
> # 有输出 → 变量已进容器
> # 无输出 → 去 docker-compose.yml 的 environment: 补一行
> ```
>
> 或者看 `/api/ping`：`USER_AUTH=1` 生效时 `"authRequired":true`。

## 安全说明

- API Key 只存服务端，管理接口对 Key 只写不读
- **后台路径与业务端口做路由层隔离**：开启管理口后，业务口上的 `/admin`、`/login`、`/api/admin/*`、`/api/auth/*`、`/api/upload`、`POST /api/sidebar` 直接返回 404，不依赖鉴权是否配错
- 后台页面（`/admin`、`/login`）强制 `Content-Security-Policy: frame-ancestors 'none'` + `X-Frame-Options: DENY`，防点击劫持；气泡页按 `allowedDomains` 白名单放宽
- 会话 Cookie `zto_admin_sess`：`HttpOnly` + `SameSite=Lax`，HTTPS 入口下自动加 `Secure`
  > `Secure` 的判定：`PUBLIC_SCHEME=https` 且请求不是来自回环/私有网段（`10/8`、`172.16/12`、`192.168/16`、`169.254/16`、`fe80::/10`）。Docker 部署下容器看到的来源是网桥地址（如 `172.19.0.1`），代码已把私有网段视为「直连」而不加 `Secure` —— 否则内网 http 页面访问后台会因为 Cookie 被浏览器丢弃，表现为「扫码成功但立刻掉登录」
- 图片代理 `/api/imgproxy` 拒绝内网/本机/云 metadata 地址（含 `100.64.0.0/10`），手动校验每一跳重定向，只接受 `image/*` 且限制 8MB；按主机名判断，防不住恶意域名解析到内网 IP 的绕过，严格场景请在反向代理层封掉该接口
- 配置写入为原子写（临时文件 + rename），损坏时自动备份为 `*.corrupt-时间戳` 并按空配置运行

### 已知的开放面（按设计如此，需自行在网络层兜底）

| 面 | 现状 | 兜底手段 |
| --- | --- | --- |
| `POST /api/chat`、`POST /api/chat/stream` | 默认匿名可调，不校验 `Origin` / `Referer`，不返回 CORS 头。任何能访问到业务口的人都能消耗百炼额度 | `CHAT_RATE_LIMIT` + `SSE_MAX_CONCURRENT` 限速；要按用户拦人，配 `USER_AUTH=1` 接业务系统登录令牌（见「6. 接入业务系统用户登录」），或在 nginx 做 `Referer` 白名单 / 统一网关鉴权 |
| `GET /api/sidebar` | 默认匿名可读值班表/下载链接/FAQ | 开启 `USER_AUTH` 后业务数据要求令牌；未登录只返回 `brand`（机器人外观），值班表/下载/FAQ/人员 401 拒绝 |
| `GET /api/sidebar` | 公开可读。**未授权访客也能拿到 `staff` 里的姓名和钉钉号**（仅隐去 `isAdmin` / `userId`），用于气泡里点击唤起钉钉单聊 | 这是功能所需，无法关。介意的话不要把敏感岗位人员写进「人员设置」 |
| `GET /uploads/*` | 公开可读。上传的头像/图标任何人拿到 URL 都能看 | 只放公开素材，别传内部截图 |
| `ADMIN_NO_AUTH=1` | 后台完全不鉴权，`isAdmin()` 第一行就短路返回 `true` | 必须配合 `ADMIN_BIND=127.0.0.1` 或内网 nginx 使用 |
| 一个管理员都没勾选 | 钉钉登录下**企业内所有用户都能进后台**（首次引导的兜底逻辑） | **上线后第一件事就是勾管理员**，见「2. 勾管理员」 |

## 运维注意事项

### 访问日志

每条请求输出一行，格式固定、便于 `grep` / `awk` 切分：

```
[access] 10.20.30.40 biz:8787 https://ai.corp.com POST /api/chat/stream 200 1240ms
         └─真实客户端IP  └口:端口  └协议://域名            └方法 └路径         └状态 └耗时
```

- **域名和协议只作记录，不参与任何判断。** 路由按 PATH、鉴权按会话、限流按 IP，都不看域名。唯一用到域名的地方是钉钉回调地址推导。
- **`biz:` / `admin:` / `single:` 标出请求落在哪个端口**（分端口部署时业务口 8787、管理口 8788；单端口模式下只有 `single:`）。排查「后台被业务口访问」这类问题时一眼可见。
- 健康检查 `/api/ping` 默认不记（`ACCESS_LOG_SKIP_PING=1`），否则每次探活都会刷一行。
- 整个日志关掉：`ACCESS_LOG=0`。

**关于反代传头**：nginx 侧只需传 `Host`、`X-Real-IP`、`X-Forwarded-For` 三个头。`X-Real-IP` 用于限流分桶 —— 它由 nginx 用 `$remote_addr` 单值覆盖写入，比追加语义的 `X-Forwarded-For` 更可靠（后者客户端自带的前缀会被原样保留）。协议不走请求头，由 `.env` 的 `PUBLIC_SCHEME` 指定。

### 其他

- **回答混入模型规划叙述（“我需要先检索知识库…”）**：智能体应用的模型会把内部规划直接写进 `output.text`，与真回答同流推送；百炼控制台调试时会折叠这段，API 对接不会，所以「后台看干净、对接显脏」。代理已按 `thoughts` 数量增加的边界（检索/工具执行完成）把边界前的叙述实时转入「深度思考」面板，正文只保留边界后的内容。**残留限制**：最后一步检索完成后，模型仍可能在回答内部夹带叙述（如“检索到了…”“我需要原样输出。”），此段与真回答之间无任何结构信号，代理无法可靠切分——根治需在百炼后台「人设与回复指令」中加约束：`回复中禁止出现任何关于你的思考、检索或工具调用过程的描述（如"我需要""让我先""检索到了""根据规则"等），直接输出面向用户的最终答案。`
- **应用侧提示词导致的回答质量问题**（如只纠正名称不给答案）：由百炼后台应用编排决定，对接层不介入；同一问题模型可能走“检索”也可能走“仅纠正”，属模型波动，可在指令中明确“涉及下载/链接类问题必须先检索知识库”。

## 目录结构

```
bailian-proxy/     Node 代理（API 转发、静态托管、管理接口）
  server.js          主进程：路由、鉴权、限流、SSE、静态托管
  dingtalk.js        钉钉扫码 / 免登（移植自 houpe-auth）
  config.example.json
src/               Vue 前端（ChatWidget 气泡 / AdminView 后台 / 纯函数与单测）
public/            embed.js 嵌入脚本
docs/              EMBEDDING.md 嵌入说明、prototype/ 早期静态原型（仅存档）
dist/              构建产物（git 忽略）
Dockerfile         多阶段构建：Vite 打包 + Node 运行
docker-compose.yml 单容器 app，映射 8787 与 8788 两个口
deploy.sh          一键部署脚本（可放在任意目录，不属于运行时代码）
.env.example       端口、监听地址、鉴权、限流、镜像源模板
data/              运行时数据（git 忽略，容器挂到 /data）
```

## 测试

```bash
pnpm test   # node --test，覆盖 SSE 解析、消息渲染、值班表文本解析
```
