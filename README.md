# 中通冷链 AI 智能助理

内嵌到第三方页面的 AI 对话气泡 + 管理后台。Node.js 代理保护百炼 API Key，Vue 前端构建产物由代理直接托管。

## 功能

- **对话气泡**：右下角悬浮、可按住拖动换位（松手即停不吸附、按站点记忆位置），SSE 流式回复，可最小化/最大化/嵌入第三方页面（见 `docs/EMBEDDING.md`）
- **管理后台**（`/admin`）：模型接入、机器人形象（名称/头像）、值班表、人员设置（钉钉号）、下载汇总、常见问题
- **钉钉唤起**：为值班人员配置钉钉号后，聊天窗口中点击姓名直接拉起钉钉单聊（`dingtalk://dingtalkclient/action/sendmsg?dingtalk_id=…`，钉钉号在钉钉客户端「我的 → 我的信息」查看）
- **今日值班**：按精确日期优先、星期兜底展示当日技术支持人员；移动端在对话区顶部展示
- **后台管理员**：管理后台「人员设置」中勾选「管理员」的钉钉用户才能登录后台；首次登录时自动记录其钉钉 userId，之后按 userId 精确匹配（改名/钉钉号填错不影响）。一个管理员都没勾选时全员可登录，便于首次引导

## 快速开始

```bash
pnpm install        # 安装依赖
pnpm build          # 构建前端到 dist/（改完前端必须重新构建）
pnpm start          # 启动代理，默认端口 8787（PORT 环境变量可覆盖）
```

- 气泡地址：http://localhost:8787/
- 管理后台：http://localhost:8787/admin
- 嵌入脚本：http://localhost:8787/embed.js

开发模式：`pnpm dev`（Vite 5173，`/api` 自动代理到 8787，需同时跑 `pnpm dev:server`）。

## 部署（Docker，双端口隔离）

**核心设计：业务面与管理面分端口，管理面从网络层隔离。**

一个 app 容器同时监听两个端口：

| 端口 | 承载 | 建议暴露范围 |
| --- | --- | --- |
| `8787`（业务口） | 气泡页 `/`、`/embed.js`、`/api/chat/stream`、`/api/ping`、`/api/sidebar`(GET)、`/uploads/*` | 公网 |
| `8788`（管理口） | `/admin`、`/login`、`/api/admin/*`、`/api/auth/*`、`/api/upload`、`/api/sidebar`(POST) | **仅内网 / 只绑宿主回环** |

```
访客 → 443 HTTPS（公网域名）→ app:8787（气泡、embed.js、对话）
管理员 → 8443 HTTPS（内网域名）→ app:8788（后台、登录、配置）
                                    └→ /data（config、sidebar、sessions、uploads）
```

关键行为：

- **管理口开启后，业务口访问 `/admin`、`/api/admin/*`、`/api/auth/*` 一律返回 404**，不是靠应用鉴权兜底，而是路由层直接不给。
- 管理口默认绑 `127.0.0.1`，只有宿主机上的反代能转发进来，**公网扫描器打不到 8788**。
- 两份数据共用一个 `data/` 卷，不会出现配置分裂。
- 只配 `ADMIN_TOKEN` 或只配钉钉、管理口开启时缺鉴权，**服务会直接启动失败并提示**，防止裸奔。

> 钉钉扫码回调要求 HTTPS 域名，且回调走**管理员浏览器**（不是服务器出网），所以管理口需让管理员能访问。若管理员不出内网，直接用 `ADMIN_TOKEN`，不启用钉钉；若要在外网登录后台，则管理口也要有公网可达的 HTTPS 域名。

### 一键脚本（推荐）

不想手工敲下面十几步，直接用仓库根目录的 `deploy.sh`：

```bash
curl -fsSL https://raw.githubusercontent.com/liyong11/zhongtong-lenglian-ai-assistant/main/deploy.sh -o deploy.sh
chmod +x deploy.sh
vi deploy.sh      # 只改顶部 INSTALL_DIR / APP_BIND 等几个变量
sudo ./deploy.sh
```

| 命令 | 用途 |
| --- | --- |
| `sudo ./deploy.sh` | 首次部署；已部署则更新代码 + 重建 |
| `sudo ./deploy.sh --config-only` | 只重建容器，**改完 `.env` 用这个** |
| `sudo ./deploy.sh --upgrade` | 拉最新代码 + 重建镜像 + 重启 |
| `sudo ./deploy.sh --reset` | 删容器和镜像后全量重建（`data/` 保留） |

