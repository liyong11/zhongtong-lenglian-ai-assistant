/**
 * 中通冷链 AI 智能助理 —— 百炼模型代理服务器
 *
 * 作用：
 *  1. 解决浏览器 CORS 限制（浏览器不允许直接请求 dashscope.aliyuncs.com）
 *  2. 保护 API Key（Key 只存在本文件同目录的 config.json，绝不下发到前端）
 *  3. 静态托管 Vue 构建产物，提供气泡组件、管理后台与嵌入脚本
 *
 * 用法：
 *  node server.js          （端口默认 8787，可用环境变量 PORT 覆盖）
 *  然后浏览器打开 http://localhost:8787/
 *
 * 支持两种百炼接入模式（config.json 二选一填写）：
 *  A. 智能体应用（推荐）：填 appId —— 走 /api/v1/apps/{appId}/completion
 *     百炼控制台上配置了人设/知识库的应用，支持 session_id 云端多轮记忆
 *  B. 模型直调：填 model（如 qwen-plus）—— 走 OpenAI 兼容接口
 *     由代理层拼 system 提示词维护人设，多轮历史由前端传入
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dingtalk = require('./dingtalk');

const DIST_ROOT = path.resolve(__dirname, '../dist');
const PORT = process.env.PORT || 8787;
// 可选：管理端口。设置后，公共端口不再响应后台页面与后台接口
const ADMIN_PORT = Number(process.env.ADMIN_PORT || 0);
// 容器内监听地址。Docker 下必须是 0.0.0.0，否则 docker-proxy 无法转发到容器；
// 对外隔离靠 compose 的宿主机绑定地址（ADMIN_BIND），不靠这里
const ADMIN_BIND = process.env.ADMIN_LISTEN || process.env.ADMIN_BIND || '127.0.0.1';
const ADMIN_ENABLED = ADMIN_PORT > 0 && ADMIN_PORT !== Number(PORT);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
// 免鉴权开关：ADMIN_NO_AUTH=1 时后台不做任何认证，进后台自行配置。
// 仅供「管理口只绑回环 + 内网 nginx 反代 + 内网域名」这类网络层已隔离的部署使用。
// 一旦管理口对外可达，等于后台完全开放，务必配合 §安全 的访问控制。
const ADMIN_NO_AUTH = /^(1|true|yes|on)$/i.test(String(process.env.ADMIN_NO_AUTH || ''));
// 后台登录/令牌校验失败限流：防暴力破解。0 = 关闭
const ADMIN_LOGIN_RATE_LIMIT = Number(process.env.ADMIN_LOGIN_RATE_LIMIT || 10);
// 反代后取真实客户端 IP 的可信来源（逗号分隔 CIDR/IP）。只有来自这些地址的请求才采信 XFF
const TRUST_PROXY = String(process.env.TRUST_PROXY || '127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16');

// ---------- 可调参数 ----------
// 全部可用环境变量覆盖。改 .env 后 `docker compose up -d` 即生效，不用改代码、不用重新 build。
// 本段是这些参数的唯一真源，不要在业务代码里再写裸数字。
function envNum(name, fallback, min) {
  const raw = process.env[name];
  const n = Number(raw);
  if (raw === undefined || raw === '' || !Number.isFinite(n)) return fallback;
  return n < min ? min : n;
}
// 请求体与图片体积上限（单位 MB）
const MAX_BODY_MB = envNum('MAX_BODY_MB', 8, 1); // 普通 JSON 请求体（对话历史走这里）
const MAX_UPLOAD_MB = envNum('MAX_UPLOAD_MB', 2, 1); // 后台上传头像/图标
const MAX_IMAGE_MB = envNum('MAX_IMAGE_MB', 8, 1); // 图片代理单张上限
// 超时与缓存
const SSE_TIMEOUT_SEC = envNum('SSE_TIMEOUT_SEC', 120, 10); // 单条流最长存活秒数
const IMGPROXY_MAX_HOPS = envNum('IMGPROXY_MAX_HOPS', 3, 0); // 图片代理最多跟随几跳重定向
const IMGPROXY_CACHE_SEC = envNum('IMGPROXY_CACHE_SEC', 3600, 0); // 图片代理响应缓存秒数，0 = 不缓存
// 后台会话
const ADMIN_SESSION_TTL_HOURS = envNum('ADMIN_SESSION_TTL_HOURS', 168, 1); // 登录态有效期（小时）
const ADMIN_LOGIN_STATE_TTL_SEC = envNum('ADMIN_LOGIN_STATE_TTL_SEC', 300, 30);

// ---------- 用户令牌认证（气泡对话）----------
// USER_AUTH=1 后，POST /api/chat 与 POST /api/chat/stream 必须带 Authorization: Bearer <token>。
// 服务端拿 token 调 USER_AUTH_VERIFY_URL 向业务系统校验身份；校验失败或接口不可用一律 401（fail-closed）。
// 宿主页面通过 embed.js 的 window.ZtoChatAuth.setToken() 把登录令牌传给 iframe。
const USER_AUTH = /^(1|true|yes|on)$/i.test(String(process.env.USER_AUTH || ''));
const USER_AUTH_VERIFY_URL = String(process.env.USER_AUTH_VERIFY_URL || '');
const USER_AUTH_TIMEOUT_MS = envNum('USER_AUTH_TIMEOUT_MS', 3000, 100);
const USER_AUTH_CACHE_SEC = envNum('USER_AUTH_CACHE_SEC', 300, 0);
const USER_AUTH_QUERY_PARAM = String(process.env.USER_AUTH_QUERY_PARAM || 'token');
// 预设协议：ztocc = 鲸天/中通冷链网关（裸 token + authtoken/Authorization 双头 + POST body）
const USER_AUTH_PROVIDER = String(process.env.USER_AUTH_PROVIDER || '').toLowerCase();
// 鲸天网关在服务端所在网络里只有内网入口，且是明文 http（不是 https）：
//   http://gateway.ll.ztosys.com  → 内网可达，服务端只能走这个
//   https://gateway.ztocc.com     → 公网域名，服务器出不去／主动屏蔽
// 之前默认写死公网域名，部署在私有网络的服务器每次校验都卡满 3 秒超时，
// 表现为「登录已失效 / 认证服务暂时不可用」，且网关日志里一条请求都看不到。
// 默认改内网 http 地址；别处部署用 USER_AUTH_VERIFY_URL 显式覆盖即可。
const ZTOCC_VERIFY_URL = 'http://gateway.ll.ztosys.com/uas/user/queryDetailInfo';
const ZTOCC_PLATFORM_CODE = 'ZTOCC_PLAFROM';
const userAuthCache = new Map(); // token 的 sha256 -> { ok, user, expires }

const DATA_DIR = path.resolve(process.env.DATA_DIR || __dirname); // 运行时数据目录（Docker 里挂 /data）
fs.mkdirSync(DATA_DIR, { recursive: true });
const CFG_PATH = path.join(DATA_DIR, 'config.json');
const SIDEBAR_PATH = path.join(DATA_DIR, 'sidebar.json');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');

// 后台可上传的图片类型：扩展名即落盘扩展名（不收 svg，避免脚本注入）
const UPLOAD_TYPES = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp'
};
const UPLOAD_NAME_RE = /^[a-z0-9-]+\.(png|jpg|gif|webp)$/;
const SESSIONS_PATH = path.join(DATA_DIR, 'sessions.json');
const SESSION_COOKIE = 'zto_admin_sess';
const SESSION_TTL = ADMIN_SESSION_TTL_HOURS * 60 * 60 * 1000;

// JSON 配置读写：损坏时备份并回退空配置；写入走临时文件 + rename，避免写入中途崩溃留下截断 JSON
function loadJson(filePath, label) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (e) {
    if (e.code !== 'ENOENT') {
      const backup = filePath + '.corrupt-' + Date.now();
      try {
        fs.renameSync(filePath, backup);
        console.error('[' + label + '] 配置解析失败，已把损坏文件备份为 ' + backup + '，本次按空配置处理');
      } catch (e2) {
        console.error('[' + label + '] 配置解析失败且备份失败：' + (e2.message || e2));
      }
    }
    return {};
  }
}
const JSON_WRITE_FILES = {
  sidebar: SIDEBAR_PATH,
  sessions: SESSIONS_PATH,
  config: CFG_PATH,
};

// 侧边栏配置（值班表 / 下载汇总 / 常见问题 / 人员 / 机器人形象）—— 配置中台读写
function loadSidebar() {
  return loadJson(SIDEBAR_PATH, 'sidebar');
}

const WEEK_MAP = { 0: '周日', 1: '周一', 2: '周二', 3: '周三', 4: '周四', 5: '周五', 6: '周六' };

// 计算今日值班：优先精确日期匹配，其次按星期
function todayDuty(sb) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  const weekday = WEEK_MAP[now.getDay()];
  const byDate = (sb.onDuty && sb.onDuty.byDate) || {};
  const byWeekday = (sb.onDuty && sb.onDuty.byWeekday) || {};
  const staff = byDate[dateStr] || byWeekday[weekday] || [];
  return { date: dateStr, weekday: weekday, staff: staff };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2'
};

function loadConfig() {
  return loadJson(CFG_PATH, 'config');
}

// 模板里的占位符不能当真实配置用。
// config.example.json 给的 apiKey 是 "sk-你的百炼APIKey"，deploy.sh 首次部署会把它整份
// 复制成 data/config.json —— 如果只判 `Boolean(cfg.apiKey)`，占位符会被当成「已配置」，
// /api/ping 报 configured:true、后台显示「已配置」，实际一调就 401，排查方向全被带偏。
// 所以统一用这个函数判断「可用」，全文件不再直接读 cfg.apiKey 的真假。
const PLACEHOLDER_PATTERNS = [
  /你的|你的百炼|填写|替换|改成|请输入|请填写/i,
  /^(sk-)?x{3,}$/i,
  /^sk-?$/i,
  /^<.*>$/,
];
function isUsableKey(value) {
  const s = String(value || '').trim();
  if (!s) return false;
  return !PLACEHOLDER_PATTERNS.some((re) => re.test(s));
}
function isUsableAppId(value) {
  const s = String(value || '').trim();
  if (!s) return false;
  return !PLACEHOLDER_PATTERNS.some((re) => re.test(s));
}
function isUsableModel(value) {
  const s = String(value || '').trim();
  if (!s) return false;
  return !PLACEHOLDER_PATTERNS.some((re) => re.test(s));
}
// 配置是否真的能跑：Key 可用 + （appId 或 model）可用
function configReady(cfg) {
  return isUsableKey(cfg.apiKey) && (isUsableAppId(cfg.appId) || isUsableModel(cfg.model));
}

function publicSettings(cfg) {
  return {
    mode: isUsableAppId(cfg.appId) ? 'app' : 'model',
    appId: isUsableAppId(cfg.appId) ? cfg.appId : '',
    model: isUsableModel(cfg.model) ? cfg.model : '',
    systemPrompt: cfg.systemPrompt || '',
    hasApiKey: isUsableKey(cfg.apiKey),
    allowedDomains: cfg.allowedDomains || '',
    embedToken: cfg.embedToken || ''
  };
}

// 防盗链白名单解析：支持逗号/空格/换行分隔，忽略协议与路径；空 → 允许任何网站嵌入
function parseAllowedDomains(raw) {
  return String(raw || '')
    .split(/[\s,，;；]+/)
    .map((item) => item.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase())
    .filter((item) => /^[a-z0-9*.\-]+(:\d+)?$/i.test(item));
}

// CSP frame-ancestors 由浏览器强制执行：白名单外的站点 iframe 本页会被直接拒绝渲染
function frameAncestorsCsp(cfg) {
  const hosts = parseAllowedDomains(cfg.allowedDomains);
  return hosts.length ? "frame-ancestors 'self' " + hosts.join(' ') : '';
}

function cleanText(value, maxLength) {
  return String(value == null ? '' : value).trim().slice(0, maxLength);
}

// ---------- 管理后台登录：钉钉扫码 + 钉钉内免登（移植自 houpe-auth） ----------
function dingtalkCfg(cfg) {
  return {
    appKey: cfg.dingtalkAppKey || process.env.DINGTALK_APP_KEY || '',
    appSecret: cfg.dingtalkAppSecret || process.env.DINGTALK_APP_SECRET || '',
    corpId: cfg.dingtalkCorpId || process.env.DINGTALK_CORP_ID || ''
  };
}
function dingtalkReady(cfg) {
  const d = dingtalkCfg(cfg);
  return Boolean(d.appKey && d.appSecret);
}

// 会话存 sessions.json（原子写），代理重启不掉登录态
let sessions = null;
function loadSessions() {
  if (sessions) return sessions;
  sessions = loadJson(SESSIONS_PATH, 'sessions');
  const now = Date.now();
  for (const sid of Object.keys(sessions)) {
    if (!sessions[sid] || sessions[sid].expires < now) delete sessions[sid];
  }
  return sessions;
}
function saveSessions() {
  try { fs.writeFileSync(path.join(DATA_DIR, 'sessions.json.tmp'), JSON.stringify(sessions || {}, null, 2), 'utf-8'); fs.renameSync(path.join(DATA_DIR, 'sessions.json.tmp'), path.join(DATA_DIR, 'sessions.json'));; }
  catch (e) { console.error('[auth] 会话落盘失败:', e.message || e); }
}
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > -1) {
      try { out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim()); }
      catch (e) { out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim(); }
    }
  }
  return out;
}
function createSession(user) {
  const store = loadSessions();
  const sid = crypto.randomBytes(32).toString('hex');
  store[sid] = { user: user, expires: Date.now() + SESSION_TTL };
  saveSessions();
  return sid;
}
function sessionUser(req) {
  const sid = parseCookies(req)[SESSION_COOKIE];
  if (!sid || !/^[a-f0-9]{64}$/.test(sid)) return null;
  const entry = loadSessions()[sid];
  if (!entry || entry.expires < Date.now()) return null;
  return entry.user;
}
function destroySession(req) {
  const sid = parseCookies(req)[SESSION_COOKIE];
  if (sid && loadSessions()[sid]) {
    delete loadSessions()[sid];
    saveSessions();
  }
}
// ---------- 协议识别 ----------
// 本服务是纯后端，域名和证书都在前面的 nginx 上。后端唯一需要知道的一件事是：
// 「客户端浏览器地址栏里是 http 还是 https」——因为钉钉回调必须回一个绝对 URL，
// 而 Cookie 是否加 Secure 也取决于它。除此之外协议不参与任何路由/鉴权/限流判断。
//
// 识别顺序（先看显式配置，再看反代头，最后兜底）：
//  1) PUBLIC_SCHEME=https|http —— 显式强制。nginx 是标准模板、不加 X-Forwarded-Proto 时用这个，
//     只填协议，不填域名，改完 `docker compose up -d` 生效。
//  2) X-Forwarded-Proto —— 反代显式告知（如果哪天模板里加上了，会自动优先于下面的推断）
//  3) X-Forwarded-Ssl / X-Url-Scheme —— 部分反代用这两个，兼容
//  4) Host / X-Forwarded-Host 带 :443 端口 —— 反代用的是 $http_host 时的自证
//  5) PUBLIC_ORIGIN 以 https:// 开头 —— 老配置兼容
//  6) 连接本身已是 TLS —— 极少数直接挂证书的场景
//  7) 兜底 http
function resolveScheme(req) {
  const forced = String(process.env.PUBLIC_SCHEME || '').trim().toLowerCase();
  if (forced === 'https' || forced === 'http') return forced;

  const xfp = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (xfp === 'https' || xfp === 'http') return xfp;

  const alias = String(req.headers['x-forwarded-ssl'] || req.headers['x-url-scheme'] || '').trim().toLowerCase();
  if (alias === 'on' || alias === 'https') return 'https';
  if (alias === 'off' || alias === 'http') return 'http';

  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (/:443$/.test(host)) return 'https';

  if (String(process.env.PUBLIC_ORIGIN || '').toLowerCase().startsWith('https://')) return 'https';
  if (req.socket && req.socket.encrypted) return 'https';
  return 'http';
}

// 会话 Cookie：HttpOnly 防 XSS 读取，SameSite=Lax 防跨站携带，HTTPS 场景补 Secure 防明文回传
//
// 加不加 Secure，取决于「浏览器地址栏里到底是什么协议」，不能只看 PUBLIC_SCHEME：
//   PUBLIC_SCHEME 描述的是「对外入口」的协议，但运维经常在 http 上直连管理口调试
//   （内网 IP:8788），这时如果按 PUBLIC_SCHEME 加 Secure，浏览器会直接丢弃 Cookie，
//   表现是「扫码登录成功但立刻掉登录」——极难排查。
//
// 判定顺序：
//   1) resolveScheme 不是 https → 不加（纯 http 部署，确定安全）
//   2) 有任一转发头 → 说明经过了反代，客户端看到的就是 PUBLIC_SCHEME 那个协议 → 加
//   3) 无转发头 → 是直连。只有来源确实是回环/私网（本机调试、内网直连管理口）才不加；
//      其他情况保守加 Secure。
//      注意 Docker 下 remoteAddress 是网桥地址（如 172.19.0.1），不是 127.0.0.1，
//      所以私有网段必须一起算进「直连」，否则 http 直连管理口会被误判成反代。
function cookieSecure(req) {
  if (resolveScheme(req) !== 'https') return false;
  const forwarded = req.headers['x-real-ip'] || req.headers['x-forwarded-for']
    || req.headers['x-forwarded-host'] || req.headers['x-forwarded-proto'];
  if (forwarded) return true;
  const raw = String((req.socket && req.socket.remoteAddress) || '');
  // 回环 + 私有网段（含 Docker 默认网桥 172.17~172.31）视为直连
  const direct = /^(::1|::ffff:127\.|127\.|::ffff:10\.|10\.|::ffff:172\.(1[6-9]|2\d|3[01])\.|172\.(1[6-9]|2\d|3[01])\.|::ffff:192\.168\.|192\.168\.|::ffff:169\.254\.|169\.254\.|fe80:)/i;
  return !direct.test(raw);
}
function isHttps(req) {
  return resolveScheme(req) === 'https';
}
function sessionCookieFlags(req) {
  return 'Path=/; HttpOnly; SameSite=Lax' + (cookieSecure(req) ? '; Secure' : '');
}
function setSessionCookie(req, res, sid) {
  res.setHeader('Set-Cookie', SESSION_COOKIE + '=' + sid + '; ' + sessionCookieFlags(req) + '; Max-Age=' + Math.floor(SESSION_TTL / 1000));
}
function clearSessionCookie(req, res) {
  res.setHeader('Set-Cookie', SESSION_COOKIE + '=; ' + sessionCookieFlags(req) + '; Max-Age=0');
}

// 管理员判定（人员设置驱动）：勾选「管理员」的人员可登录后台。
// 匹配顺序：staff.userId（登录时自动记录）→ staff.dingtalkId → 姓名；
// 未配置任何管理员时回退 config.adminUsers（也空则全员可进，便于首次引导配置）。
function inAdminWhitelist(cfg, user) {
  const staff = Array.isArray(loadSidebar().staff) ? loadSidebar().staff : [];
  const admins = staff.filter((s) => s && s.isAdmin);
  if (admins.length) {
    return admins.some((s) =>
      (s.userId && s.userId === user.id) ||
      (s.dingtalkId && s.dingtalkId === user.id) ||
      (s.name && s.name === user.name)
    );
  }
  const allowed = Array.isArray(cfg.adminUsers) ? cfg.adminUsers : [];
  return allowed.length === 0 || allowed.includes(user.id);
}

// 登录成功后把钉钉 userId 自动记到匹配的管理员人员上：
// 首次靠钉钉号/姓名匹配进来，之后精确按 userId 认，改名或钉钉号填错都不影响
function recordStaffUserId(user) {
  const sb = loadSidebar();
  const staff = Array.isArray(sb.staff) ? sb.staff : [];
  const hit = staff.find((s) => s && s.isAdmin && !s.userId &&
    ((s.dingtalkId && s.dingtalkId === user.id) || (s.name && s.name === user.name)));
  if (!hit) return;
  hit.userId = user.id;
  try {
    fs.writeFileSync(path.join(DATA_DIR, 'sidebar.json.tmp'), JSON.stringify(sb, null, 2), 'utf-8'); fs.renameSync(path.join(DATA_DIR, 'sidebar.json.tmp'), path.join(DATA_DIR, 'sidebar.json'));;
    console.log('[auth] 已自动记录管理员「' + hit.name + '」的钉钉 userId=' + user.id);
  } catch (e) {
    console.error('[auth] 记录 userId 失败:', e.message || e);
  }
}

// 扫码登录 state → { redirect, expires }，防 CSRF；内存即可（5 分钟有效期）
const loginStates = new Map();

function isAdmin(req) {
  // 显式免鉴权：管理口只在内网可达时使用，进后台自行配置
  if (ADMIN_NO_AUTH) return true;
  if (ADMIN_TOKEN) {
    const supplied = Buffer.from(String(req.headers['x-admin-token'] || ''));
    const expected = Buffer.from(ADMIN_TOKEN);
    if (supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected)) return true;
  }
  const user = sessionUser(req);
  if (user) {
    const cfg = loadConfig();
    // 已配置钉钉登录时，会话用户必须在白名单内
    if (dingtalkReady(cfg)) return inAdminWhitelist(cfg, user);
    return true;
  }
  // 既无令牌也无钉钉配置 → 维持旧的本地开放行为
  return !ADMIN_TOKEN && !dingtalkReady(loadConfig());
}

// 「这个请求是否带着管理端凭据」——只认真正出示过的凭据，不认 ADMIN_NO_AUTH 的放行。
// 用于 GET /api/sidebar 豁免 USER_AUTH：后台页面必须能读到配置，
// 否则读空 → 点保存就把业务数据覆盖没了。ADMIN_NO_AUTH 不能参与判断，
// 否则开它等于把 USER_AUTH 一起关掉，匿名就能拿值班表。
function hasAdminCredential(req) {
  if (ADMIN_TOKEN) {
    const supplied = Buffer.from(String(req.headers['x-admin-token'] || ''));
    const expected = Buffer.from(ADMIN_TOKEN);
    if (supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected)) return true;
  }
  // 钉钉会话登录的后台管理员
  if (sessionUser(req)) return true;
  return false;
}

function requireAdmin(req, res) {
  if (isAdmin(req)) return true;
  // 鉴权失败按 IP 计数：令牌/登录被暴力尝试时快速封顶，避免后台口令被离线猜解
  const ip = clientIp(req);
  const now = Date.now();
  const hits = (adminLoginBuckets.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  hits.push(now);
  adminLoginBuckets.set(ip, hits);
  if (ADMIN_LOGIN_RATE_LIMIT > 0 && hits.length > ADMIN_LOGIN_RATE_LIMIT) {
    console.warn('[auth] 后台鉴权失败次数超限，已限流 ip=' + ip);
    send(res, 429, { success: false, error: '尝试次数过多，请稍后再试' });
    return false;
  }
  send(res, 401, { success: false, error: '需要登录管理后台' });
  return false;
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  // 不下发跨域头：聊天组件经 iframe 加载、与代理同源；跨域直接调 API 会烧百炼配额，明确不允许
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function readBodyRaw(req, maxBytes, tooLargeMessage) {
  return new Promise((resolve, reject) => {
    // 先按字节收集、最后一次性解码：请求体里的中文被 TCP 分包切开时，
    // 逐段 += Buffer 会触发逐段 toString('utf8')，把切开的多字节字符替换成 �
    const parts = [];
    let size = 0;
    let exceeded = false;
    req.on('data', (c) => {
      if (exceeded) return;
      parts.push(c);
      size += c.length;
      if (size > maxBytes) {
        // 不能在这里 req.destroy()：会把 socket 直接掐掉，客户端只看到连接重置，
        // 拿不到「超过上限」的提示。改为停止缓存、丢弃后续数据，让调用方能正常回错误。
        exceeded = true;
        parts.length = 0;
        req.removeAllListeners('data');
        req.resume();
        reject(new Error(tooLargeMessage));
      }
    });
    req.on('end', () => { if (!exceeded) resolve(Buffer.concat(parts)); });
    req.on('error', (e) => { if (!exceeded) reject(e); });
  });
}
function readBody(req) {
  return readBodyRaw(req, MAX_BODY_MB * 1024 * 1024, 'body too large').then((buf) => {
    const raw = buf.toString('utf8');
    try { return raw ? JSON.parse(raw) : {}; }
    catch (e) { throw new Error('invalid JSON body'); }
  });
}

// ---------- 百炼调用：A. 智能体应用 ----------
async function callApp(cfg, prompt, sessionId) {
  const url = 'https://dashscope.aliyuncs.com/api/v1/apps/' + encodeURIComponent(cfg.appId) + '/completion';
  const input = { prompt: prompt };
  if (sessionId) input.session_id = sessionId; // 云端会话记忆（1 小时内有效）
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + cfg.apiKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ input: input, parameters: {} })
  });
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(mapErr(resp.status, data));
  }
  const out = data.output || {};
  return {
    reply: out.text || '',
    sessionId: out.session_id || sessionId || null,
    usage: data.usage || null
  };
}

function writeSse(res, event, data) {
  res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
}

function parseSseBlock(block) {
  const lines = block.split(/\r?\n/);
  const event = (lines.find((line) => line.startsWith('event:')) || 'event: message').slice(6).trim();
  const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
  if (!data || data === '[DONE]') return { event, done: true };
  try { return { event, data: JSON.parse(data) }; }
  catch (e) { return null; }
}

async function callAppStream(cfg, prompt, sessionId, res) {
  const url = 'https://dashscope.aliyuncs.com/api/v1/apps/' + encodeURIComponent(cfg.appId) + '/completion';
  const input = { prompt: prompt };
  if (sessionId) input.session_id = sessionId;
  const post = (parameters) => fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + cfg.apiKey,
      'Content-Type': 'application/json',
      'X-DashScope-SSE': 'enable'
    },
    body: JSON.stringify({ input: input, parameters: parameters })
  });
  // has_thoughts 请求返回思考过程；少数旧应用不支持该参数时会报 InvalidParameter，去掉后重试一次
  let resp = await post({ incremental_output: true, has_thoughts: true });
  if (!resp.ok) {
    const errData = await resp.json();
    if (/has_thoughts|InvalidParameter/i.test(String(errData.code || '') + String(errData.message || ''))) {
      resp = await post({ incremental_output: true });
      if (!resp.ok) throw new Error(mapErr(resp.status, await resp.json()));
    } else {
      throw new Error(mapErr(resp.status, errData));
    }
  }

  // 用 stream 模式做流式 UTF-8 解码：中文等多字节字符被 TCP 分包切开时，
  // 逐 chunk toString('utf8') 会把切开的字节替换成 � 甚至弄坏 JSON 导致整块被丢。
  // TextDecoder 的 stream:true 会把不完整的字节序列留到下一个 chunk 再拼。
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentSession = sessionId || null;
  let usage = null;
  let chunkCount = 0;
  let charCount = 0;
  let finishReason = '';
  let sentThought = '';
  // 智能体应用会把模型的规划叙述（“用户询问…我需要先检索知识库…”）混在 output.text 里；
  // 真回答从 thoughts 数量增加的边界之后开始（检索/工具执行完）。边界前的文本转投思考通道，
  // 边界后的文本照常流式下发；若出现新边界（多步工具），回滚已下的“回答”重新归入思考。
  let thoughtCount = 0;
  let pendingAnswer = '';
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      try { resp.body.cancel(); } catch (e) { /* 上游已结束则忽略 */ }
    }
  });

  const handleBlock = (parsed, raw) => {
    if (!parsed) {
      // 报文损坏不能静默丢弃：记下原始块，便于排查“回复被截断”类问题
      console.error('[chat] SSE 块解析失败，已丢弃:', JSON.stringify(raw));
      return;
    }
    if (parsed.done || !parsed.data) return;
    const out = parsed.data.output || {};
    // 上游在流中以 code+message 报错（限流、内容审核、应用异常等），必须透出而不是吞掉
    if (parsed.data.code && parsed.data.message) throw new Error(parsed.data.message);
    const text = out.text || '';
    if (out.session_id) currentSession = out.session_id;
    if (parsed.data.usage) usage = parsed.data.usage;
    if (out.finish_reason) finishReason = out.finish_reason;
    // 思考过程：thoughts 可能整段重发也可能增量，按前缀对齐后只发增量，对不齐则整段追加
    const thArr = Array.isArray(out.thoughts) ? out.thoughts : null;
    const thoughts = thArr ? thArr.map((t) => (t && t.thought) || '').join('') : '';
    if (thoughts) {
      const suffix = thoughts.startsWith(sentThought) ? thoughts.slice(sentThought.length) : thoughts;
      if (suffix) { writeSse(res, 'thought', { text: suffix }); sentThought = thoughts; }
    }
    // 思考边界：thoughts 数量增加 → 此前乐观下发的“回答”其实是上一步的规划叙述，回滚并转投思考
    const thCount = thArr ? thArr.length : thoughtCount;
    if (thCount > thoughtCount) {
      thoughtCount = thCount;
      if (pendingAnswer) {
        writeSse(res, 'chunk', { text: '', replace: true, session_id: currentSession });
        writeSse(res, 'thought', { text: '\n\n' + pendingAnswer });
        pendingAnswer = '';
      }
    }
    if (text) {
      pendingAnswer += text;
      writeSse(res, 'chunk', { text: text, session_id: currentSession });
      chunkCount++;
      charCount += text.length;
    }
  };

  for await (const chunk of resp.body) {
    if (clientGone) break;
    buffer += decoder.decode(chunk, { stream: true });
    let m;
    while ((m = buffer.match(/\r?\n\r?\n/)) !== null) {
      const block = buffer.slice(0, m.index);
      buffer = buffer.slice(m.index + m[0].length);
      handleBlock(parseSseBlock(block), block);
    }
  }
  buffer += decoder.decode(); // 冲刷残留的不完整多字节字符
  if (buffer.trim()) handleBlock(parseSseBlock(buffer), buffer);
  writeSse(res, 'done', { session_id: currentSession, usage: usage });
  console.log('[chat] 完成 session=' + currentSession + ' 分片=' + chunkCount
    + ' 字符=' + charCount + ' finish=' + (finishReason || '-'));
}

