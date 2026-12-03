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

## 我要做什么？

| 你的情况 | 看这里 |
| --- | --- |
| 第一次部署到服务器 | [部署](#部署) → 路线 A（脚本）或路线 B（手工） |
| 部署完了，要填 Key、开后台 | [上线后配置](#上线后配置都在后台做) —— **Key 在后台填，不用改文件** |
| 脚本要更新，怕参数丢了 | [路线 A](#路线-a脚本部署推荐5-分钟) 里的 `deploy.conf` 说明 |
| 要配 nginx / HTTPS | [配 nginx（双入口）](#配-nginx双入口) |
| 要配钉钉扫码登录 | [配钉钉登录](#3-配钉钉登录可选) |
| 升级、备份、出问题了 | [日常运维](#日常运维) |
| 想改限流、超时、体积上限 | [环境变量](#环境变量) |
| 在本地开发调试 | 上面的快速开始就够了 |

## 部署

### 先看懂这张图（30 秒）

一个容器、两个端口、一份数据：

```
访客  → 443  HTTPS（业务域名）  → app:8787  气泡、embed.js、对话接口
管理员 → 8443 HTTPS（内网域名）  → app:8788  后台、登录、配置
                                     └→ ./data（config、sidebar、sessions、uploads）
```

| 端口 | 承载 | 暴露范围 |
| --- | --- | --- |
| `8787` 业务口 | `/`、`/embed.js`、`/api/chat/stream`、`/api/ping`、`/api/sidebar`(GET)、`/uploads/*` | 公网 |
| `8788` 管理口 | `/admin`、`/login`、`/api/admin/*`、`/api/auth/*`、`/api/upload`、`/api/sidebar`(POST) | **仅内网 / 只绑回环** |

三条必须知道的行为：

1. **管理口开启后，业务口访问 `/admin`、`/api/admin/*`、`/api/auth/*` 一律 404** —— 是路由层不给，不是靠鉴权兜底。nginx 配错了也不会漏。
2. **管理口默认绑 `127.0.0.1`**，只有宿主机上的 nginx 能转发进来，公网扫描器打不到 8788。
3. 开了管理口却没有任何鉴权（无 token、无钉钉）时，**服务直接启动失败**，不会裸奔。

> 钉钉扫码的回调走**管理员浏览器**，不是服务器出网，所以管理口要能让管理员访问到。管理员都在内网 → 管理口只开内网；要在外网登录后台 → 管理口也得有 HTTPS 域名。

---

### 路线 A：脚本部署（推荐，5 分钟）

仓库根目录的 `deploy.sh` 把下面「路线 B」的十几条命令都包好了。脚本可以放在**任何目录**运行，它不属于代码仓库的一部分，更新代码也不会动它（除非你自己把它放在部署目录里）。

```bash
mkdir -p ~/zto-tools && cd ~/zto-tools
curl -fsSL https://raw.githubusercontent.com/liyong11/zhongtong-lenglian-ai-assistant/main/deploy.sh -o deploy.sh
chmod +x deploy.sh
sudo ./deploy.sh
```

**参数放哪？** 两个选择，推荐第二种：

| 做法 | 说明 |
| --- | --- |
| 改脚本顶部 | 最简单，但**脚本一换参数就丢**（手工覆盖、重新下载都会丢） |
| **导出到 `deploy.conf`** | 跑一次 `sudo ./deploy.sh --init-conf`，把参数抽到同目录的 `deploy.conf`。之后脚本随便换，参数不受影响 |

```bash
sudo ./deploy.sh --init-conf    # 生成 deploy.conf（600 权限，与脚本同目录）
vi deploy.conf                  # 以后只改这个文件
sudo ./deploy.sh --config-only  # 让改动进 .env 并重启容器
```

`deploy.conf` 的规则：只能写 `KEY="VALUE"` 赋值行和 `#` 注释；文件里出现裸命令行或 `$(...)`/反引号会被脚本拦下（它是被 `source` 执行的，这层校验防误执行）。

**需要改的只有这几个变量**（`deploy.conf` 或脚本顶部，`#` 后面就是说明）：

| 变量 | 改成什么 | 说明 |
| --- | --- | --- |
| `INSTALL_DIR` | `/opt/zto-ai-assistant` | 部署目录，代码 + `data/` + `.env` 都在这 |
| `APP_BIND` | `127.0.0.1` | 前面有同机 nginx 就绑回环；nginx 在**别的机器**上则保持 `0.0.0.0` |
| `PUBLIC_SCHEME` | `https` 或留空 | 浏览器访问的是 https 就填 `https`。**只填协议，不填域名**。理由见下节 |
| `ADMIN_NO_AUTH` | `1` | 你要「打开 `/admin` 直接进、自己配」，就保持 `1`（前提：管理口只在内网可达） |
| `DINGTALK_*` | 按需 | 配了就走钉钉登录；不配就靠 `ADMIN_NO_AUTH=1` 或 `ADMIN_TOKEN` |

其余参数（限流、超时、体积上限）都有合理默认值，先不用管。

脚本会做这些事：拉代码（git 失败自动回落 tarball）→ 生成 600 权限的 `.env` → `chown 1000:1000 data` → 构建前拦住「必然启动失败」的组合 → 构建 → 启动 → 健康检查 → **端口隔离自检** → 回显生效参数。

常用模式：

| 命令 | 用途 |
| --- | --- |
| `sudo ./deploy.sh` | 首次部署；已部署则更新代码 + 重建 |
| `sudo ./deploy.sh --config-only` | **改完参数用这个**，只重建容器，不构建镜像 |
| `sudo ./deploy.sh --upgrade` | 拉最新代码 + 重建镜像 + 重启 |
| `sudo ./deploy.sh --reset` | 删容器和镜像后全量重建（自动备份 `data/` + `.env`） |
| `sudo ./deploy.sh --init-conf` | 把当前参数导出成 `deploy.conf`（一次性） |

> **改 `.env` 一律用 `--config-only` 或 `docker compose up -d`。** `docker compose restart` 不重读 `.env`，这是最常见的"我明明改了却不生效"。

---

### 路线 B：手工部署

不想用脚本，或者要改部署方式，按这五步走。

**前提**：Linux 服务器（Ubuntu 22.04+，2 核 4G 起）；安全组放行 `22`/`80`/`443`，**`8787` 和 `8788` 都不要对公网放行**。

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

ADMIN_NO_AUTH=1             # 打开 /admin 直接进，自行配置（管理口仅内网时用）
ADMIN_TOKEN=                # 不用钉钉又不想免鉴权时，填个随机串
```

**关于 `PUBLIC_SCHEME`**：这是唯一一个"看起来多余但必须配"的变量。

nginx 传的 `Host` 是 `ai.example.com`，**不带端口也不带协议**。但钉钉扫码要回一个绝对回调地址，`http://` 和 `https://` 差一个字母就报 `redirect_uri` 不匹配。所以后端必须知道协议。它只影响两件事：拼回调地址、Cookie 是否加 `Secure`，**不参与路由和限流**。

不填的后果：启动日志会打 `回调地址按 http 推导` 警告，扫码失败。

**关于钉钉凭据**：配了就填 `DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET` / `DINGTALK_CORP_ID`，后台强制钉钉登录。不配就走 `ADMIN_TOKEN` 或 `ADMIN_NO_AUTH=1`。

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
  管理后台 : http://localhost:8788/admin（公共端口已屏蔽）
  管理鉴权 : 已关闭（ADMIN_NO_AUTH=1，仅限内网可达）
  外部协议 : https（PUBLIC_SCHEME 强制）
  对话限流 : 每 IP 120 次 / 60 秒
  可信反代 : 127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16
```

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

# 确认 8788 只监听回环（不应出现 0.0.0.0:8788）
ss -lntp | grep 8788
```

**期望：业务口 `/admin` 全 404，管理口 200，`ss` 显示 `127.0.0.1:8788`。** 任一不符说明 `ADMIN_PORT` 没生效。

> 此时 `/api/ping` 里 `configured` 还是 `false` —— 正常，Key 要去后台填，见下一节。

---

### 配 nginx（双入口）

已有 HTTPS 网关就把下面两组规则搬过去，注意三件事：转发头、`/api/chat/stream` 关缓冲、管理口只对内网。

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

完整配置：

```nginx
# ---------- 入口 A：公网，只放业务面 ----------
server {
    listen 80;
    server_name ai.example.com;
    client_max_body_size 10m;

    # 双保险：应用层已 404，这里再挡一层
    location ^~ /admin      { deny all; }
    location ^~ /api/admin  { deny all; }
    location ^~ /api/auth   { deny all; }
    location ^~ /api/upload { deny all; }

    # SSE 流式对话：必须关缓冲、拉长读超时
    location = /api/chat/stream {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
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
curl -s -o /dev/null -w 'public /admin -> %{http_code}\n' "https://$DOMAIN/admin"              # 期望 403
curl -s -o /dev/null -w 'admin  /admin -> %{http_code}\n' "https://$ADMIN_DOMAIN:8443/admin"   # 期望 200
```

---

## 上线后配置（都在后台做）

**部署完不用改任何文件，剩下的事全部在 `/admin` 里点。**

打开 `https://你的管理域名:8443/admin`（或内网直连 `http://127.0.0.1:8788/admin`）：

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

要配的话，四步：

1. **钉钉开放平台** → 创建企业内部应用 → 拿 `AppKey`、`AppSecret`、企业 `CorpId`，填进 `.env` 三个 `DINGTALK_*`，然后 `docker compose up -d`。
2. **「登录与分享」→ 授权回调地址**填：
   ```
   https://你的业务域名/api/auth/dingtalk/callback
   ```
   服务端按 `Host` 自动推导同一个地址，`.env` 里不用再写一遍域名。
3. **「安全设置」→ 服务器出口 IP** 填服务器公网出口 IP（容器走宿主机 NAT）：
   ```bash
   curl -s ifconfig.me
   ```
   不填会报 `60020 访问ip不在白名单之中`。
4. **开通通讯录读取权限**并发布应用版本，否则扫码后拿不到用户信息。

配好确认能扫码登录后，把 `.env` 的 `ADMIN_TOKEN` 留空，`docker compose up -d`。之后后台只认钉钉。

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
ss -lntp | grep 8788                                                                   # 应只见 127.0.0.1
```

### 改配置的三条生效规则（最容易踩）

| 改了什么 | 用什么命令 | 为什么 |
| --- | --- | --- |
| `.env`（端口 / 令牌 / 钉钉 / 限流 / `PUBLIC_SCHEME`） | `docker compose up -d` | 环境变量在**容器创建时**注入，`restart` 不重读 |
| 后台里的配置（Key / 形象 / 值班表 / 人员） | 不用重启 | 直接写 `data/`，进程每次读文件 |
| `NODE_IMAGE` / `NPM_REGISTRY`（换镜像源） | `docker compose build --no-cache && docker compose up -d` | 是 build arg，命中缓存不生效 |

用脚本的话，改完 `deploy.conf` 就跑 `sudo ./deploy.sh --config-only` —— 它会把参数重写成 `.env` 再 `up -d --force-recreate`，等价于上面第一行。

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
| 后台没登录就进去了 | `ADMIN_TOKEN` 空 且 钉钉没配好 且 `ADMIN_NO_AUTH=1`。这是预期行为，但要确保管理口只有内网能到 |
| 扫码报 `redirect_uri` 不匹配 | ① **协议错**：`.env` 加 `PUBLIC_SCHEME=https` 后 `up -d`（日志有 `回调地址按 http 推导`）；② **域名错**：nginx 没传 `Host`（日志有 `推导不出回调域名`），设 `PUBLIC_ORIGIN` 兜底 |
| 钉钉报 `60020` | 钉钉后台「服务器出口 IP」没加宿主机公网 IP |
| 扫码后没反应 | 检查 `DINGTALK_CORP_ID`、应用权限、应用是否已发布 |
| 回答不逐字输出、一次性冒出来 | nginx 少了 `proxy_buffering off` 或 `proxy_read_timeout 300s`（仅 `/api/chat/stream`） |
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

按 git 历史里的 systemd + nginx 方案部署：`git show bb8860f:README.md`。需要服务器装 Node 20+、nginx、certbot，功能一致，步骤更多。

## 配置参考

日常不用碰这些文件，后台点一点就改完了。这一节是给需要手工干预时查的。

`data/config.json`（Docker 部署实际路径；从 `bailian-proxy/config.example.json` 复制，**已被 .gitignore 忽略，严禁提交**）：

| 字段 | 说明 |
| --- | --- |
| `apiKey` | 百炼 API Key。**后台「模型设置」填，不用手工改这里** |
| `appId` | 智能体应用 ID（推荐，支持云端多轮记忆与人设/知识库） |
| `model` | 模型直调名称（如 `qwen-plus`），与 `appId` 二选一 |
| `systemPrompt` | 模型直调模式的系统提示词 |
| `adminUsers` | 钉钉 userId 白名单数组；留空表示企业内所有登录用户均可进后台 |
| `allowedDomains` | 允许 iframe 嵌入本组件的站点域名（空格分隔）；留空不限制，由 CSP `frame-ancestors` 生效 |
| `embedToken` | 嵌入口令；设置后 `/embed.js` 必须带 `?token=` 才下发 |

钉钉登录凭据不放在这里，用 `.env` 的 `DINGTALK_APP_KEY` / `DINGTALK_APP_SECRET` / `DINGTALK_CORP_ID`（见「上线后配置 → 配钉钉登录」）。旧部署写在 `config.json` 的同名字段仍兼容，且优先级高于环境变量。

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
deploy.sh          一键部署脚本（可放在任意目录，不属于运行时代码）
deploy.conf        可选的参数文件，与 deploy.sh 同目录时优先生效（--init-conf 生成）
.env.example       端口、监听地址、管理令牌、镜像源模板
data/              运行时数据（git 忽略，容器挂到 /data）
```

## 测试

```bash
pnpm test   # node --test，覆盖 SSE 解析、消息渲染、值班表文本解析
```