脚本包含：拉代码（git 失败自动回落 tarball）、生成 `.env`（600 权限）、自动 `chown 1000:1000 data`、构建前拦住必然启动失败的鉴权组合、健康检查、端口隔离自检。

**所有可调参数都在 `.env` 里，改完 `docker compose up -d` 就行，不用改代码、不用重新 build。**

### 0. 准备清单

- 一台 Linux 服务器（Ubuntu 22.04/24.04，2 核 4G 起），能 SSH 登录
- 业务域名（如 `ai.example.com`）；需要外网访问后台时再准备管理域名（如 `admin.example.com`）
- 钉钉企业内部应用的 `AppKey` / `AppSecret` / 企业 `CorpId`（可选，纯内网用 token 即可）
- 百炼 `apiKey`，以及智能体应用 `appId`（或模型名 `model`）
- 安全组/防火墙放行 `22`、`80`、`443`；**`8787` 与 `8788` 都不对公网放行**，只给本机反代用

下面命令默认以 `root` 执行；用普通用户时自行加 `sudo`。先设变量：

```bash
export APP_DIR=/opt/ai-assistant
export DOMAIN=ai.example.com           # 业务域名
export ADMIN_DOMAIN=admin.example.com  # 管理域名（仅外网访问后台时需要）
```

### 1. 安装 Docker

```bash
apt update
apt install -y git curl
curl -fsSL https://get.docker.com | sh -s -- --mirror Aliyun
systemctl enable --now docker
docker --version
docker compose version
```

两条版本命令都有输出即可。`docker compose` 报不存在时：`apt install -y docker-compose-plugin`。

### 2. 拉代码

```bash
git clone https://github.com/liyong11/zhongtong-lenglian-ai-assistant.git "$APP_DIR"
cd "$APP_DIR"
```

目录已存在时改成 `cd "$APP_DIR" && git pull`。

### 3. 配置 .env

```bash
cp .env.example .env
vi .env
```

按实际填写：

```dotenv
# 业务口
APP_PORT=8787
APP_BIND=127.0.0.1                 # 只给本机反代；直接 HTTP 调试时可临时 0.0.0.0

# 管理口（双端口隔离的关键）
ADMIN_PORT=8788
ADMIN_BIND=127.0.0.1               # 只绑宿主回环，公网不可达；内网其他机器要直连改成具体内网网卡 IP

# 对外域名：不用填。本服务是纯后端，域名由前面的 nginx 决定，
# 需要域名的地方（如钉钉回调）会按 nginx 传的 Host / X-Forwarded-Host 自动推导
PUBLIC_ORIGIN=

# 外部访问协议：入口是 https 就填 https（只填协议，不填域名）。
# nginx 标准模板只传 Host/X-Real-IP/X-Forwarded-For，不带协议信息，
# 不填这一行钉钉回调会按 http 推导，报 redirect_uri 不匹配
PUBLIC_SCHEME=https

# 免鉴权：1 = 打开 /admin 直接进，进后台自行配置（仅限管理口只在内网可达时使用）
ADMIN_NO_AUTH=1

# 过渡用：钉钉还没配好时用令牌进后台；钉钉登录生效后可留空
ADMIN_TOKEN=

DINGTALK_APP_KEY=dingxxxx
DINGTALK_APP_SECRET=xxxx
DINGTALK_CORP_ID=dingxxxx
```