// ---------- 百炼调用：B. 模型直调（OpenAI 兼容） ----------
async function callModel(cfg, messages) {
  const url = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
  const msgs = cfg.systemPrompt
    ? [{ role: 'system', content: cfg.systemPrompt }].concat(messages)
    : messages;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + cfg.apiKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ model: cfg.model, messages: msgs })
  });
  const data = await resp.json();
  if (!resp.ok) {
    throw new Error(mapErr(resp.status, data));
  }
  const ch = (data.choices && data.choices[0]) || {};
  return {
    reply: (ch.message && ch.message.content) || '',
    sessionId: null,
    usage: data.usage || null
  };
}

// 模型直调的流式版本：OpenAI 兼容接口 stream:true；思考模型（qwen3 等）额外请求
// enable_thinking 并转发 delta.reasoning_content，不支持的模型报错时去掉该参数重试
async function callModelStream(cfg, messages, res) {
  const url = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
  const msgs = cfg.systemPrompt
    ? [{ role: 'system', content: cfg.systemPrompt }].concat(messages)
    : messages;
  const post = (withThinking) => {
    const body = withThinking
      ? { model: cfg.model, messages: msgs, stream: true, enable_thinking: true }
      : { model: cfg.model, messages: msgs, stream: true };
    return fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + cfg.apiKey,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });
  };
  let resp = await post(true);
  if (!resp.ok) {
    const errData = await resp.json();
    if (/enable_thinking|InvalidParameter/i.test(String(errData.code || '') + String(errData.message || ''))) {
      resp = await post(false);
      if (!resp.ok) throw new Error(mapErr(resp.status, await resp.json()));
    } else {
      throw new Error(mapErr(resp.status, errData));
    }
  }

  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let usage = null;
  let chunkCount = 0;
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      try { resp.body.cancel(); } catch (e) { /* 上游已结束则忽略 */ }
    }
  });
  const handleBlock = (block) => {
    const parsed = parseSseBlock(block);
    if (!parsed) {
      console.error('[chat] SSE 块解析失败，已丢弃:', JSON.stringify(block));
      return;
    }
    if (parsed.done || !parsed.data) return;
    if (parsed.data.usage) usage = parsed.data.usage;
    const choice = (parsed.data.choices && parsed.data.choices[0]) || {};
    const reasoning = (choice.delta && choice.delta.reasoning_content) || '';
    if (reasoning) writeSse(res, 'thought', { text: reasoning });
    const text = (choice.delta && choice.delta.content) || '';
    if (text) {
      writeSse(res, 'chunk', { text: text, session_id: null });
      chunkCount++;
    }
  };
  for await (const chunk of resp.body) {
    if (clientGone) break;
    buffer += decoder.decode(chunk, { stream: true });
    let m;
    while ((m = buffer.match(/\r?\n\r?\n/)) !== null) {
      const block = buffer.slice(0, m.index);
      buffer = buffer.slice(m.index + m[0].length);
      handleBlock(block);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) handleBlock(buffer);
  writeSse(res, 'done', { session_id: null, usage: usage });
  console.log('[chat] 完成 mode=model 分片=' + chunkCount);
}