- `ADMIN_PORT` 设了就启用双端口：业务口不再响应 `/admin`、`/api/admin/*`、`/api/auth/*`。
- `ADMIN_BIND` 是**宿主机侧**绑定地址，`127.0.0.1` 表示只有本机反代能进。容器内监听地址固定 `0.0.0.0`（compose 里的 `ADMIN_LISTEN`），不用改。
- `PUBLIC_ORIGIN` **选填，一般不用填**。本服务是纯后端，域名归前面的 nginx 管：钉钉回调地址按请求头 `Host` / `X-Forwarded-Host` 动态推导。只有反代不透传 `Host` 这类异常情况才需要手动固定，如 `https://ai.example.com`。
- `PUBLIC_SCHEME` **入口是 HTTPS 时填 `https`**。只填协议、不填域名。用途仅两处：拼钉钉回调的绝对地址、决定会话 Cookie 是否加 `Secure`。nginx 用标准模板（不传 `X-Forwarded-Proto`）时，这一行就是协议的唯一来源，不填会导致钉钉报 `redirect_uri` 不匹配。入口是纯 HTTP 时留空即可。
- `ADMIN_NO_AUTH=1`：**免鉴权模式**，打开 `/admin` 直接进，进后台自行配置。仅在管理口只在内网可达（绑回环 + 内网 nginx + 内网域名）时使用；默认 `0` 关闭。
- `ADMIN_TOKEN` 只在钉钉配好之前过渡用。**钉钉生效后留空即可**。
- 若 `ADMIN_NO_AUTH=0`（默认）且钉钉和 token 都为空又开了管理口，**服务会直接启动失败**，不会裸奔。
- `ADMIN_LOGIN_RATE_LIMIT`（默认 10）：每 IP 每分钟后台鉴权失败上限，防暴力破解。
- `CHAT_RATE_WINDOW`（默认 60 秒）+ `CHAT_RATE_LIMIT`（默认 120）：业务口对话接口的限流窗口与次数，都按 IP 计。`CHAT_RATE_LIMIT=0` 关闭次数限制。
- `CHAT_RATE_EXEMPT`（默认空）：限流豁免，逗号分隔 IP 或 CIDR，如 `1.2.3.4,10.0.0.0/8`。**办公网 NAT 场景必看**：所有人共用出口 IP 时会一起消耗同一个桶，把出口 IP 填进来即可跳过按 IP 计数（`SSE_MAX_CONCURRENT` 的总量保护仍然生效）。
- `TRUST_PROXY`（默认本机 + RFC1918 内网）：只有来自这些地址的请求才采信 `X-Forwarded-For`。反代与容器同机时默认值已覆盖，**无需修改**；反代在别的网段（如云 SLB `100.64.0.0/10`）时才需追加，否则限流会把所有人当成同一个 IP。

```bash
chmod 600 .env
```

### 4. 首次配置

```bash
mkdir -p data
cp bailian-proxy/config.example.json data/config.json
chmod 600 data/config.json
vi data/config.json
```

最少改成这样（JSON 不能写注释）：

```json
{
  "apiKey": "sk-你的百炼APIKey",
  "appId": "你的智能体应用ID",
  "model": "",
  "systemPrompt": "你是中通冷链订单管理系统的智能助理「小冷」……",
  "adminUsers": []
}
```

- `appId` 与 `model` 二选一：用百炼智能体应用就填 `appId`、`model` 留空；直调模型就 `appId` 留空、`model` 填如 `qwen-plus`。
- 钉钉凭据不写进 `config.json`，全部放 `.env`。
- 检查 JSON 合法性：`python3 -m json.tool data/config.json >/dev/null && echo OK`。

关键一步：容器内进程 uid 是 `1000`，数据目录必须让它可写：

```bash
chown -R 1000:1000 data
chmod 600 data/config.json
```

### 5. 启动

```bash
docker compose up -d --build
```

首次要构建前端镜像，约 2~5 分钟。看状态和日志：

```bash
docker compose ps                    # app 应为 healthy
docker compose logs -f app           # Ctrl+C 退出日志
```

改 `.env` 或 `docker-compose.yml` 后要让容器重建才生效：`docker compose up -d`。

容器时区已固定为 `Asia/Shanghai`，值班日期不会因为服务器时区跑偏。

### 6. 本机验证

**先验证双端口隔离是否生效**（这是本次改造的核心，务必逐条过）：

```bash
# 业务口：正常页面与接口
curl -s -o /dev/null -w 'GET /                    -> %{http_code}\n' http://127.0.0.1:8787/
curl -s -o /dev/null -w 'GET /embed.js            -> %{http_code}\n' http://127.0.0.1:8787/embed.js
curl -s -o /dev/null -w 'GET /api/ping            -> %{http_code}\n' http://127.0.0.1:8787/api/ping

# 业务口访问后台路径：必须全部 404（隔离生效）
curl -s -o /dev/null -w 'GET /admin               -> %{http_code}\n' http://127.0.0.1:8787/admin
curl -s -o /dev/null -w 'GET /api/admin/settings  -> %{http_code}\n' http://127.0.0.1:8787/api/admin/settings
curl -s -o /dev/null -w 'GET /api/auth/me         -> %{http_code}\n' http://127.0.0.1:8787/api/auth/me

# 管理口：页面正常，接口需鉴权
curl -s -o /dev/null -w 'GET :8788/admin          -> %{http_code}\n' http://127.0.0.1:8788/admin
curl -s -o /dev/null -w 'no token (expect 401)    -> %{http_code}\n' http://127.0.0.1:8788/api/admin/settings
curl -s -o /dev/null -w 'with token (expect 200)  -> %{http_code}\n' \
  -H "X-Admin-Token: $ADMIN_TOKEN" http://127.0.0.1:8788/api/admin/settings
```

预期：**业务口 `/admin` 等路径全 404，管理口未带令牌 401、带令牌 200**。任一不符说明 `ADMIN_PORT` 没生效。

```bash
curl -sS http://127.0.0.1:8787/api/ping
# 期望：{"success":true,"mode":"app","configured":true,...}
```

`configured` 为 `false` 说明 `data/config.json` 的 `apiKey`、`appId`/`model` 没填对。

再实测一次流式：

```bash
curl -N -X POST http://127.0.0.1:8787/api/chat/stream \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"你好"}'
```

应先出现 `event: ready`，随后陆续输出 `data:` 片段。

确认 8788 只监听在回环（Docker 下应为 `127.0.0.1:8788->8788/tcp`，不应出现 `0.0.0.0:8788`）：

```bash
docker compose ps
ss -lntp | grep 8788
```

### 7. HTTPS 反向代理（双入口）

服务器没有现成 nginx/网关时：

```bash
apt install -y nginx certbot python3-certbot-nginx
```

**两个 server 块：公网只进业务口，管理口只对内网开放。** 新建 `/etc/nginx/sites-available/ai-assistant.conf`：

> **必须转发的三个头**（每个 `location` 都要有）：
>
> ```nginx
> proxy_set_header Host              $host;                        # 域名，钉钉回调要用
> proxy_set_header X-Real-IP         $remote_addr;                 # 真实客户端 IP，限流分桶要用
> proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;   # 链路回溯
> ```
>
> **这三个头就够了，不需要 `X-Forwarded-Proto`。** 但协议这件事绕不开：后端必须知道浏览器地址栏是 `http` 还是 `https`，因为钉钉回调要拼一个绝对地址。
> `$host` 不带端口，三个头里没有任何协议线索，所以入口是 HTTPS 时，**在 `.env` 里加一行即可**：
>
> ```bash
> PUBLIC_SCHEME=https        # 只填协议，不用填域名
> ```
>
> 不加会怎样：回调地址按 `http://` 推导，钉钉扫码报 `redirect_uri` 不匹配；Cookie 也少一层 `Secure`。启动时会打印警告，不会静默。
>
> 服务端的协议识别顺序（前一个命中就停止）：`PUBLIC_SCHEME` → `X-Forwarded-Proto` → `X-Forwarded-Ssl` / `X-Url-Scheme` → `Host` 带 `:443` → `PUBLIC_ORIGIN` 是 https → 直连 TLS → 兜底 `http`。
>
> 哪天你们的 nginx 模板加上了 `X-Forwarded-Proto`，`PUBLIC_SCHEME` 就可以撤掉，代码会自动优先用请求头。
>
> `X-Forwarded-Host` 不是必需的（有 `Host` 就够），但一起带上无害，可作兼容。

```nginx
# ---------- 入口 A：公网，只放业务面 ----------
server {
    listen 80;
    server_name ai.example.com;
    client_max_body_size 10m;

    # 后台路径在公网入口直接拒绝，双保险（应用层已返回 404，这里再挡一层）
    location ^~ /admin      { deny all; }
    location ^~ /api/admin  { deny all; }
    location ^~ /api/auth   { deny all; }
    location ^~ /api/upload { deny all; }

    # SSE 流式对话：关缓冲、拉长读超时
    location = /api/chat/stream {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Host $host;
        # proxy_set_header X-Forwarded-Proto $scheme;   # 选配：不加也行，用 .env 的 PUBLIC_SCHEME 代替
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 300s;
    }

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-Host $host;
        # proxy_set_header X-Forwarded-Proto $scheme;   # 选配：不加也行，用 .env 的 PUBLIC_SCHEME 代替
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 120s;
    }
}

# ---------- 入口 B：内网，全量（含后台）----------
server {
    listen 8443 ssl;
    server_name admin.example.com;

    ssl_certificate     /etc/nginx/cert/admin.fullchain.pem;
    ssl_certificate_key /etc/nginx/cert/admin.privkey.pem;

    # 只允许公司网段 / 办公出口 IP 访问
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
        proxy_set_header X-Forwarded-Host $host;
        # proxy_set_header X-Forwarded-Proto $scheme;   # 选配：不加也行，用 .env 的 PUBLIC_SCHEME 代替
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 120s;
    }
}
```

```bash
ln -s /etc/nginx/sites-available/ai-assistant.conf /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx

# 业务域名签证书
certbot --nginx -d "$DOMAIN" --redirect
# 管理域名（若走公网 DNS）单独签
certbot certonly --nginx -d "$ADMIN_DOMAIN"
```