function mapErr(status, data) {
  const code = (data && (data.code || data.error && data.error.code)) || '';
  const msg = (data && (data.message || data.error && data.error.message)) || '';
  if (status === 401 || /InvalidApiKey|Unauthorized/i.test(String(code))) {
    return 'API Key 无效或已失效，请到百炼控制台「API-KEY 管理」重新创建';
  }
  if (/Arrearage|Forbidden/i.test(String(code) + String(msg))) {
    return '账户欠费或额度不足，请检查百炼控制台余额';
  }
  if (/AppNotFound|app.*not.*exist|InvalidParameter/i.test(String(code) + String(msg))) {
    return '应用 ID 不正确，或应用尚未发布（Agent 2.0 应用需先发布才能 API 调用）';
  }
  return '百炼服务返回错误（' + status + '）' + (code ? '：' + code : '') + (msg ? ' - ' + msg : '');
}

// ---------- 真实客户端 IP：反代（nginx / 容器网关）后不能直接用 remoteAddress ----------
// 反代下所有请求的 remoteAddress 都是 127.0.0.1 或网关 IP，直接用会让全站共用一个限流桶：
// 一个人刷满，所有人都被 429。这里只对「可信来源」采信 X-Forwarded-For / X-Real-IP。
function normalizeIp(ip) {
  return String(ip || '').trim().replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '');
}