要点：

- **`location ^~ /admin { deny all; }` 是双保险**，不是唯一防线。真正的隔离靠应用层 `ADMIN_PORT`——即使 nginx 配错，8787 上也没有 `/admin` 路由。
- 管理入口若只在内网用，可直接 `listen 8443 ssl` + 自签证书，不申请公网证书。
- 公司已有 HTTPS 网关时，把同样两组规则搬过去；`/api/chat/stream` 必须 `proxy_buffering off`、`proxy_read_timeout 300s`。
- 反代不在默认 `TRUST_PROXY` 网段时（如云 SLB 在 `100.64.0.0/10`），把它的地址加进 `.env` 的 `TRUST_PROXY`，否则限流会把所有访客当成同一个 IP。
- 内网用户全部经同一个出口 IP 出去（办公网 NAT）时，可在 `CHAT_RATE_EXEMPT` 填出口 IP 或整个内网段，避免一人刷满、全员 429。

验证：

```bash
# 公网入口：业务通、后台被挡
curl -fsS "https://$DOMAIN/api/ping"
curl -s -o /dev/null -w 'public /admin -> %{http_code}\n' "https://$DOMAIN/admin"   # 期望 403

# 内网入口：后台可访问
curl -s -o /dev/null -w 'admin /admin  -> %{http_code}\n' "https://$ADMIN_DOMAIN:8443/admin"  # 期望 200
```

### 8. 钉钉登录

1. 钉钉开放平台创建企业内部应用，拿到 `AppKey`、`AppSecret`、企业 `CorpId`，填进 `.env` 的 `DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET` / `DINGTALK_CORP_ID`。
2. 「登录与分享」→ 授权回调地址填：`https://$DOMAIN/api/auth/dingtalk/callback`，其中 `$DOMAIN` 就是你 nginx 上的域名。服务端会按 `Host` / `X-Forwarded-Host` 自动推导出同一个地址，所以 `.env` 里**不需要**再写一遍域名。
3. 「安全设置」→ 服务器出口 IP：填服务器公网出口 IP（容器走宿主机 NAT）：
   ```bash
   curl -s ifconfig.me
   ```
   不填会报 `60020 访问ip不在白名单之中`。
4. 开通通讯录读取相关权限并发布应用版本，否则扫码后拿不到用户信息。
5. 让配置生效：`docker compose up -d`。
6. 打开 `https://$DOMAIN/admin`，用钉钉扫码登录。第一次登录后立刻到「人员设置」勾选管理员并保存。

⚠️ 钉钉已配但「人员设置」里一个管理员都没勾选时，**企业内所有登录用户都能进后台**（用于首次引导）。上线前必须完成管理员勾选，或者先在 `data/config.json` 的 `adminUsers` 里填好管理员钉钉 userId。

确认钉钉登录正常后，把 `.env` 里的 `ADMIN_TOKEN` 留空，再 `docker compose up -d`。之后后台只认钉钉登录，不再需要 token。

### 9. 后台初始化

打开 `https://$DOMAIN/admin`：

- 钉钉登录生效时直接扫码；未配钉钉时输入 `ADMIN_TOKEN`。
- 第一次登录后立刻到「人员设置」勾选管理员并保存。
- 依次配置：机器人形象（名称/头像）、值班表、下载汇总、常见问题、人员。
- 需要限制嵌入站点时填「允许嵌入域名」；需要口令时设「嵌入口令」。

所有后台修改都写进 `data/` 目录，重启/重新构建不丢。

### 10. 嵌入第三方页面

在对方页面 `</body>` 前：

```html
<script src="https://ai.example.com/embed.js" data-title="小冷"></script>
```

设了嵌入口令则用 `.../embed.js?token=口令`。对方站点有 CSP 时放行：

```text
script-src https://ai.example.com
frame-src https://ai.example.com
```

HTTPS 页面只能嵌入 HTTPS 地址，所以本服务必须走上面的 HTTPS 反代。

### 11. 日常更新与回滚

```bash
cd /opt/ai-assistant

# 更新前备份（data 与 .env 都含密钥，注意保管）
tar czf "backup-$(date +%F-%H%M).tgz" data .env

git pull
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:8787/api/ping
```

回滚到上一个提交：

```bash
git log --oneline -5
git checkout <上一个提交号>
docker compose up -d --build
```

`data/` 不在 git 里，更新和回滚都不会动配置。旧镜像可清理：`docker image prune -f`。

**升级后必须复查双端口隔离**（防止新版本把后台路径漏回业务口）：

```bash
curl -s -o /dev/null -w 'business /admin -> %{http_code}\n' http://127.0.0.1:8787/admin        # 期望 404
curl -s -o /dev/null -w 'admin /admin    -> %{http_code}\n' http://127.0.0.1:8788/admin        # 期望 200
ss -lntp | grep 8788                                                                          # 应只见 127.0.0.1:8788
```

**改配置的三条生效规则（最容易踩）**：

| 改动 | 命令 | 原因 |
| --- | --- | --- |
| `.env`（端口 / ADMIN_TOKEN / 钉钉 / 限流） | `docker compose up -d` | 环境变量在**容器创建时**注入，`restart` 不重读 |
| `data/config.json`（apiKey / appId / systemPrompt） | `docker compose restart app` | bind mount 的运行时文件，重启即重读，**不用重建** |
| `NODE_IMAGE` / `NPM_REGISTRY`（换镜像源） | `docker compose build --no-cache && docker compose up -d` | 是 build arg，命中缓存不生效 |

改完 `data/config.json` 记得保持属主与权限：`chown -R 1000:1000 data && chmod 600 data/config.json`。

### 12. 备份、恢复、迁移

备份（配置里有 API Key，注意保管）：

```bash
cd /opt/ai-assistant
tar czf "backup-$(date +%F-%H%M).tgz" data .env
```

恢复到新机器：装 Docker → 拉代码 → 解开备份到 `$APP_DIR` → `chown -R 1000:1000 data` → `docker compose up -d --build`。

从旧服务器迁移，只拷三样到 `data/`（路径按旧部署实际目录替换，早期 A 服务器是 `/opt/aitalk/bailian-proxy`）：

```bash
scp root@旧服务器:<旧部署目录>/bailian-proxy/config.json  data/
scp root@旧服务器:<旧部署目录>/bailian-proxy/sidebar.json data/
scp -r root@旧服务器:<旧部署目录>/bailian-proxy/uploads   data/
chown -R 1000:1000 data
docker compose up -d
```

迁移后更新钉钉回调地址、服务器出口 IP、DNS。

### 13. 故障排查

| 现象 | 原因与处理 |
| --- | --- |
| 浏览器打不开域名 | DNS 没指向本机、80/443 没放行、反代没起；先 `dig +short 域名` 和 `nginx -t` |
| 访问 502 | `docker compose ps` 看 app 是否 healthy，`docker compose logs --tail 100 app` |
| `docker compose up` 拉镜像超时 | 默认已用 DaoCloud 国内镜像；仍失败时在 `.env` 改 `NODE_IMAGE`，或配 Docker 镜像加速 |
| app 起不来，日志 `EACCES /data` | `chown -R 1000:1000 data` 后 `docker compose restart app` |
| `/api/ping` 的 `configured` 为 false | `data/config.json` 没填 `apiKey` 或没填 `appId`/`model`；改完 `docker compose restart app` |
| 后台没让登录就进去了 | `ADMIN_TOKEN` 为空且钉钉没配置成功；先配钉钉或临时设 token，别把后台裸奔在公网 |
| 扫码报 redirect_uri 错误 | 两种可能：① **协议推错**——nginx 是 HTTPS 入口但没传 `X-Forwarded-Proto`，服务端按 `http://` 推导。日志会有 `回调地址按 http 推导` 警告，`.env` 加 `PUBLIC_SCHEME=https` 后 `docker compose up -d` 即可；② **域名推错**——nginx 没传 `Host`（日志有 `推导不出回调域名`），此时设 `PUBLIC_ORIGIN` 兜底 |
| 钉钉报 `60020` | 钉钉后台「服务器出口 IP」没加宿主机公网 IP |
| 扫码后没有任何反应 | 检查 `DINGTALK_CORP_ID`、应用权限、应用是否已发布 |
| 回答不逐字输出 | 反代少了 `proxy_buffering off` 或 `proxy_read_timeout 300s` |
| 上传头像失败 | `data/uploads` 权限不对，`chown -R 1000:1000 data` |
| 8787 被占用 | `.env` 改 `APP_PORT`，例如 `8790`，再 `docker compose up -d` |
| 配置改坏了 | 服务器会留 `data/config.json.corrupt-时间戳`；从备份恢复或重填 |

常用命令：

```bash
docker compose ps
docker compose logs -f app
docker compose restart app
docker compose down            # 停止（data 不受影响）
docker compose up -d           # 再启动
```