function ipToLong(ip) {
  const parts = normalizeIp(ip).split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const v = Number(part);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

// 可信来源：支持 CIDR（IPv4）与精确 IP（含 IPv6 字面量）
const TRUSTED_PROXIES = TRUST_PROXY.split(',')
  .map((item) => normalizeIp(item).toLowerCase())
  .filter(Boolean)
  .map((item) => {
    const slash = item.indexOf('/');
    if (slash === -1) return { exact: item, base: null, mask: null };
    const base = ipToLong(item.slice(0, slash));
    const bits = Number(item.slice(slash + 1));
    if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return { exact: null, base, mask };
  })
  .filter(Boolean);

function isTrustedProxy(ip) {
  const host = normalizeIp(ip).toLowerCase();
  if (!host) return false;
  const long = ipToLong(host);
  return TRUSTED_PROXIES.some((rule) =>
    rule.exact !== null ? rule.exact === host : (long !== null && ((long & rule.mask) >>> 0) === (rule.base & rule.mask))
  );
}

// 取真实客户端 IP。只有 TCP 来源是可信反代（TRUST_PROXY）时才采信转发头。
//
// 优先级：X-Real-IP（权威） → X-Forwarded-For 最右侧非可信 → TCP 来源
//
// 【为什么 X-Real-IP 无条件采信，不再判断它是否落在 TRUST_PROXY 网段】
// X-Real-IP 由 nginx 用 $remote_addr 单值覆盖写入，本身就是最终答案，客户端无法伪造。
// 而 TRUST_PROXY 默认包含 RFC1918 全段 —— 如果内网用户的 IP 也是 10.x，
// 再去判断「这个 IP 可不可信」会把所有真实用户都跳过，最后全员退化成 nginx 的 IP，
// 导致限流桶合一、一个人刷满全员 429。所以这里不套用可信网段判断。
//
// X-Forwarded-For 则必须用「最右侧非可信」算法：它是追加语义，客户端自带的伪造前缀
// 会被 proxy_add_x_forwarded_for 原样保留在最左边，从右往左取才安全。
function clientIp(req) {
  const remote = normalizeIp(req.socket && req.socket.remoteAddress);
  // remote 为空（socket 异常/UDS 等拿不到对端地址）时不要直接判成 unknown：
  // 这时 nginx 通常仍会传 X-Real-IP，把它丢了日志里就全是 unknown（无法定位用户）。
  // 可信代理判断只在 remote 有值时才做，空 remote 直接进下面的头解析兜底。
  if (remote && !isTrustedProxy(remote)) return remote;

  // 1) X-Real-IP：nginx 单值覆盖，最可靠
  const realIp = normalizeIp(req.headers['x-real-ip']);
  if (realIp && ipToLong(realIp) !== null) return realIp;

  // 2) XFF：从右往左，取第一个不在可信网段的地址
  const xff = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((item) => normalizeIp(item))
    .filter((item) => item && ipToLong(item) !== null);
  for (let i = xff.length - 1; i >= 0; i--) {
    if (!isTrustedProxy(xff[i])) return xff[i];
  }
  if (xff.length) return xff[0]; // 全部落在可信网段时，取最左侧（原始客户端）
  return remote || 'unknown';
}

// ---------- 对话接口限流：按 IP 滑动窗口，防止第三方页面直接刷对话接口烧百炼配额 ----------
// 窗口与次数都可配：办公网 NAT 后大量客户端共用一个出口 IP，按 IP 计数很容易误伤
const RATE_WINDOW_MS = Math.max(1, Number(process.env.CHAT_RATE_WINDOW || 60)) * 1000;
const RATE_LIMIT = Number(process.env.CHAT_RATE_LIMIT || 120);
const rateBuckets = new Map(); // ip -> 最近请求时间戳
// 后台鉴权失败计数：仅统计失败，成功登录不受影响
const adminLoginBuckets = new Map(); // ip -> 失败时间戳数组
const MAX_CONCURRENT_STREAMS = Math.max(1, Number(process.env.SSE_MAX_CONCURRENT || 50)); // 全局 SSE 并发上限（SSE_MAX_CONCURRENT 可按服务器规格调整），防止高并发撑爆小内存服务器
let activeStreams = 0;

// 限流豁免：共享出口 IP（公司 NAT、反向代理出口、办公网段）可整体放宽或直接跳过
// CHAT_RATE_EXEMPT 填 CIDR/IP，命中的请求不计入限流桶（并发上限仍生效）
const CHAT_RATE_EXEMPT = String(process.env.CHAT_RATE_EXEMPT || '')
  .split(',')
  .map((item) => normalizeIp(item).toLowerCase())
  .filter(Boolean)
  .map((item) => {
    const slash = item.indexOf('/');
    if (slash === -1) return { exact: item, base: null, mask: null };
    const base = ipToLong(item.slice(0, slash));
    const bits = Number(item.slice(slash + 1));
    if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return { exact: null, base, mask, bits, raw: item };
  })
  .filter(Boolean);

function isRateExempt(ip) {
  if (!CHAT_RATE_EXEMPT.length) return false;
  const host = normalizeIp(ip).toLowerCase();
  const long = ipToLong(host);
  return CHAT_RATE_EXEMPT.some((rule) =>
    rule.exact !== null ? rule.exact === host : (long !== null && ((long & rule.mask) >>> 0) === (rule.base & rule.mask))
  );
}

function tooManyRequests(req) {
  if (!(RATE_LIMIT > 0)) return false;
  const ip = clientIp(req);
  if (isRateExempt(ip)) return false;
  const now = Date.now();
  if (rateBuckets.size > 10000) {
    for (const [key, list] of rateBuckets) {
      const alive = list.filter((t) => now - t < RATE_WINDOW_MS);
      if (alive.length) rateBuckets.set(key, alive); else rateBuckets.delete(key);
    }
  }
  const list = (rateBuckets.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (list.length >= RATE_LIMIT) {
    rateBuckets.set(ip, list);
    return true;
  }
  list.push(now);
  rateBuckets.set(ip, list);
  return false;
}

// ---------- 图片代理防护：拒绝本机/内网目标，避免代理被当作 SSRF 跳板 ----------
// 按主机名/IP 字面量判断；域名解析到内网 IP 的绕过手法防不住，严格场景应在反向代理层再做限制
function isBlockedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host.startsWith('::ffff:')) {
    const v4 = host.slice(7);
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(v4) ? isBlockedHost(v4) : true;
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    if (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||   // 运营商 NAT / 云厂商 metadata（100.100.100.200）
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && c === 0) ||    // IETF 保留
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224                                // 组播/保留
    ) return true;
  }
  if (host === '::' || host === '::1') return true;
  if (/^f[cd]/.test(host) || /^fe[89ab]/.test(host)) return true; // IPv6 ULA / link-local
  return false;
}

// ---------- 静态文件 ----------
// 静态资源缓存策略。原来的 no-cache 是「每次都要回源确认」，对内容永不变化的
// 预设图 / 带哈希的构建产物完全没必要 —— 气泡的眨眼动画每 3~5 秒切一次图，
// 一个在线用户一分钟就能产生几十次无意义的图片请求，人多之后全是这种流量。
// 按路径分三类：
//   /assets/*  构建产物，文件名带内容哈希 → 永久缓存（immutable）
//   /presets/* 预设形象图，路径固定、内容不变 → 长缓存（1 天；换图要改文件名/清浏览器缓存）
//   其余（index.html、embed.js 等）→ 仍 no-cache，必须随时拿到新版本，否则改完不生效
function staticCacheControl(reqPath, ext) {
  const p = String(reqPath || '');
  if (p.startsWith('/assets/')) return 'public, max-age=31536000, immutable';
  if (p.startsWith('/presets/')) return 'public, max-age=86400';
  // 非 html 的其余文件同样安全长缓存（目前没有这类文件；留口子避免误伤）
  if (ext && ext !== '.html' && p !== '/embed.js') return 'public, max-age=3600';
  return 'no-cache';
}

function serveFile(res, filePath, reqPath) {
  fs.readFile(filePath, (err, buf) => {
    if (err) { send(res, 404, { error: 'not found' }); return; }
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': staticCacheControl(reqPath, ext),
      'X-Content-Type-Options': 'nosniff'
    };
    if (ext === '.html') {
      // 后台与登录页禁止任何站点 iframe 嵌入：否则白名单里的第三方站点能把后台套进 iframe，
      // 配合点击劫持诱导管理员操作。只有气泡页才允许按白名单放宽。
      const p = String(reqPath || '');
      const isAdminShell = p === '/admin' || p.startsWith('/admin/')
        || p === '/login' || p.startsWith('/login/');
      if (isAdminShell) {
        headers['Content-Security-Policy'] = "frame-ancestors 'none'";
        headers['X-Frame-Options'] = 'DENY';
      } else {
        // 防盗链：配置了嵌入白名单后，气泡页仅允许本站与白名单站点 iframe 展示
        const csp = frameAncestorsCsp(loadConfig());
        if (csp) headers['Content-Security-Policy'] = csp;
      }
    }
    res.writeHead(200, headers);
    res.end(buf);
  });
}

// ---------- 用户令牌校验 ----------
// 从 Authorization: Bearer <token> 取令牌；校验接口按 2xx + 显式失败标志判断。
// 结果按 token 摘要缓存，避免每条 SSE 都打业务系统接口；校验接口异常时不放行。
function extractUserToken(req) {
  const raw = String(req.headers.authorization || '');
  const m = /^Bearer\s+(.+)$/i.exec(raw);
  if (m) return m[1].trim();
  // 兼容裸 token：鲸天网关等系统直接把 token 放在 Authorization / authtoken 头里
  return (raw || String(req.headers.authtoken || '')).trim();
}