### 14. 不想用 Docker

按 git 历史里的 systemd + nginx 方案部署（`git show bb8860f:README.md`），需要服务器装 Node 20+、nginx、certbot。功能一致，步骤更多。

## 配置

`bailian-proxy/config.json`（从 `config.example.json` 复制，**已被 .gitignore 忽略，严禁提交**）：

| 字段 | 说明 |
| --- | --- |
| `apiKey` | 百炼 API Key，必填 |
| `appId` | 智能体应用 ID（推荐，支持云端多轮记忆与人设/知识库） |
| `model` | 模型直调名称（如 `qwen-plus`），与 `appId` 二选一 |
| `systemPrompt` | 模型直调模式的系统提示词 |
| `adminUsers` | 钉钉 userId 白名单数组；留空表示企业内所有登录用户均可进后台 |
| `allowedDomains` | 允许 iframe 嵌入本组件的站点域名（空格分隔）；留空不限制，由 CSP `frame-ancestors` 生效 |
| `embedToken` | 嵌入口令；设置后 `/embed.js` 必须带 `?token=` 才下发 |

钉钉登录凭据不放在这里，用 `.env` 的 `DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET` / `DINGTALK_CORP_ID`（见部署第 7 步）。旧部署写在 `config.json` 的同名字段仍兼容，且优先级高于环境变量。

### 管理后台钉钉登录

登录流程移植自 `houpe-auth` 中央认证服务（`bailian-proxy/dingtalk.js`）：

- **PC 浏览器**：后台展示「使用钉钉登录」→ 跳转钉钉扫码 → 回调 `GET /api/auth/dingtalk/callback` 换取用户信息 → 写入会话（`sessions.json`，7 天有效，重启不掉登录）
- **钉钉客户端内**：自动加载钉钉 JSAPI 免登（`POST /api/auth/dingtalk/auto`），无需扫码
- 鉴权优先级：`X-Admin-Token` 请求头与登录会话任一通过即可；**配置了钉钉凭据后后台强制登录**。钉钉和 token 都未配置时后台开放，仅限本机/临时调试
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
| `PORT` | `8787` | 服务端口：气泡、后台、嵌入脚本 |
| `ADMIN_TOKEN` | 空 | 过渡用后台令牌；钉钉配好后不需要。钉钉和 token 都为空时后台开放，仅限本机/调试 |
| `DATA_DIR` | `server.js` 所在目录 | 运行时数据目录（config/sidebar/sessions/uploads）；Docker 固定 `/data` |
| `PUBLIC_ORIGIN` | 空 | **选填**。纯后端不需要域名，按 nginx 传的 `Host` / `X-Forwarded-Host` 自动推导；仅在反代不透传 `Host` 时手动固定 |
| `PUBLIC_SCHEME` | 空 | **入口是 HTTPS 时填 `https`**。只填协议不填域名，用于拼钉钉回调绝对地址与决定 Cookie 是否加 `Secure`。nginx 标准模板不传 `X-Forwarded-Proto` 时，这是协议的唯一来源，不填会导致钉钉 `redirect_uri` 不匹配 |
| `DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET` / `DINGTALK_CORP_ID` | 空 | 钉钉凭据；`config.json` 对应字段非空时以 `config.json` 为准 |
| `CHAT_RATE_WINDOW` | `60` | 对话限流窗口（秒） |
| `CHAT_RATE_LIMIT` | `120` | 每窗口每 IP 请求上限，`0` 关闭 |
| `CHAT_RATE_EXEMPT` | 空 | 限流豁免的 IP / CIDR（逗号分隔），用于办公网 NAT 共用出口 IP 场景；豁免只跳过每 IP 计数，`SSE_MAX_CONCURRENT` 仍然生效 |
| `ADMIN_LOGIN_RATE_LIMIT` | `10` | 每 IP 每分钟后台鉴权失败上限，防暴力破解，`0` 关闭 |
| `SSE_MAX_CONCURRENT` | `100` | 全局 SSE 流并发上限，超出返回 429「咨询人数较多」；2核4G 机器可调到 50~100 |
| `ACCESS_LOG` | 开启 | 设为 `0` 关闭访问日志 |
| `ACCESS_LOG_SKIP_PING` | `1` | `/api/ping` 健康检查不记日志，避免刷屏；设 `0` 则记录 |
| `SSE_TIMEOUT_SEC` | `120` | 单条流的生命周期上限（秒），超时强制断开 |
| `MAX_BODY_MB` | `8` | JSON 请求体上限（MB） |
| `MAX_UPLOAD_MB` | `2` | 后台上传头像/图标的单文件上限（MB） |
| `MAX_IMAGE_MB` | `8` | 图片代理 `/api/imgproxy` 单张上限（MB） |
| `ADMIN_SESSION_TTL_HOURS` | `168` | 后台登录态有效期（小时），默认 7 天 |
| `TRUST_PROXY` | 本机 + RFC1918 | 可信反代网段，见上文说明 |