async function verifyUserToken(req) {
  if (!USER_AUTH) return { ok: true };
  const token = extractUserToken(req);
  if (!token) return { ok: false, error: '请先登录业务系统后再使用智能助理' };

  const key = crypto.createHash('sha256').update(token).digest('hex');
  const hit = userAuthCache.get(key);
  if (hit && hit.expires > Date.now()) {
    return hit.ok
      ? { ok: true, user: hit.user }
      : { ok: false, error: '登录已失效，请重新登录业务系统' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), USER_AUTH_TIMEOUT_MS);
  try {
    let reqUrl, fetchOpts;
    if (USER_AUTH_PROVIDER === 'ztocc') {
      // 鲸天网关：token 直接当 Authorization 值（无 Bearer 前缀），authtoken 头与 body 里也要带
      reqUrl = USER_AUTH_VERIFY_URL || ZTOCC_VERIFY_URL;
      fetchOpts = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept-Encoding': 'identity',
          'client-Type': 'pc',
          'PlatformCode': ZTOCC_PLATFORM_CODE,
          'authtoken': token,
          'Authorization': token
        },
        body: JSON.stringify({ token })
      };
    } else {
      const url = new URL(USER_AUTH_VERIFY_URL);
      url.searchParams.set(USER_AUTH_QUERY_PARAM, token);
      reqUrl = url;
      fetchOpts = {
        method: 'GET',
        headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' }
      };
    }
    const resp = await fetch(reqUrl, { ...fetchOpts, signal: controller.signal });
    const rawBody = await resp.text();
    let data = null;
    try { data = JSON.parse(rawBody); } catch (e) { data = null; }
    // 区分三类结果，不能一律当「令牌无效」：
    //   ok        = 令牌有效
    //   invalid   = 网关明确拒了（401/403），令牌真的无效 → 可以短缓存
    //   unavailable = 网关自己出问题（5xx）→ 令牌可能完全正常，不能判成无效，
    //                 更不能缓存，否则网关抖十几秒，用户就被踢出去并要求重新登录，
    //                 而重新登录根本没用（令牌本来是对的），排查方向被彻底带偏。
    const upstreamUnavailable = resp.status >= 500;
    let ok = resp.ok;
    if (USER_AUTH_PROVIDER === 'ztocc') {
      // 鲸天网关在 token 有效时返回 200、无效时返回 401/403；
      // 业务体要求加密，明文请求会拿到空 body，但状态码就是身份判定结果。
      ok = resp.status === 200;
      // 若网关偶尔返回可读业务体，以其中 code 为准二次确认，避免误放行。
      if (ok && data && typeof data === 'object' && data.code !== undefined) {
        ok = String(data.code) === '200' && data.success !== false;
      }
    } else if (ok && data && typeof data === 'object') {
      if (data.valid === false || data.success === false) ok = false;
      if (typeof data.code === 'number' && data.code !== 0 && data.code !== 200) ok = false;
      if (typeof data.code === 'string' && data.code !== '200' && data.code !== '0') ok = false;
    }
    const user = USER_AUTH_PROVIDER === 'ztocc'
      ? (data?.data || null)
      : (data && typeof data === 'object' ? (data.user || (data.data && data.data.user) || null) : null);
    // 诊断日志：只在校验失败时打印网关返回的状态码与 body 摘要，成功路径静默。
    // 不打印令牌本身；body 去掉换行并截断，避免把整段密文写进日志。
    if (!ok) {
      const safeBody = rawBody ? rawBody.replace(/\s+/g, ' ').slice(0, 300) : '(空)';
      console.warn('[AUTH] 校验失败 provider=' + (USER_AUTH_PROVIDER || 'generic')
        + ' status=' + resp.status + (upstreamUnavailable ? '（上游不可用，非令牌问题）' : '')
        + ' body=' + safeBody);
    }
    if (ok && USER_AUTH_CACHE_SEC > 0) {
      // 只有成功结果进缓存（给网关挡压力）。
      userAuthCache.set(key, { ok, user, expires: Date.now() + USER_AUTH_CACHE_SEC * 1000 });
      if (userAuthCache.size > 5000) {
        const now = Date.now();
        for (const [k, v] of userAuthCache) if (v.expires <= now) userAuthCache.delete(k);
        if (userAuthCache.size > 5000) userAuthCache.clear();
      }
    } else if (!ok && !upstreamUnavailable && USER_AUTH_CACHE_SEC > 0) {
      // 失败结果只在「网关明确判定无效」时短暂缓存，防止有人拿无效令牌刷网关。
      // 5xx 绝不缓存 —— 那是网关的问题，缓存等于把网关的抖动放大成用户被踢。
      const minTtl = Math.min(USER_AUTH_CACHE_SEC, 10);
      userAuthCache.set(key, { ok, user, expires: Date.now() + minTtl * 1000 });
    }
    if (ok) return { ok: true, user };
    // 网关 5xx：如实告诉前端「认证服务暂时不可用」，不要谎报「登录已失效」。
    // 前者用户知道该等一等，后者会让用户去做无效的重新登录。
    if (upstreamUnavailable) {
      return { ok: false, error: '用户认证服务暂时不可用，请稍后再试', unavailable: true };
    }
    return { ok: false, error: '登录已失效，请重新登录业务系统' };
  } catch (e) {
    // 校验服务不可达 / 超时：不放行，也不缓存失败，恢复后立即可用
    // 同样只在异常时打印，便于区分「网关拒了」和「根本没连上网关」
    console.warn(`[AUTH] 校验异常 provider=${USER_AUTH_PROVIDER || 'generic'} error=${e && e.message ? e.message : String(e)}`);
    return { ok: false, error: '用户认证服务暂时不可用，请稍后再试' };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 主服务 ----------
// 分端口时：公共端口只留气泡/对话，后台页面与后台接口只在管理端口响应
function isAdminPath(pathname, method) {
  return pathname === '/admin' || pathname.startsWith('/admin/')
    || pathname === '/login' || pathname.startsWith('/login/')
    || pathname.startsWith('/api/auth/')
    || pathname.startsWith('/api/admin/')
    || pathname === '/api/upload'
    || (pathname === '/api/sidebar' && method !== 'GET');
}

// 访问日志：纯记录，不做任何判断。域名/协议只作为日志字段展示，
// 不参与路由、鉴权、限流等任何逻辑判断（限流用 IP，见 clientIp）。
// ACCESS_LOG=0 可关闭；健康检查（/api/ping）默认不记，避免把日志刷满。
const ACCESS_LOG = !/^(0|false|no|off)$/i.test(String(process.env.ACCESS_LOG || ''));
const ACCESS_LOG_SKIP_PING = !/^(0|false|no|off)$/i.test(String(process.env.ACCESS_LOG_SKIP_PING || '1'));

// 访问日志里的「用户」标识：从本次请求的令牌（Authorization / authtoken 头）算出
// 摘要，再到 userAuthCache 里取校验通过时缓存下来的 user 对象，挑一个可读的显示名。
// 取不到（未登录 / 静态资源 / 没带令牌 / 缓存已过期）就返回空串，日志里不占位。
// 不打印令牌本身 —— 令牌是登录凭据，落日志等于把密码写进文件。
function userLabelFromReq(req) {
  try {
    const token = extractUserToken(req);
    if (!token) return '';
    const key = crypto.createHash('sha256').update(token).digest('hex');
    const hit = userAuthCache.get(key);
    if (!hit || !hit.ok || !hit.user) return '';
    const u = hit.user;
    // 鲸天网关返回的 user 字段名不固定，按常见命名依次兜底；只取短字符串，避免把整段对象打进日志
    const pick = (obj, keys) => {
      for (const k of keys) {
        const v = obj && obj[k];
        if (typeof v === 'string' && v.trim() && v.trim().length <= 40) return v.trim();
      }
      return '';
    };
    const name = pick(u, ['realName', 'userName', 'nickName', 'name', 'loginName', 'account', 'userCode']);
    const phone = pick(u, ['phone', 'mobile', 'mobilePhone', 'tel', 'telephone']);
    const id = pick(u, ['id', 'userId', 'userCode']);
    if (name && phone) return name + '(' + phone + ')';
    if (name) return name;
    if (phone) return phone;
    return id;
  } catch { return ''; }
}

// 访问日志时间戳：本地时间（Dockerfile 里 TZ=Asia/Shanghai）到毫秒，便于直接看时段。
// 之前日志靠 docker logs --timestamps 才带时间，平时 `docker logs -f` 看不到，排障要额外拼参数。
function logTimestamp(ms) {
  const d = new Date(ms);
  const pad = (n, w) => String(n).padStart(w, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1, 2) + '-' + pad(d.getDate(), 2)
    + ' ' + pad(d.getHours(), 2) + ':' + pad(d.getMinutes(), 2) + ':' + pad(d.getSeconds(), 2)
    + '.' + pad(d.getMilliseconds(), 3);
}

function logAccess(req, res, startedAt) {
  if (!ACCESS_LOG) return;
  const reqPath = String(req.url || '').split('?')[0];
  if (ACCESS_LOG_SKIP_PING && reqPath === '/api/ping') return;
  const now = Date.now();
  const ms = now - startedAt;
  const port = req.socket.localPort;
  const plan = ADMIN_ENABLED ? (port === ADMIN_PORT ? 'admin' : 'biz') : 'single';
  // 域名与协议仅用于展示，不参与判断
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '-').split(',')[0].trim() || '-';
  const proto = resolveScheme(req);
  const ip = clientIp(req);
  const user = userLabelFromReq(req);
  console.log('[access] ' + logTimestamp(now) + ' ' + ip + (user ? ' [' + user + ']' : '')
    + ' ' + plan + ':' + port + ' ' + proto + '://' + host
    + ' ' + req.method + ' ' + reqPath + ' ' + res.statusCode + ' ' + ms + 'ms');
}