> 以上参数全部可在 `.env` 调整，改完 `docker compose up -d` 生效，**不需要改代码、不需要重新 build**。

## 安全说明

- API Key 只存服务端，管理接口对 Key 只写不读
- 对话接口按 IP 限流，且不再下发跨域响应头（组件经 iframe 与代理同源，正常使用不受影响）
- 图片代理 `/api/imgproxy` 拒绝内网/本机/云 metadata 地址（含 `100.64.0.0/10`），手动校验每一跳重定向，只接受 `image/*` 且限制 8MB；按主机名判断，防不住恶意域名解析到内网 IP 的绕过，严格场景请在反向代理层封掉该接口
- 配置写入为原子写（临时文件 + rename），损坏时自动备份为 `*.corrupt-时间戳` 并按空配置运行

## 运维注意事项

### 访问日志

每条请求输出一行，格式固定、便于 `grep` / `awk` 切分：

```
[access] 10.20.30.40 biz:8787 https://ai.corp.com POST /api/chat/stream 200 1240ms
         └─真实客户端IP  └口:端口  └协议://域名            └方法 └路径         └状态 └耗时
```

- **域名和协议只作记录，不参与任何判断。** 路由按 PATH、鉴权按会话、限流按 IP，都不看域名。唯一用到域名的地方是钉钉回调地址推导。
- 因为业务口 8788 两个端口都可能被访问，日志里用 `biz:` / `admin:` / `single:` 标出请求落在哪个端口，排查「后台被业务口访问」这类问题时一眼可见。
- 健康检查 `/api/ping` 默认不记（`ACCESS_LOG_SKIP_PING=1`），否则每次探活都会刷一行。
- 整个日志关掉：`ACCESS_LOG=0`。

**关于反代传头**：nginx 侧只需传 `Host`、`X-Real-IP`、`X-Forwarded-For` 三个头。`X-Real-IP` 用于限流分桶 —— 它由 nginx 用 `$remote_addr` 单值覆盖写入，比追加语义的 `X-Forwarded-For` 更可靠（后者客户端自带的前缀会被原样保留）。协议不走请求头，由 `.env` 的 `PUBLIC_SCHEME` 指定。

### 其他

- **回答混入模型规划叙述（“我需要先检索知识库…”）**：智能体应用的模型会把内部规划直接写进 `output.text`，与真回答同流推送；百炼控制台调试时会折叠这段，API 对接不会，所以「后台看干净、对接显脏」。代理已按 `thoughts` 数量增加的边界（检索/工具执行完成）把边界前的叙述实时转入「深度思考」面板，正文只保留边界后的内容。**残留限制**：最后一步检索完成后，模型仍可能在回答内部夹带叙述（如“检索到了…”“我需要原样输出。”），此段与真回答之间无任何结构信号，代理无法可靠切分——根治需在百炼后台「人设与回复指令」中加约束：`回复中禁止出现任何关于你的思考、检索或工具调用过程的描述（如"我需要""让我先""检索到了""根据规则"等），直接输出面向用户的最终答案。`
- **应用侧提示词导致的回答质量问题**（如只纠正名称不给答案）：由百炼后台应用编排决定，对接层不介入；同一问题模型可能走“检索”也可能走“仅纠正”，属模型波动，可在指令中明确“涉及下载/链接类问题必须先检索知识库”。

## 目录结构

```
bailian-proxy/     Node 代理（API 转发、静态托管、管理接口）
src/               Vue 前端（ChatWidget 气泡 / AdminView 后台 / 纯函数与单测）
public/            embed.js 嵌入脚本
docs/              EMBEDDING.md 嵌入说明、prototype/ 早期静态原型（仅存档）
dist/              构建产物（git 忽略）
Dockerfile         多阶段构建：Vite 打包 + Node 运行
docker-compose.yml 单容器 app，对外 8787
.env.example       端口、监听地址、管理令牌、镜像源模板
data/              运行时数据（git 忽略，容器挂到 /data）
```

## 测试

```bash
pnpm test   # node --test，覆盖 SSE 解析、消息渲染、值班表文本解析
```