async function handleRequest(req, res) {
  const startedAt = Date.now();
  res.on('finish', () => logAccess(req, res, startedAt));

  const reqPath = req.url.split('?')[0];
  const onAdminPort = ADMIN_ENABLED && req.socket.localPort === ADMIN_PORT;
  if (ADMIN_ENABLED && !onAdminPort && isAdminPath(reqPath, req.method)) {
    send(res, 404, { error: 'not found' });
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  // 健康检查 / 前端探测连接状态
  if (req.method === 'GET' && req.url.split('?')[0] === '/api/ping') {
    const cfg = loadConfig();
    send(res, 200, {
      success: true,
      mode: isUsableAppId(cfg.appId) ? 'app' : (isUsableModel(cfg.model) ? 'model' : 'none'),
      configured: configReady(cfg),
      appReady: isUsableAppId(cfg.appId) && isUsableKey(cfg.apiKey),
      modelReady: isUsableModel(cfg.model) && isUsableKey(cfg.apiKey),
      authRequired: USER_AUTH
    });
    return;
  }

  // 嵌入脚本口令：配置 embedToken 后，/embed.js 必须带 ?token=口令 才下发，
  // 抄走 script 地址但不知道口令的站点连气泡都加载不出（iframe 层另由 frame-ancestors 白名单把守）
  if (req.method === 'GET' && req.url.split('?')[0] === '/embed.js') {
    const cfg = loadConfig();
    if (cfg.embedToken) {
      let supplied = '';
      try { supplied = new URL(req.url, 'http://localhost').searchParams.get('token') || ''; }
      catch (e) { supplied = ''; }
      const expected = String(cfg.embedToken);
      const ok = supplied.length === expected.length
        && crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
      if (!ok) { send(res, 403, { error: 'invalid embed token' }); return; }
    }
    serveFile(res, path.join(DIST_ROOT, 'embed.js'), '/embed.js');
    return;
  }

  // ---------- 管理后台：钉钉登录 ----------
  if (req.method === 'GET' && req.url.split('?')[0] === '/api/auth/me') {
    const cfg = loadConfig();
    const user = sessionUser(req);
    send(res, 200, {
      success: true,
      loggedIn: Boolean(user),
      user: user ? { id: user.id, name: user.name, avatar: user.avatar } : null,
      dingtalkConfigured: dingtalkReady(cfg),
      corpId: dingtalkCfg(cfg).corpId
    });
    return;
  }

  if (req.method === 'GET' && req.url.split('?')[0] === '/api/auth/dingtalk/url') {
    const cfg = loadConfig();
    if (!dingtalkReady(cfg)) { send(res, 400, { success: false, error: '未配置钉钉登录（dingtalkAppKey / dingtalkAppSecret）' }); return; }
    const redirect = new URL(req.url, 'http://localhost').searchParams.get('redirect') || '/admin';
    if (!redirect.startsWith('/') || redirect.startsWith('//')) { send(res, 400, { success: false, error: 'redirect 必须是站内路径' }); return; }
    const state = crypto.randomBytes(16).toString('hex');
    loginStates.set(state, { redirect: redirect, expires: Date.now() + ADMIN_LOGIN_STATE_TTL_SEC * 1000 });
    setTimeout(() => loginStates.delete(state), ADMIN_LOGIN_STATE_TTL_SEC * 1000);
    // 回调地址按请求来源推导（反代场景读 X-Forwarded-* 与 Host），必须与钉钉开放平台「授权回调地址」完全一致。
    // 域名归前面的 nginx 管，本服务不存域名：nginx 传 Host 即可推导出来。
    //
    // 协议由 resolveScheme 统一判定 —— nginx 是标准模板不传 X-Forwarded-Proto 时，
    // 用 PUBLIC_SCHEME=https 一行配置强制即可（只填协议，不用填域名）。
    // PUBLIC_ORIGIN 只在「连 Host 都传不过来」这种异常情况才需要，正常不用配。
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const scheme = resolveScheme(req);
    const derived = host ? scheme + '://' + host.replace(/:443$/, '') : '';
    const origin = String(process.env.PUBLIC_ORIGIN || derived || ('http://localhost:' + PORT)).replace(/\/+$/, '');
    // 只在「真的可能拼错」时提示，不阻断登录流程
    if (!host && !process.env.PUBLIC_ORIGIN) {
      console.warn('[auth] 推导不出回调域名：反代未传 Host。请检查 nginx 的 proxy_set_header Host $host;');
    } else if (scheme === 'http' && !process.env.PUBLIC_SCHEME && !process.env.PUBLIC_ORIGIN
      && !req.headers['x-forwarded-proto'] && !req.headers['x-forwarded-ssl'] && !req.headers['x-url-scheme']) {
      // 反代没给协议线索，只能按 http 推导。若入口其实是 HTTPS，钉钉会报 redirect_uri 不匹配。
      console.warn('[auth] 回调地址按 http 推导为 ' + origin + '（未收到任何协议线索）');
      console.warn('[auth] 若 nginx 是 HTTPS 入口，在 .env 里加一行 PUBLIC_SCHEME=https 即可，然后 docker compose up -d');
      console.warn('[auth] 也可以在 nginx 模板补 proxy_set_header X-Forwarded-Proto $scheme; 二选一');
    }
    const callbackUrl = origin + '/api/auth/dingtalk/callback';
    send(res, 200, { success: true, url: dingtalk.getQrConnectUrl(callbackUrl, state, dingtalkCfg(cfg).appKey) });
    return;
  }

  if (req.method === 'GET' && req.url.split('?')[0] === '/api/auth/dingtalk/callback') {
    const q = new URL(req.url, 'http://localhost').searchParams;
    const state = q.get('state') || '';
    const saved = loginStates.get(state);
    loginStates.delete(state);
    const backTo = saved && saved.redirect.startsWith('/') && !saved.redirect.startsWith('//') && saved.redirect !== '/login' ? saved.redirect : '/admin';
    const fail = (msg) => {
      res.writeHead(302, { Location: '/login?redirect=' + encodeURIComponent(backTo) + '&error=' + encodeURIComponent(msg) });
      res.end();
    };
    if (!saved) { fail('登录状态已过期，请重新发起'); return; }
    try {
      const cfg = loadConfig();
      const d = dingtalkCfg(cfg);
      if (!dingtalkReady(cfg)) { fail('服务端未配置钉钉登录'); return; }
      const code = String(q.get('code') || '').slice(0, 256); // 授权码长度收口：异常超长输入直接按无效处理
      const user = await dingtalk.getUserByCode(code, d.appKey, d.appSecret);
      if (!inAdminWhitelist(cfg, user)) {
        console.log('[auth] 非白名单登录被拒: ' + user.name + ' (' + user.userId + ')');
        fail('该账号不在管理白名单内');
        return;
      }
      setSessionCookie(req, res, createSession({ id: user.userId, name: user.name, avatar: user.avatar }));
      recordStaffUserId({ id: user.userId, name: user.name });
      console.log('[auth] 扫码登录: ' + user.name + ' (' + user.userId + ')');
      res.writeHead(302, { Location: backTo });
      res.end();
    } catch (e) {
      console.error('[auth] 扫码回调失败:', e.message);
      fail(e.message || '钉钉登录失败');
    }
    return;
  }

  if (req.method === 'POST' && req.url.split('?')[0] === '/api/auth/dingtalk/auto') {
    const cfg = loadConfig();
    if (!dingtalkReady(cfg)) { send(res, 400, { success: false, error: '未配置钉钉登录' }); return; }
    let body;
    try { body = await readBody(req); }
    catch (e) { send(res, 400, { success: false, error: e.message }); return; }
    if (!body.authCode) { send(res, 400, { success: false, error: '缺少 authCode' }); return; }
    const authCode = String(body.authCode).slice(0, 256); // 授权码长度收口
    try {
      const d = dingtalkCfg(cfg);
      const user = await dingtalk.getUserByAuthCode(authCode, d.appKey, d.appSecret);
      if (!inAdminWhitelist(cfg, user)) {
        console.log('[auth] 非白名单免登被拒: ' + user.name + ' (' + user.userId + ')');
        send(res, 403, { success: false, error: '该账号不在管理白名单内' });
        return;
      }
      setSessionCookie(req, res, createSession({ id: user.userId, name: user.name, avatar: user.avatar }));
      recordStaffUserId({ id: user.userId, name: user.name });
      console.log('[auth] 钉钉内免登: ' + user.name + ' (' + user.userId + ')');
      send(res, 200, { success: true, user: { id: user.userId, name: user.name, avatar: user.avatar } });
    } catch (e) {
      console.error('[auth] 免登失败:', e.message);
      send(res, 500, { success: false, error: e.message || '钉钉免登失败' });
    }
    return;
  }

  if (req.method === 'POST' && req.url.split('?')[0] === '/api/auth/logout') {
    destroySession(req);
    clearSessionCookie(req, res);
    send(res, 200, { success: true });
    return;
  }

  // ---------- 管理后台：模型设置（API Key 只写不读） ----------
  if (req.method === 'GET' && req.url.split('?')[0] === '/api/admin/settings') {
    if (!requireAdmin(req, res)) return;
    send(res, 200, { success: true, settings: publicSettings(loadConfig()) });
    return;
  }
  if (req.method === 'POST' && req.url.split('?')[0] === '/api/admin/settings') {
    if (!requireAdmin(req, res)) return;
    let body;
    try { body = await readBody(req); }
    catch (e) { send(res, 400, { success: false, error: e.message }); return; }
    const cfg = loadConfig();
    const mode = body.mode === 'model' ? 'model' : 'app';
    const appId = cleanText(body.appId, 200);
    const model = cleanText(body.model, 200);
    if (mode === 'app' && !appId) { send(res, 400, { success: false, error: '智能体模式必须填写应用 ID' }); return; }
    if (mode === 'model' && !model) { send(res, 400, { success: false, error: '模型直调模式必须填写模型名称' }); return; }
    if (mode === 'app' && !isUsableAppId(appId)) { send(res, 400, { success: false, error: '应用 ID 还是模板占位符，请填百炼控制台上真实的应用 ID' }); return; }
    if (mode === 'model' && !isUsableModel(model)) { send(res, 400, { success: false, error: '模型名还是模板占位符，请填写真实模型名，如 qwen-plus' }); return; }
    cfg.appId = mode === 'app' ? appId : '';
    cfg.model = mode === 'model' ? model : '';
    cfg.systemPrompt = cleanText(body.systemPrompt, 20000);
    // 仅显式传了才更新：saveAi 不带嵌入配置，不能把已配好的口令/白名单意外清掉
    if (body.allowedDomains !== undefined) cfg.allowedDomains = cleanText(body.allowedDomains, 2000);
    if (body.embedToken !== undefined) cfg.embedToken = cleanText(body.embedToken, 100);
    const apiKey = cleanText(body.apiKey, 500);
    // 占位符直接拒掉：否则用户以为保存成功，实际调用报 401，排查方向全错
    if (apiKey && !isUsableKey(apiKey)) {
      send(res, 400, { success: false, error: '这看起来还是模板里的占位符，请填写真实的百炼 API Key（sk- 开头）' });
      return;
    }
    if (apiKey) cfg.apiKey = apiKey;
    if (body.clearApiKey === true) cfg.apiKey = '';
    try {
      fs.writeFileSync(path.join(DATA_DIR, 'config.json.tmp'), JSON.stringify(cfg, null, 2), 'utf-8'); fs.renameSync(path.join(DATA_DIR, 'config.json.tmp'), path.join(DATA_DIR, 'config.json'));;
      send(res, 200, { success: true, settings: publicSettings(cfg) });
    } catch (e) {
      send(res, 500, { success: false, error: '保存失败: ' + (e.message || e) });
    }
    return;
  }

  // ---------- 侧边栏配置中台 ----------
  if (req.method === 'GET' && req.url.split('?')[0] === '/api/sidebar') {
    // 开启用户认证后，业务数据（值班表/下载链接/FAQ）也必须登录才能拿。
    // 但管理后台必须豁免：后台用的是另一套鉴权（X-Admin-Token / 钉钉会话 / 管理端口），
    // 它拿不到业务系统令牌。若这里不放行，后台会读不到数据 —— 而 POST 走的是
    // requireAdmin（另一套鉴权，能通过），于是出现「看不到数据却能保存」，
    // 管理员点一下保存就把值班表/下载/FAQ/人员全清空。
    // 注意不能直接用 isAdmin()：ADMIN_NO_AUTH=1 时它恒为 true，会把 USER_AUTH 整个架空。
    // 但管理端口（ADMIN_PORT 独立端口）上的请求必须放行 —— 那个端口默认只绑 127.0.0.1，
    // 网络层可达性本身就是隔离手段（README 推荐的部署形态）。少了这条，
    // ADMIN_NO_AUTH=1 + ADMIN_TOKEN 为空时后台读不到配置，前端会弹「输入管理令牌」却无从输入。
    if (USER_AUTH && !onAdminPort && !hasAdminCredential(req)) {
      const auth = await verifyUserToken(req);
      if (!auth.ok) {
        // 未登录：只下发机器人外观（名称 / 头像 / 悬浮按钮图），一行业务数据都不给。
        // 原先这里直接 401，气泡端 loadSidebar() 收到 401 就 `if (!config.ok) return` 静默放弃，
        // sidebar 保持无 brand 的初值，模板里的 `brand?.name || '小冷'` / `avatar || 'AI'`
        // 统统走兜底 —— 表现就是「后台改完机器人形象不生效」，而前后端一个字都不报错，
        // 运维对着一个已经保存成功的配置查半天。
        // 外观本身不含任何业务信息，没必要挡在业务鉴权后面；值班表 / 下载链接 / FAQ /
        // 人员名单仍然只有登录后才给（见下方分支）。authed:false 让前端知道这是降级响应。
        const pub = loadSidebar();
        send(res, 200, { success: true, authed: false, config: { brand: pub.brand || {} } });
        return;
      }
    }
    const sb = loadSidebar();
    // 公共端只下发气泡需要的字段；管理员才拿 isAdmin/userId
    const config = isAdmin(req) ? sb : {
      ...sb,
      staff: (Array.isArray(sb.staff) ? sb.staff : []).map((item) => ({
        name: item.name || '',
        dingtalkId: item.dingtalkId || ''
      }))
    };
    send(res, 200, { success: true, config: config, today: todayDuty(sb) });
    return;
  }
  if (req.method === 'POST' && req.url.split('?')[0] === '/api/sidebar') {
    if (!requireAdmin(req, res)) return;
    let body;
    try { body = await readBody(req); }
    catch (e) { send(res, 400, { success: false, error: e.message }); return; }
    const sb = body.config || {};
    sb.onDuty = sb.onDuty || { byDate: {}, byWeekday: {} };
    sb.downloads = Array.isArray(sb.downloads)
      ? sb.downloads.map((item) => ({
          name: cleanText(item && item.name, 50),
          url: cleanText(item && item.url, 500),
          // 下载方式多选：qr=扫码下载 direct=直接下载；旧数据无该字段时默认两种都开
          methods: Array.isArray(item && item.methods)
            ? (item.methods.filter((m) => m === 'qr' || m === 'direct'))
            : ['qr', 'direct']
        }))
        .filter((item) => item.name || item.url)
      : [];
    sb.faq = Array.isArray(sb.faq) ? sb.faq : [];
    // 人员设置：姓名与钉钉号，前端聊天窗口据此唤起钉钉单聊；isAdmin 勾选后可登录管理后台
    sb.staff = Array.isArray(sb.staff)
      ? sb.staff.map((item) => ({
          name: cleanText(item && item.name, 50),
          dingtalkId: cleanText(item && item.dingtalkId, 100),
          isAdmin: Boolean(item && item.isAdmin),
          userId: cleanText(item && item.userId, 100)
        }))
        .filter((item) => item.name || item.dingtalkId)
      : [];
    // 机器人形象：名称、头像与悬浮按钮图（均可为图片 URL 或文字/表情；悬浮按钮图留空时沿用头像）
    const brand = (sb.brand && typeof sb.brand === 'object') ? sb.brand : {};
    sb.brand = { name: cleanText(brand.name, 30), avatar: cleanText(brand.avatar, 500), launcher: cleanText(brand.launcher, 500) };
    try {
      fs.writeFileSync(path.join(DATA_DIR, 'sidebar.json.tmp'), JSON.stringify(sb, null, 2), 'utf-8'); fs.renameSync(path.join(DATA_DIR, 'sidebar.json.tmp'), path.join(DATA_DIR, 'sidebar.json'));;
      send(res, 200, { success: true, config: sb, today: todayDuty(sb) });
    } catch (e) {
      send(res, 500, { success: false, error: '保存失败: ' + (e.message || e) });
    }
    return;
  }

  // ---------- 图片上传（机器人头像 / 悬浮按钮图等，请求体即原始图片字节） ----------
  if (req.method === 'POST' && req.url.split('?')[0] === '/api/upload') {
    if (!requireAdmin(req, res)) return;
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const ext = UPLOAD_TYPES[type];
    if (!ext) { send(res, 400, { success: false, error: '仅支持 PNG / JPG / GIF / WebP 图片' }); return; }
    let buf;
    try { buf = await readBodyRaw(req, MAX_UPLOAD_MB * 1024 * 1024, '图片不能超过 ' + MAX_UPLOAD_MB + 'MB'); }
    catch (e) { send(res, 400, { success: false, error: e.message }); return; }
    if (!buf.length) { send(res, 400, { success: false, error: '上传内容为空' }); return; }
    const filename = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex') + ext;
    try {
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      fs.writeFileSync(path.join(UPLOAD_DIR, filename), buf);
      console.log('[upload] 保存图片 ' + filename + '（' + buf.length + ' 字节）');
      send(res, 200, { success: true, url: '/uploads/' + filename });
    } catch (e) {
      send(res, 500, { success: false, error: '写入文件失败: ' + (e.message || e) });
    }
    return;
  }

  // 上传图片静态服务：文件名本身含随机串，改图即换名，可永久缓存
  if (req.method === 'GET' && req.url.split('?')[0].startsWith('/uploads/')) {
    let relative = '';
    try { relative = decodeURIComponent(req.url.split('?')[0].slice('/uploads/'.length)); }
    catch (e) { relative = ''; }
    if (!UPLOAD_NAME_RE.test(relative)) { send(res, 404, { error: 'not found' }); return; }
    const filePath = path.join(UPLOAD_DIR, relative);
    if (filePath.startsWith(UPLOAD_DIR + path.sep) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'public, max-age=31536000, immutable'
      });
      fs.createReadStream(filePath).pipe(res);
    } else {
      send(res, 404, { error: 'not found' });
    }
    return;
  }

  // 对话流式接口：智能体应用与模型直调两种模式均支持
  if (req.method === 'POST' && req.url.split('?')[0] === '/api/chat/stream') {
    if (tooManyRequests(req)) { send(res, 429, { success: false, error: '请求过于频繁，请稍后再试' }); return; }
    const auth = await verifyUserToken(req);
    if (!auth.ok) { send(res, 401, { success: false, error: auth.error }); return; }
    // 全局并发上限：超过直接 429，避免高并发把服务器内存/CPU 拖垮
    if (activeStreams >= MAX_CONCURRENT_STREAMS) { send(res, 429, { success: false, error: '当前咨询人数较多，请稍等几秒再试' }); return; }
    activeStreams++;
    // 单条流最长 SSE_TIMEOUT_SEC 秒，防止长连接堆积
    const streamTimeout = setTimeout(() => { try { res.end(); } catch (e) { /* 忽略 */ } }, SSE_TIMEOUT_SEC * 1000);
    let released = false;
    let heartbeat = null;
    const releaseStream = () => {
      if (released) return;
      released = true;
      activeStreams = Math.max(0, activeStreams - 1);
      clearTimeout(streamTimeout);
      if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
    };
    res.on('close', releaseStream);
    res.on('finish', releaseStream);
    const cfg = loadConfig();
    let body;
    try { body = await readBody(req); }
    catch (e) { send(res, 400, { success: false, error: e.message }); return; }
    const prompt = body.prompt || (body.messages && body.messages.length
      ? body.messages[body.messages.length - 1].content : '');
    if (!prompt) { send(res, 400, { success: false, error: '缺少提问内容' }); return; }
    const mode = cfg.appId ? 'app' : (cfg.model ? 'model' : 'none');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      // 关键：nginx 见到这个头会对本条响应禁用 proxy_buffering，
      // 不需要在前置 nginx 里写 proxy_buffering off（很多公司的标准模板不让改）。
      // 不加的话，nginx 会把 SSE 攒满缓冲区才吐给浏览器，表现是「转很久然后一次性刷出全文」。
      'X-Accel-Buffering': 'no'
    });
    writeSse(res, 'ready', { mode: mode });
    // 心跳：模型「思考」阶段可能几十秒不吐任何字节，而 nginx 的 proxy_read_timeout
    // 默认 60 秒、网关/LB 通常也是 60s，会先把连接掐掉，前端看到的是「无响应/断流」。
    // 每 15 秒写一个 SSE 注释行（以 ':' 开头，客户端会忽略）保持连接活跃。
    heartbeat = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (e) { /* 连接已断，交给 close 回收 */ }
    }, 15000);
    if (heartbeat.unref) heartbeat.unref();
    console.log('[chat] 收到提问 (' + mode + '):', prompt.slice(0, 120).replace(/\s+/g, ' '));
    try {
      if (!isUsableKey(cfg.apiKey)) {
        throw new Error('未配置有效的 API Key，请打开管理后台「模型设置」填写真实 Key（模板里的 sk-你的百炼APIKey 是占位符，不能直接用）');
      }
      if (mode === 'app') {
        await callAppStream(cfg, String(prompt).slice(0, 4000), body.session_id || null, res);
      } else if (mode === 'model') {
        const messages = ((Array.isArray(body.messages) && body.messages.length)
          ? body.messages
          : [{ role: 'user', content: prompt }])
          .slice(-20)
          .map(m => ({ role: m.role, content: String(m.content || '').slice(0, 2000) }));
        await callModelStream(cfg, messages, res);
      } else {
        throw new Error('config.json 中 appId 与 model 均未配置，请在管理后台选择接入模式');
      }
    } catch (e) {
      console.error('[chat] 流式请求失败:', e.message);
      writeSse(res, 'error', { error: e.message || '请求百炼失败' });
    }
    res.end();
    return;
  }

  // 对话接口
  if (req.method === 'POST' && req.url.split('?')[0] === '/api/chat') {
    if (tooManyRequests(req)) { send(res, 429, { success: false, error: '请求过于频繁，请稍后再试' }); return; }
    const auth = await verifyUserToken(req);
    if (!auth.ok) { send(res, 401, { success: false, error: auth.error }); return; }
    const cfg = loadConfig();
    if (!isUsableKey(cfg.apiKey)) {
      send(res, 200, { success: false, error: '未配置有效的 API Key，请在管理后台「模型设置」填写真实 Key' });
      return;
    }
    let body;
    try { body = await readBody(req); }
    catch (e) { send(res, 400, { success: false, error: e.message }); return; }

    const prompt = body.prompt || (body.messages && body.messages.length
      ? body.messages[body.messages.length - 1].content : '');
    if (!prompt) { send(res, 400, { success: false, error: '缺少提问内容' }); return; }

    try {
      let out;
      if (cfg.appId) {
        out = await callApp(cfg, prompt, body.session_id || null);
      } else if (cfg.model) {
        out = await callModel(cfg, body.messages || [{ role: 'user', content: prompt }]);
      } else {
        send(res, 200, { success: false, error: 'config.json 中 appId 与 model 均未配置，请二选一填写' });
        return;
      }
      send(res, 200, {
        success: true,
        reply: out.reply,
        session_id: out.sessionId,
        mode: cfg.appId ? 'app' : 'model',
        usage: out.usage
      });
    } catch (e) {
      send(res, 200, { success: false, error: e.message || '请求百炼失败' });
    }
    return;
  }

  // 图片代理下载（本地开发用）：浏览器跨域拉图受限，由服务端转发解决
  if (req.method === 'GET' && req.url.split('?')[0] === '/api/imgproxy') {
    let target;
    try { target = new URL(new URL(req.url, 'http://localhost').searchParams.get('url') || ''); }
    catch (e) { target = null; }
    if (!target || !/^https?:$/.test(target.protocol)) { send(res, 400, { error: 'url 参数缺失或非法' }); return; }
    const MAX_IMAGE_BYTES = MAX_IMAGE_MB * 1024 * 1024;
    try {
      let current = target;
      let r = null;
      // 手动跟随重定向：每一跳都重新校验，避免 302 到内网绕过黑名单
      for (let hop = 0; hop <= IMGPROXY_MAX_HOPS; hop++) {
        const port = current.port ? Number(current.port) : (current.protocol === 'https:' ? 443 : 80);
        if (!/^https?:$/.test(current.protocol) || (port !== 80 && port !== 443)) {
          send(res, 403, { error: '仅允许代理 80/443 端口的 HTTP(S) 图片' });
          return;
        }
        if (isBlockedHost(current.hostname)) {
          send(res, 403, { error: '不允许代理内网或本机地址' });
          return;
        }
        r = await fetch(current, { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0 bailian-proxy' } });
        const location = r.headers.get('location');
        if (!location || ![301, 302, 303, 307, 308].includes(r.status)) break;
        current = new URL(location, current);
      }
      if (r.status >= 300 && r.status < 400) { send(res, 502, { error: '重定向次数过多' }); return; }
      if (!r.ok) { send(res, 502, { error: '源站返回 ' + r.status }); return; }
      const ct = r.headers.get('content-type') || '';
      if (!/^image\//i.test(ct)) { send(res, 502, { error: '源站返回的不是图片' }); return; }
      const declared = Number(r.headers.get('content-length') || 0);
      if (declared > MAX_IMAGE_BYTES) { send(res, 413, { error: '图片过大' }); return; }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > MAX_IMAGE_BYTES) { send(res, 413, { error: '图片过大' }); return; }
      res.writeHead(200, {
        'Content-Type': ct,
        'Content-Length': buf.length,
        'Cache-Control': 'public, max-age=' + IMGPROXY_CACHE_SEC,
        'X-Content-Type-Options': 'nosniff',
        'X-Img-Proxy': 'bailian'
      });
      res.end(buf);
    } catch (e) {
      send(res, 502, { error: '拉取图片失败: ' + (e.message || e) });
    }
    return;
  }

  // Vue SPA 与 embed.js
  if (req.method === 'GET') {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
    catch (e) { send(res, 400, { error: 'invalid URL' }); return; }
    if (pathname.startsWith('/api/')) { send(res, 404, { error: 'not found' }); return; }
    const relative = path.normalize(pathname).replace(/^([/\\])+/, '');
    const filePath = path.join(DIST_ROOT, relative);
    if (!filePath.startsWith(DIST_ROOT + path.sep) && filePath !== DIST_ROOT) {
      send(res, 403, { error: 'forbidden' });
      return;
    }
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      serveFile(res, filePath, pathname);
      return;
    }
    if (path.extname(pathname)) { send(res, 404, { error: 'not found' }); return; }
    const indexPath = path.join(DIST_ROOT, 'index.html');
    if (!fs.existsSync(indexPath)) {
      send(res, 503, { error: '前端尚未构建，请先运行 pnpm build' });
      return;
    }
    serveFile(res, indexPath, pathname);
    return;
  }

  send(res, 404, { error: 'not found' });
}

const server = http.createServer(handleRequest);

if (ADMIN_ENABLED && !ADMIN_NO_AUTH && !ADMIN_TOKEN && !dingtalkReady(loadConfig())) {
  console.error('');
  console.error('  [启动失败] 已开启管理端口（ADMIN_PORT），但没有 ADMIN_TOKEN 或钉钉凭据。');
  console.error('  请至少配置一种后台鉴权后再启动；确认管理口仅内网可达时，');
  console.error('  可显式设置 ADMIN_NO_AUTH=1 跳过鉴权（自行承担暴露风险）。');
  console.error('');
  process.exit(1);
}

if (USER_AUTH && !USER_AUTH_VERIFY_URL && USER_AUTH_PROVIDER !== 'ztocc') {
  console.error('');
  console.error('  [启动失败] USER_AUTH=1 已开启用户认证，但没配 USER_AUTH_VERIFY_URL。');
  console.error('  请填写业务系统的令牌校验接口地址；不接认证请去掉 USER_AUTH 或设为 0。');
  console.error('');
  process.exit(1);
}

if (ADMIN_ENABLED && ADMIN_NO_AUTH) {
  console.warn('');
  console.warn('  [注意] 已设置 ADMIN_NO_AUTH=1，管理后台不做任何鉴权。');
  console.warn('  请确认管理口只绑回环/内网，且公网入口已屏蔽 /admin、/api/admin、/api/auth。');
  console.warn('');
}

server.listen(PORT, () => {
  const cfg = loadConfig();
  // 这里必须用 isUsable* 判断，不能直接读 cfg.appId 的真假 ——
  // 模板里的 "你的智能体应用ID（可选）" 是非空字符串，直接读会打印「接入模式 : 智能体应用 你的智能体应用ID」，
  // 看起来像配好了，实际 configReady() 为 false，一调就失败，排查方向全被带偏。
  const mode = isUsableAppId(cfg.appId) ? '智能体应用 ' + cfg.appId
    : isUsableModel(cfg.model) ? '模型直调 ' + cfg.model
      : cfg.appId || cfg.model ? '占位符未替换（请到后台填真实应用 ID / 模型名）'
        : '未配置（请到后台「模型设置」填写）';
  console.log('');
  console.log('  中通冷链 AI 智能助理 · 百炼代理已启动');
  console.log('  ─────────────────────────────────────────');
  console.log('  气泡地址 : http://localhost:' + PORT + '/');
  console.log('  管理后台 : ' + (ADMIN_ENABLED
    ? 'http://' + (ADMIN_BIND === '0.0.0.0' ? 'localhost' : ADMIN_BIND) + ':' + ADMIN_PORT + '/admin（公共端口已屏蔽）'
    : 'http://localhost:' + PORT + '/admin'));
  console.log('  嵌入脚本 : http://localhost:' + PORT + '/embed.js');
  console.log('  接入模式 : ' + mode);
  console.log('  Key 状态 : ' + (isUsableKey(cfg.apiKey)
    ? '已配置'
    : cfg.apiKey
      ? '是占位符（请到后台填真实 Key）'
      : '未配置'));
  console.log('  ─────────────────────────────────────────');
  const bootCfg = loadConfig();
  const bootAdmins = (Array.isArray(loadSidebar().staff) ? loadSidebar().staff : []).filter((s) => s && s.isAdmin);
  console.log('  管理鉴权 : ' + (ADMIN_NO_AUTH
    ? '已关闭（ADMIN_NO_AUTH=1，仅限内网可达）'
    : dingtalkReady(bootCfg)
      ? bootAdmins.length
        ? '钉钉登录已启用（管理员 ' + bootAdmins.length + ' 人，其余钉钉用户禁止登录）'
        : '钉钉登录已启用（未配置管理员，登录后请到「人员设置」勾选）'
      : ADMIN_TOKEN ? '已启用 ADMIN_TOKEN' : '未启用（仅建议本地/内网使用）'));
  console.log('  对外域名 : ' + (process.env.PUBLIC_ORIGIN
    ? process.env.PUBLIC_ORIGIN + '（PUBLIC_ORIGIN 固定）'
    : '未设置（按反代 Host / X-Forwarded-Host 动态推导，纯后端推荐这样）'));
  console.log('  外部协议 : ' + (process.env.PUBLIC_SCHEME
    ? process.env.PUBLIC_SCHEME + '（PUBLIC_SCHEME 强制）'
    : '按反代头自动识别（nginx 未传 X-Forwarded-Proto 时默认为 http）'));
  console.log('  用户认证 : ' + (!USER_AUTH
    ? '未开启（对话接口匿名可调，仅限本地/内网）'
    : USER_AUTH_PROVIDER === 'ztocc'
      ? '已开启（鲸天网关校验：' + (USER_AUTH_VERIFY_URL || ZTOCC_VERIFY_URL) + '）'
      : '已开启（对话接口必须带业务系统令牌，校验：' + USER_AUTH_VERIFY_URL + '）'));
  console.log('  对话限流 : ' + (RATE_LIMIT > 0
    ? '每 IP ' + RATE_LIMIT + ' 次 / ' + (RATE_WINDOW_MS / 1000) + ' 秒'
    : '未启用'));
  if (CHAT_RATE_EXEMPT.length) {
    console.log('  限流豁免 : ' + CHAT_RATE_EXEMPT.map((r) => (r.exact !== null ? r.exact : r.raw)).join(', '));
  }
  console.log('  后台防爆破: ' + (ADMIN_LOGIN_RATE_LIMIT > 0 ? '每 IP ' + ADMIN_LOGIN_RATE_LIMIT + ' 次失败/分钟' : '未启用'));
  console.log('  可信反代 : ' + TRUST_PROXY);
  console.log('  SSE 并发 : 上限 ' + MAX_CONCURRENT_STREAMS + '，单条流最长 ' + SSE_TIMEOUT_SEC + ' 秒');
  console.log('  体积上限 : 请求体 ' + MAX_BODY_MB + 'MB / 头像 ' + MAX_UPLOAD_MB + 'MB / 图片代理 ' + MAX_IMAGE_MB + 'MB');
  console.log('  后台会话 : 登录态 ' + ADMIN_SESSION_TTL_HOURS + ' 小时');
  console.log('');
});

if (ADMIN_ENABLED) {
  http.createServer(handleRequest).listen(ADMIN_PORT, ADMIN_BIND, () => {
    console.log('  管理监听 : ' + ADMIN_BIND + ':' + ADMIN_PORT + '（公共端口已屏蔽后台路径）');
    // 容器内固定监听 0.0.0.0（否则 docker-proxy 转发不进来），真正的隔离在宿主机绑定地址上。
    // 所以这里只提醒「确认宿主机侧绑定」，不能断言「后台已对外可达」—— 那样在 Docker 部署下是误报。
    if (ADMIN_BIND === '0.0.0.0') {
      if (process.env.DATA_DIR || process.env.DOCKER_CONTAINER) {
        console.log('  [提示] 容器内监听 0.0.0.0 属正常（docker-proxy 需要）。');
        console.log('  宿主机侧的绑定地址决定实际可达范围，用 docker port 或 ss -lntp 确认：');
        console.log('    期望只见 127.0.0.1:' + ADMIN_PORT + ' 或某个内网网卡 IP，不应是 0.0.0.0。');
      } else {
        console.warn('  [警告] 管理口监听 0.0.0.0，同网段/公网均可直连。生产环境请改用具体内网网卡 IP。');
      }
    }
  });
}
