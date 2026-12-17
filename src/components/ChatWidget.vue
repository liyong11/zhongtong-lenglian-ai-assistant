<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { renderMessage } from '../renderMessage.mjs'
import { consumeSseStream } from '../streamResponse.mjs'
import { createLauncherAnim } from '../launcherAnim.js'
import { apiUrl } from '../apiBase.js'

const params = new URLSearchParams(location.search)
// 名称优先级：嵌入方显式传参 title > 后台「机器人形象」配置 > 默认“小冷”
const urlTitle = params.get('title') || ''
const embedded = window.parent !== window
// 父页面来源：优先用 embed.js 写入 URL 的 parent 参数（比 referrer 可靠，不受 Referrer-Policy 影响）
const parentOrigin = (() => {
  try {
    const p = params.get('parent')
    if (p) return new URL(p).origin
    return document.referrer ? new URL(document.referrer).origin : '*'
  } catch { return '*' }
})()

// ---------- 用户令牌认证 ----------
// 服务端开启 USER_AUTH 后，宿主页面登录成功时通过 postMessage 把令牌传进来。
// 令牌只存内存、不写 localStorage；页面刷新后需宿主重新传入。
const authRequired = ref(false)
const authToken = ref('')
const authBlocked = computed(() => authRequired.value && !authToken.value)
let authListener = null

// 同域嵌入（气泡反代到宿主域名下）时，直接读宿主登录态，宿主页面无需改代码。
// 鲸天 jt.ztocc.com 的登录令牌存在 localStorage.MICRO_APP_MAIN_TOKEN_KEY。
function tryReadParentToken() {
  if (!embedded || parentOrigin === '*' || location.origin !== parentOrigin) return
  try {
    const store = window.parent.localStorage
    for (const key of ['MICRO_APP_MAIN_TOKEN_KEY', 'APP_TOKEN_KEY', 'authorization']) {
      const value = store.getItem(key)
      if (value) { authToken.value = value; return }
    }
  } catch { /* 跨域或隐私模式：走 postMessage 通道 */ }
}

// 向宿主索要令牌。postMessage 是一次性投递、没有缓冲：
// 宿主若在 iframe 加载完成前就推过一次，那条消息会直接消失，
// 之后只有「令牌值发生变化」才会再推 —— 用户看到的就是「第一次没认证，刷新才行」。
// 由 iframe 主动发起请求，把单向投递变成请求-应答，从根上消除这个竞态窗口。
function requestToken() {
  if (!embedded) return
  try {
    window.parent.postMessage({ source: 'zto-ai-widget', type: 'auth-request' }, parentOrigin === '*' ? '*' : parentOrigin)
  } catch { /* 跨域异常：忽略，宿主仍可主动 setToken */ }
}

const open = ref(false)
const maximized = ref(false)
const loading = ref(false)
const online = ref(false)
const input = ref('')
const sessionId = ref(null)
const messages = ref([])
const sidebar = ref({ onDuty: { byDate: {}, byWeekday: {} }, faq: [] })
const messageList = ref(null)
const imagePreview = ref('')
let imageClickListener = null

// 全屏/移动端整页嵌入（?mode=full）：直接展开对话窗铺满容器，隐藏最小化/关闭（关掉会让 iframe 空白）
const full = params.get('mode') === 'full'

// 每 30 秒跳动一次，让“今日值班”跨零点后能重新计算
const nowTick = ref(Date.now())
let clockTimer = 0
const today = computed(() => {
  const now = new Date(nowTick.value)
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
  const weekday = `周${'日一二三四五六'[now.getDay()]}`
  const duty = sidebar.value.onDuty || {}
  return { date, weekday, staff: duty.byDate?.[date] || duty.byWeekday?.[weekday] || [] }
})
const quickQuestions = computed(() => (sidebar.value.faq || []).slice(0, 5))
// 常用下载（后台「下载汇总」配置）：条目只放一个下载按钮，点击弹出「扫码 / 直链」下载弹窗；
// 弹窗内容仍受后台方式勾选控制，旧数据无字段默认两种都展示
const downloads = computed(() => (sidebar.value.downloads || []).filter(item => item && item.name))
const hasMethod = (item, method) => !Array.isArray(item.methods) || item.methods.includes(method)
const dlPreview = ref(null)
const dlQrImage = ref('')
async function openDownload(item) {
  if (!item.url) return
  dlPreview.value = item
  dlQrImage.value = ''
  if (!hasMethod(item, 'qr')) return
  try {
    const QRCode = await import('qrcode')
    dlQrImage.value = await QRCode.toDataURL(item.url, { width: 512, margin: 2, color: { dark: '#0f1f2d' } })
  } catch { /* 生成失败时弹窗内隐藏二维码区，保留直链按钮 */ }
}
function closeDownload() {
  dlPreview.value = null
  dlQrImage.value = ''
}

// 机器人形象：名称与头像（头像为图片 URL 时渲染图片，否则渲染文字/表情）
const title = computed(() => urlTitle || sidebar.value.brand?.name || '小冷')
const avatar = computed(() => String(sidebar.value.brand?.avatar || '').trim())
const avatarIsImage = computed(() => /^(https?:|data:image|\/(?:uploads|presets)\/)/i.test(avatar.value))
const avatarText = computed(() => avatar.value || 'AI')
// 悬浮按钮图：单独配置时优先，否则沿用头像
const launcher = computed(() => String(sidebar.value.brand?.launcher || '').trim())
const launcherIsImage = computed(() => /^(https?:|data:image|\/(?:uploads|presets)\/)/i.test(launcher.value) || (!launcher.value && avatarIsImage.value))
const launcherImage = computed(() => launcher.value || avatar.value)
const launcherText = computed(() => launcher.value || avatarText.value)

// 眨眼帧：与 launcher 图同目录的 -half（半眯）/-blink（全闭）后缀文件，预加载成功才启用
const halfImage = computed(() => launcherIsImage.value ? launcherImage.value.replace(/(\.\w+)$/, '-half$1') : '')
const blinkImage = computed(() => launcherIsImage.value ? launcherImage.value.replace(/(\.\w+)$/, '-blink$1') : '')
const halfReady = ref(false)
const blinkReady = ref(false)
const blinkPhase = ref('') // '' 睁眼 | 'half' 半眯 | 'blink' 全闭
const launcherSrc = computed(() => {
  if (blinkPhase.value === 'half' && halfReady.value) return halfImage.value
  if (blinkPhase.value === 'blink' && blinkReady.value) return blinkImage.value
  return launcherImage.value
})
let blinkTimer = 0
function playBlink() {
  // 睁→半眯→全闭→半眯→睁，渐变序列比单帧硬切柔和；20% 概率连眨两下
  const seq = halfReady.value ? ['half', 'blink', 'half'] : ['blink']
  const durations = halfReady.value ? [70, 110, 70] : [180]
  let i = 0
  const step = () => {
    if (i < seq.length) {
      blinkPhase.value = seq[i]
      setTimeout(step, durations[i]); i++
    } else {
      blinkPhase.value = ''
      if (Math.random() < 0.2) setTimeout(playBlink, 240)
    }
  }
  step()
}
function scheduleBlink() {
  blinkTimer = setTimeout(() => {
    if (blinkReady.value && canLauncherAnim.value) playBlink()
    scheduleBlink()
  }, 3000 + Math.random() * 2500)
}

// 人员钉钉号映射：{ 姓名: 钉钉号 }，配置后点击姓名可唤起钉钉单聊
const staffMap = computed(() => {
  const map = {}
  for (const item of sidebar.value.staff || []) {
    if (item?.name && item?.dingtalkId) map[item.name] = item.dingtalkId
  }
  return map
})
function dingtalkLink(name) {
  const id = staffMap.value[name]
  return id ? `dingtalk://dingtalkclient/action/sendmsg?dingtalk_id=${encodeURIComponent(id)}` : ''
}

function notify(state) {
  if (!embedded) return
  if (state === 'collapsed') {
    // 收回小框：球回到 CSS 默认位置（由外层 iframe 定位决定），下次按下重新展开
    launcherPos.value = null
    expandReady = false
  }
  window.parent.postMessage({ source: 'zto-ai-widget', type: 'resize', state }, parentOrigin)
}

// ---------- 悬浮球拖动：按住拖换位，松手停在原处（不吸附）并按站点记忆；位移小于阈值视为点击 ----------
// 嵌入模式：pointerdown 即请外层把 iframe 展开为全屏透明层（expand 回告后坐标系=宿主视口），
// 拖动全程在 iframe 内部原生进行（无跨文档逐帧转发，零延迟零漂移）；松手吸附后上报球位并收回小框。
const LAUNCHER_SIZE = 64
const LAUNCHER_MARGIN = 8
const launcherEl = ref(null)
const launcherMarkEl = ref(null)
const launcherHover = ref(false)
let launcherAnim = null
const canLauncherAnim = computed(() =>
  launcherIsImage.value && !reduceMotion && !open.value && !launcherHidden.value && !launcherHiding.value && !launcherDragging.value
)
const launcherPos = ref(null) // { left, bottom }；null 时走 CSS 默认位置
const launcherDragging = ref(false)
let launcherDrag = null
let launcherClickSuppressed = false
let expandReady = false // 嵌入模式：外层已把 iframe 展开为全屏，可在内部原生拖动
let expandListener = null
const launcherStyle = computed(() => launcherPos.value
  ? { left: `${launcherPos.value.left}px`, right: 'auto', bottom: `${launcherPos.value.bottom}px` }
  : null)
function clampLauncher(left, bottom) {
  return {
    left: Math.min(Math.max(left, LAUNCHER_MARGIN), window.innerWidth - LAUNCHER_SIZE - LAUNCHER_MARGIN),
    bottom: Math.min(Math.max(bottom, LAUNCHER_MARGIN), window.innerHeight - LAUNCHER_SIZE - LAUNCHER_MARGIN),
  }
}
function onLauncherDown(event) {
  if (launcherDrag || (event.pointerType === 'mouse' && event.button !== 0)) return
  if (launcherAnim) launcherAnim.cancel() // 拖动/打开前停止待机动画，避免与外层状态机冲突
  launcherClickSuppressed = false // 新手势开始：清除上次拖动遗留的点击抑制，避免吞掉正常点击
  const rect = launcherEl.value.getBoundingClientRect()
  launcherDrag = {
    startX: event.clientX,
    startY: event.clientY,
    offsetInX: event.clientX - rect.left,
    offsetInY: event.clientY - rect.top,
    moved: false,
  }
  try { launcherEl.value.setPointerCapture(event.pointerId) } catch { /* 合成事件无活动 pointer：拖拽逻辑照常 */ }
}
function onLauncherMove(event) {
  if (!launcherDrag) return
  if (!launcherDrag.moved && Math.hypot(event.clientX - launcherDrag.startX, event.clientY - launcherDrag.startY) < 5) return
  if (!launcherDrag.moved) {
    launcherDrag.moved = true
    launcherDragging.value = true
    if (embedded) {
      // 真正开始拖动才请外层展开全屏（点击路径不展开，无闪烁）；expand 回告后首帧按指针位置补偿
      expandReady = false
      window.parent.postMessage({ source: 'zto-ai-widget', type: 'prepare' }, parentOrigin)
    }
  }
  if (embedded && !expandReady) return // 等 expand 回告
  const pos = clampLauncher(event.clientX - launcherDrag.offsetInX, window.innerHeight - (event.clientY - launcherDrag.offsetInY) - LAUNCHER_SIZE)
  launcherPos.value = pos
}
function onLauncherUp() {
  if (!launcherDrag) return
  const moved = launcherDrag.moved
  launcherDrag = null
  if (!moved) return // 原地松手：交给 click 打开对话
  launcherClickSuppressed = true
  if (!launcherPos.value) { launcherDragging.value = false; return } // expand 未到达即松手：位置未变，仅抑制误点击
  // 不吸附：球停在用户松手的位置（已钳位不出视口），按站点记忆
  if (embedded) {
    window.parent.postMessage({ source: 'zto-ai-widget', type: 'launcher-pos', left: launcherPos.value.left, bottom: launcherPos.value.bottom }, parentOrigin)
    notify('collapsed')
  } else {
    try { localStorage.setItem('zto-launcher-pos', JSON.stringify(launcherPos.value)) } catch {}
  }
  requestAnimationFrame(() => { launcherDragging.value = false })
}
function onLauncherClick() {
  if (launcherClickSuppressed) { launcherClickSuppressed = false; return }
  if (launcherHiding.value || launcherHidden.value) return // 隐藏过程中/已隐藏：不再打开对话
  openChat()
}
// 隐藏悬浮球：仅当前页面生效（不持久化），刷新后重新出现；消失带收缩淡出动画
const launcherHidden = ref(false)
const launcherHiding = ref(false)
function hideLauncher() {
  if (launcherHiding.value || launcherHidden.value) return
  launcherHiding.value = true
  launcherDrag = null // 取消进行中的拖动
  open.value = false // 保险：若点击被误触发了打开，一并关闭，避免聊天窗残留
  setTimeout(() => {
    launcherHidden.value = true
    if (embedded) window.parent.postMessage({ source: 'zto-ai-widget', type: 'hide' }, parentOrigin)
  }, 220)
}
function restoreLauncherPos(attempt = 0) {
  // 嵌入模式：悬浮球位置由外层 embed.js 记忆与移动，iframe 内保持默认右下角
  if (embedded) return
  // 视口尚未就绪（如隐藏面板加载）时钳位会得到负坐标，延迟重试
  if (window.innerWidth < 200 || window.innerHeight < 200) {
    if (attempt < 5) setTimeout(() => restoreLauncherPos(attempt + 1), 300)
    return
  }
  try {
    const saved = JSON.parse(localStorage.getItem('zto-launcher-pos') || 'null')
    if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.bottom)) {
      launcherPos.value = clampLauncher(saved.left, saved.bottom)
    }
  } catch { /* 无记忆或隐私模式：走默认右下角 */ }
}
function openChat() {
  if (launcherAnim) launcherAnim.cancel() // 打开前停止待机动画，避免动画扩框覆盖聊天窗
  tryReadParentToken() // 每次打开都刷新一次，覆盖宿主重新登录/续期
  // 跨域嵌入时再向宿主索要一次令牌：
  // 用户点开就是为了用，此刻必须拿到最新登录态。也覆盖「宿主令牌在 iframe 加载后才写入」的情况。
  requestToken()
  open.value = true
  if (!messages.value.length) messages.value.push(makeWelcome())
  notify(maximized.value ? 'maximized' : 'open')
  // 恢复的历史记录默认停在顶部，而用户打开气泡是想看最新一条 ——
  // 展开后再滚到底。等两帧：一帧让 chat-window 的 v-if 渲染出来，
  // 一帧让 .message-list 拿到真实高度（否则 scrollHeight 还是 0）。
  scrollToLatest()
}
async function scrollToLatest() {
  await nextTick()
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
  await scrollToBottom()
}

// ---------- 聊天窗拖动：按住标题栏移动位置；standalone 直接改窗口 left/bottom，嵌入转发给外层移动 iframe ----------
const chatPos = ref(null) // standalone 拖动后的窗口位置 { left, bottom }；null 走默认
const chatWindowStyle = computed(() => {
  if (embedded || maximized.value) return null // 嵌入窗口铺满 iframe（位置外层管）、最大化全屏，均由 CSS 控制
  if (chatPos.value) return { left: `${chatPos.value.left}px`, right: 'auto', bottom: `${chatPos.value.bottom}px` }
  return null
})
let chatDrag = null
function onChatHeaderDown(event) {
  if (maximized.value || (event.pointerType === 'mouse' && event.button !== 0)) return
  if (event.target.closest('button, a, input, textarea')) return // 标题栏按钮/链接不启动拖动
  const rect = event.currentTarget.closest('.chat-window').getBoundingClientRect()
  chatDrag = {
    startX: event.clientX, startY: event.clientY,
    startLeft: rect.left, startBottom: window.innerHeight - rect.top - rect.height,
    w: rect.width, h: rect.height, moved: false,
  }
  try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* 合成事件无活动 pointer */ }
  if (embedded) {
    window.parent.postMessage({ source: 'zto-ai-widget', type: 'chat-drag', state: 'start', sX: event.screenX, sY: event.screenY }, parentOrigin)
  }
}
function onChatHeaderMove(event) {
  if (!chatDrag) return
  if (!chatDrag.moved && Math.hypot(event.clientX - chatDrag.startX, event.clientY - chatDrag.startY) < 4) return
  chatDrag.moved = true
  if (embedded) {
    window.parent.postMessage({ source: 'zto-ai-widget', type: 'chat-drag', state: 'move', sX: event.screenX, sY: event.screenY }, parentOrigin)
    return
  }
  chatPos.value = {
    left: Math.min(Math.max(chatDrag.startLeft + event.clientX - chatDrag.startX, 8), Math.max(8, window.innerWidth - chatDrag.w - 8)),
    bottom: Math.min(Math.max(chatDrag.startBottom - (event.clientY - chatDrag.startY), 8), Math.max(8, window.innerHeight - chatDrag.h - 8)),
  }
}
function onChatHeaderUp() {
  if (!chatDrag) return
  const moved = chatDrag.moved
  chatDrag = null
  if (embedded) {
    window.parent.postMessage({ source: 'zto-ai-widget', type: 'chat-drag', state: 'end' }, parentOrigin)
    return
  }
  if (moved && chatPos.value) {
    try { localStorage.setItem('zto-chat-pos', JSON.stringify(chatPos.value)) } catch { /* 隐私模式 */ }
  }
}
// standalone 打开时恢复上次拖动的位置
try {
  const saved = JSON.parse(localStorage.getItem('zto-chat-pos') || 'null')
  if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.bottom)) chatPos.value = saved
} catch { /* 无记忆 */ }

// 欢迎消息：文本下内嵌「常用下载 / 常见问题」可点按钮（welcome 标记驱动模板渲染）
function makeWelcome(text = `你好，我是${title.value}。可以问我订单查询、异常处理和操作指引。`) {
  return { role: 'assistant', content: text, welcome: true }
}

// ---------- 会话历史持久化 ----------
// 刷新/重建 iframe 后保留对话，避免「会话直接没了」。按令牌摘要分桶，不同登录用户互不串台。
// 只保存渲染需要的字段；pending/done/animationId 是流式动画的运行时状态，恢复时统一当作已完成。
const CHAT_HISTORY_PREFIX = 'zto-ai-chat-history'
const CHAT_HISTORY_LIMIT = 50
let chatHistoryKey = CHAT_HISTORY_PREFIX
let restoredUser = ''
function tokenBucket(token) {
  if (!token) return CHAT_HISTORY_PREFIX
  let hash = 5381
  for (let i = 0; i < token.length; i++) hash = ((hash << 5) + hash + token.charCodeAt(i)) | 0
  return `${CHAT_HISTORY_PREFIX}-${(hash >>> 0).toString(36)}`
}
function saveHistory() {
  try {
    const list = messages.value
      .filter(m => !m.pending && (m.content || m.thought))
      .slice(-CHAT_HISTORY_LIMIT)
      .map(m => ({
        role: m.role,
        content: m.content || '',
        displayContent: m.displayContent ?? m.content ?? '',
        welcome: !!m.welcome,
        thought: m.thought || '',
        thoughtOpen: !!m.thoughtOpen,
        done: true,
      }))
    sessionStorage.setItem(chatHistoryKey, JSON.stringify({ messages: list, sessionId: sessionId.value }))
  } catch { /* 隐私模式：存不了就算了，不影响对话 */ }
}
function restoreHistory(token) {
  const bucket = tokenBucket(token)
  const oldBucket = restoredUser
  const bucketChanged = oldBucket !== bucket
  restoredUser = bucket
  chatHistoryKey = bucket
  // 会话已经开始（有非欢迎消息）时，令牌续期/晚到只迁移存储桶，不从历史覆盖当前对话
  const hasLiveChat = messages.value.some(m => !m.welcome && (m.content || m.thought))
  if (hasLiveChat) {
    if (bucketChanged) {
      // 把当前对话写到新桶，避免下次刷新去读旧桶（或空桶）把会话弄丢
      saveHistory()
      try { if (oldBucket) sessionStorage.removeItem(oldBucket) } catch { /* 忽略 */ }
    }
    return
  }
  try {
    const raw = sessionStorage.getItem(bucket)
    const saved = raw ? JSON.parse(raw) : null
    if (saved && Array.isArray(saved.messages) && saved.messages.length) {
      messages.value = saved.messages.map(m => ({
        role: m.role === 'user' ? 'user' : 'assistant',
        content: m.content || '',
        displayContent: m.displayContent ?? m.content ?? '',
        welcome: !!m.welcome,
        thought: m.thought || '',
        thoughtOpen: !!m.thoughtOpen,
        pending: false,
        done: true,
        animationId: 0,
      }))
      if (saved.sessionId) sessionId.value = saved.sessionId
      return
    }
  } catch { /* 损坏的历史：忽略，走欢迎消息 */ }
  if (bucketChanged || !messages.value.length) messages.value = [makeWelcome()]
}
// 令牌到达后再恢复对应桶的会话（可能晚于首屏）；无令牌场景在 onMounted 里直接恢复
// 令牌变化（登录 / 登出 / 续期）必须同时重拉侧边栏：
//   · 登录后 token 到来 → 拿到完整 FAQ / 值班表 / 下载链接
//   · token 被清空（宿主登出或 localStorage 里的令牌失效）→ /api/sidebar 回到 authed:false，
//     必须重新拉一次，否则上一个登录态拿到的 FAQ 会一直留在页面上（侧边栏还显示「常见问题」）
watch(authToken, (token) => {
  if (token && restoredUser !== tokenBucket(token)) restoreHistory(token)
  loadSidebar()
})
function minimize() {
  open.value = false
  notify('collapsed')
}
function closeChat() {
  open.value = false
  maximized.value = false
  notify('collapsed')
}
function toggleMaximize() {
  maximized.value = !maximized.value
  notify(maximized.value ? 'maximized' : 'open')
}
function resetChat() {
  messages.value = [makeWelcome(`你好，我是${title.value}。新的对话已开始。`)]
  sessionId.value = null
  saveHistory() // 新对话立刻落盘，避免刷新后又回到旧会话
}
async function scrollToBottom() {
  await nextTick()
  if (messageList.value) messageList.value.scrollTop = messageList.value.scrollHeight
}
const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
function startAnswerAnimation(answer) {
  if (reduceMotion) {
    answer.displayContent = answer.content
    if (answer.done) answer.pending = false
    return
  }
  if (answer.animationId) return
  const tick = () => {
    const full = Array.from(answer.content)
    const visible = Array.from(answer.displayContent)
    const gap = full.length - visible.length
    if (gap > 0) {
      const step = Math.min(gap, Math.max(1, Math.ceil(gap / 24)))
      answer.displayContent += full.slice(visible.length, visible.length + step).join('')
    }
    if (answer.done && answer.displayContent === answer.content) {
      answer.pending = false
      answer.animationId = 0
      return
    }
    // 用 setTimeout 而非 rAF 驱动：rAF 在隐藏 iframe/后台标签中会完全暂停，回复会永远停在打字动画
    answer.animationId = setTimeout(tick, 16)
  }
  answer.animationId = setTimeout(tick, 16)
}
function chunkText(data) {
  if (typeof data?.text === 'string') return data.text
  if (typeof data?.content === 'string') return data.content
  return ''
}

// ---------- 生成过程状态：真实进度（思考流来自应用 thoughts，不再用定时器模拟步骤） ----------
// 拉取侧边栏业务数据；开启用户认证后需带令牌。
// 未登录时后端仍返回 200，但只给 brand（外观）。
//
// 这里必须区分「登录态」和「降级态」：
//   · 登录态（authed !== false）：业务数据完整下发，整体替换
//   · 降级态（authed === false）：只有 brand，**不能 merge** ——
//     之前用 `{...sidebar.value, ...data.config}` 合并，降级响应里没有 faq / downloads /
//     onDuty，合并等于「保留旧值」，于是用户登录后登出（或令牌失效）时，
//     上一次登录拿到的 FAQ / 值班表 / 下载链接仍留在页面上继续展示。
//     后端已经按 authed 标记让我们区分了，前端照做即可。
async function loadSidebar() {
  try {
    const headers = {}
    if (authToken.value) headers.Authorization = 'Bearer ' + authToken.value
    const config = await fetch(apiUrl('/api/sidebar'), { headers })
    if (!config.ok) return
    const data = await config.json()
    if (!data.success || !data.config) return
    if (data.authed === false) {
      // 未登录：只留下外观，业务数据全部清掉（欢迎语里的快捷入口 / 侧栏 FAQ 也跟着消失）
      sidebar.value = { brand: data.config.brand || {}, onDuty: {}, faq: [], downloads: [], staff: [] }
      return
    }
    sidebar.value = { ...sidebar.value, ...data.config }
  } catch { /* 网络异常：保留上次数据 */ }
}

async function send(question = input.value) {
  const prompt = String(question || '').trim()
  if (!prompt || loading.value) return
  if (authBlocked.value) return // 没拿到宿主登录令牌：输入框已禁用，这里再兜一层
  input.value = ''
  messages.value.push({ role: 'user', content: prompt })
  const history = messages.value
    .filter(message => message.content && (message.role === 'user' || message.role === 'assistant'))
    .map(message => ({ role: message.role, content: message.content }))
  const answer = { role: 'assistant', content: '', displayContent: '', pending: true, done: false, animationId: 0, thought: '', thoughtOpen: false }
  messages.value.push(answer)
  startAnswerAnimation(answer)
  loading.value = true
  await scrollToBottom()

  try {
    const headers = { 'Content-Type': 'application/json' }
    if (authToken.value) headers.Authorization = 'Bearer ' + authToken.value
    const response = await fetch(apiUrl('/api/chat/stream'), {
      method: 'POST',
      headers,
      body: JSON.stringify({ prompt, session_id: sessionId.value, messages: history }),
    })
    if (response.status === 401) throw new Error('登录已失效，请重新登录业务系统后再试')
    if (!response.ok || !response.body) throw new Error(`服务请求失败（${response.status}）`)
    let streamError = ''
    await consumeSseStream(response.body, async ({ event, data }) => {
      if (event === 'thought') {
        answer.thought = data.replace ? (data.text || '') : answer.thought + (data.text || '')
        if (!answer.content) answer.thoughtOpen = true
      }
      if (event === 'chunk') {
        // replace：代理发现之前下发的文本其实是规划叙述（检索边界回滚），整段重置
        if (data.replace) {
          answer.content = typeof data.text === 'string' ? data.text : ''
          if (answer.displayContent.length > answer.content.length) answer.displayContent = answer.content
        } else {
          answer.content += chunkText(data)
        }
        if (data.session_id) sessionId.value = data.session_id
        if (!data.replace && answer.thoughtOpen) answer.thoughtOpen = false
      }
      if (event === 'done' && data.session_id) sessionId.value = data.session_id
      if (event === 'error') streamError = data.error || 'AI 服务异常'
      await scrollToBottom()
    })
    if (streamError) throw new Error(streamError)
    if (!answer.content) answer.content = '暂时没有获取到回复，请稍后重试。'
  } catch (error) {
    answer.content = `请求失败：${error.message}`
  } finally {
    answer.done = true
    startAnswerAnimation(answer)
    loading.value = false
    saveHistory()
    await scrollToBottom()
  }
}

onMounted(async () => {
  // 接收宿主页面传入的登录令牌：只认父窗口，来源不符直接丢弃
  authListener = (event) => {
    if (event.source !== window.parent) return
    if (parentOrigin !== '*' && event.origin !== parentOrigin) return
    const m = event.data
    if (!m || m.source !== 'zto-ai-widget-auth' || m.type !== 'token') return
    const next = typeof m.token === 'string' ? m.token : ''
    authToken.value = next
    // 回执：告诉宿主「这一帧已经收到了」。
    // 没有它的话，宿主侧无法区分「推过了」和「推成功了」——
    // 一旦首推撞上 iframe 还没加载完，就只能等下一次令牌值变化，等于永久丢失。
    if (next) {
      try { window.parent.postMessage({ source: 'zto-ai-widget', type: 'token-ack' }, parentOrigin === '*' ? '*' : parentOrigin) } catch { /* 忽略 */ }
    }
    // 业务数据（faq / 值班表 / 下载链接）的重新拉取统一由 watch(authToken) 负责，
    // 无论是「令牌晚到」还是「令牌被清空」都要重拉：
    //   令牌被清空时不重拉 → sidebar.faq 还留着上一个登录态的 FAQ，
    //   表现为「提示请先登录，但侧栏常见问题还在」（登出后残留）。
  }
  window.addEventListener('message', authListener)
  tryReadParentToken()
  // 主动索要令牌：宿主可能在 iframe 准备好之前就把令牌推完了（首次加载最常见），
  // 而 postMessage 没有缓冲区，错过就没了。所以由 iframe 侧发起一次握手，
  // 宿主收到 auth-request 后把当前令牌再推一遍。
  // 另外在点开气泡时再索要一次：那时用户真正要用，必须保证状态是新的。
  if (embedded) requestToken()
  // 同域读到令牌时 watch 会触发恢复；读不到（跨域等宿主推送）则先恢复默认桶，
  // 令牌到达后 watch 再切到对应桶。
  if (!authToken.value) restoreHistory('')
  clockTimer = setInterval(() => { nowTick.value = Date.now() }, 30 * 1000)
  restoreLauncherPos()
  if (full) openChat()
  notify('collapsed')
  // 嵌入模式：外层展开全屏后回告球当前位置，重锚后开始内部原生拖动
  if (embedded) {
    expandListener = (event) => {
      if (event.source !== window.parent) return
      const m = event.data
      if (!m || m.source !== 'zto-ai-widget' || m.type !== 'expand') return
      launcherPos.value = { left: m.ballLeft, bottom: window.innerHeight - m.ballTop - LAUNCHER_SIZE }
      expandReady = true
    }
    window.addEventListener('message', expandListener)
  }
  // 回答里的图片点击放大预览（v-html 内容无法直接绑定，走事件委托）
  imageClickListener = (event) => {
    if (event.target instanceof HTMLElement && event.target.classList.contains('message-image')) {
      imagePreview.value = event.target.getAttribute('src') || ''
    }
  }
  document.addEventListener('click', imageClickListener)
  try {
    const ping = await fetch(apiUrl('/api/ping'))
    const pingData = await ping.json()
    online.value = pingData.configured === true
    authRequired.value = pingData.authRequired === true
    await loadSidebar()
    // 眨眼：预加载半眯/全闭帧（存在才启用），成功后开始定时眨眼。
    // 眨眼只是切换同一个已缓存 URL 的图片（-half / -blink 均为 max-age=86400），
    // 不会产生重复网络请求，所以保留自动眨眼；这与「悬浮球默认静止」不冲突：
    // 静止指的是不做位移/漂浮动作，眨眼是纯帧切换。
    if (launcherIsImage.value && blinkImage.value && !reduceMotion) {
      const preHalf = new Image()
      preHalf.onload = () => { halfReady.value = true }
      preHalf.src = halfImage.value
      const pre = new Image()
      pre.onload = () => { blinkReady.value = true; scheduleBlink() }
      pre.src = blinkImage.value
    }
  } catch { online.value = false }
  // 待机动画：呼吸浮沉 + 随机小动作/跳水/喷水（嵌入大动作临时扩框）
  launcherAnim = createLauncherAnim({
    getMark: () => launcherMarkEl.value,
    getLauncher: () => launcherEl.value,
    embedded,
    parentOrigin,
    canAnim: () => canLauncherAnim.value,
    setAnimPos: pos => { launcherPos.value = pos },
    clearAnimPos: () => { launcherPos.value = null },
    setBlink: phase => { blinkPhase.value = phase },
  })
  launcherAnim.start()
})
onUnmounted(() => {
  clearInterval(clockTimer)
  clearTimeout(blinkTimer)
  if (launcherAnim) launcherAnim.stop()
  if (imageClickListener) document.removeEventListener('click', imageClickListener)
  if (expandListener) window.removeEventListener('message', expandListener)
  if (authListener) window.removeEventListener('message', authListener)
})
</script>

<template>
  <div class="widget-root" :class="{ embedded, maximized, full }">
    <button v-if="!open && !launcherHidden" ref="launcherEl" class="launcher" :class="{ dragging: launcherDragging, hiding: launcherHiding }" :style="launcherStyle" type="button" aria-label="打开智能助理" @pointerdown="onLauncherDown" @pointermove="onLauncherMove" @pointerup="onLauncherUp" @pointercancel="onLauncherUp" @lostpointercapture="onLauncherUp" @click="onLauncherClick" @mouseenter="launcherHover = true; launcherAnim && launcherAnim.setHover(true)" @mouseleave="launcherHover = false; launcherAnim && launcherAnim.setHover(false)">
      <span ref="launcherMarkEl" class="launcher-mark"><img v-if="launcherIsImage" :src="launcherSrc" alt="" draggable="false"><template v-else>{{ launcherText }}</template></span>
      <span class="launcher-dismiss" role="button" tabindex="0" aria-label="隐藏悬浮球" title="隐藏" @click.stop="hideLauncher" @pointerdown.stop @pointermove.stop @pointerup.stop @keydown.enter.stop.prevent="hideLauncher" @keydown.space.stop.prevent="hideLauncher">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </span>
    </button>

    <section v-if="open" class="chat-window" :class="{ maximized }" :style="chatWindowStyle" aria-label="智能助理对话窗口">
      <header class="chat-header chat-drag-handle" @pointerdown="onChatHeaderDown" @pointermove="onChatHeaderMove" @pointerup="onChatHeaderUp" @pointercancel="onChatHeaderUp" @lostpointercapture="onChatHeaderUp">
        <div class="bot-identity">
          <span class="bot-avatar" :class="{ 'has-image': avatarIsImage }"><img v-if="avatarIsImage" :src="avatar" alt=""><template v-else>{{ avatarText }}</template></span>
          <span><b>{{ title }}</b><small><i :class="{ online }" />{{ online ? '服务正常' : '服务未配置' }}</small></span>
        </div>
        <!-- 今日技术支持：从侧栏上移到标题栏，人名可点发起钉钉单聊 -->
        <div v-if="today.staff.length" class="header-duty">
          <span class="header-duty-label">今日技术支持</span>
          <div class="header-duty-staff">
            <template v-for="name in today.staff" :key="name">
              <a v-if="dingtalkLink(name)" :href="dingtalkLink(name)" class="staff-ding" :title="`钉钉联系${name}`" :aria-label="`钉钉联系${name}`" @click.stop>{{ name }}</a>
              <span v-else class="header-duty-name">{{ name }}</span>
            </template>
          </div>
        </div>
        <div class="window-actions">
          <button type="button" title="新对话" aria-label="新对话" @click="resetChat">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
              <path d="M21 3v5h-5" />
            </svg>
          </button>
          <button v-if="!full" type="button" title="最小化" aria-label="最小化" @click="minimize">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M5 12h14" />
            </svg>
          </button>
          <button v-if="!full" type="button" :title="maximized ? '还原' : '最大化'" :aria-label="maximized ? '还原' : '最大化'" @click="toggleMaximize">
            <svg v-if="!maximized" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M8 3H5a2 2 0 0 0-2 2v3" />
              <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
              <path d="M3 16v3a2 2 0 0 0 2 2h3" />
              <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
            </svg>
            <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M8 3v3a2 2 0 0 1-2 2H3" />
              <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
              <path d="M3 16h3a2 2 0 0 1 2 2v3" />
              <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
            </svg>
          </button>
          <button type="button" title="关闭" aria-label="关闭" @click="closeChat">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>
      </header>

      <div class="chat-layout">
        <aside class="chat-aside">
          <div v-if="downloads.length" class="aside-card">
            <span class="eyebrow">常用下载</span>
            <div class="download-list">
              <div v-for="item in downloads" :key="item.name" class="download-item" :class="{ pending: !item.url }">
                <span class="download-name" :title="item.url ? item.name : '链接待配置'">{{ item.name }}</span>
                <button v-if="item.url" type="button" class="download-act" title="下载" :aria-label="`下载${item.name}`" @click="openDownload(item)">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M4 21h16"/></svg>
                </button>
              </div>
            </div>
          </div>
          <div v-if="quickQuestions.length" class="aside-card grow">
            <span class="eyebrow">常见问题</span>
            <button v-for="item in quickQuestions" :key="item.q" type="button" class="quick-link" @click="send(item.q)">{{ item.q }}<span>›</span></button>
          </div>
        </aside>

        <main class="conversation">
          <div v-if="today.staff.length" class="mobile-duty">
            <span class="mobile-duty-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>
            </span>
            <span class="mobile-duty-label">今日值班</span>
            <div class="mobile-duty-staff">
              <template v-for="name in today.staff" :key="name">
                <a v-if="dingtalkLink(name)" :href="dingtalkLink(name)" class="staff-ding" :title="`钉钉联系${name}`" :aria-label="`钉钉联系${name}`">{{ name }}</a>
                <span v-else>{{ name }}</span>
              </template>
            </div>
          </div>
          <div ref="messageList" class="message-list" aria-live="polite">
            <!-- 未登录时整块内容不渲染：既没有欢迎语，也没有常见问题/下载入口。
                 后端 /api/sidebar 在 authed:false 时已经不下发业务数据，
                 但欢迎语是前端本地生成的（makeWelcome），这里必须挡住。 -->
            <div v-if="authBlocked" class="auth-empty-hint">请先登录业务系统后再使用智能助理</div>
            <template v-else>
            <div v-for="(message, index) in messages" :key="index" class="message" :class="[message.role, { welcome: message.welcome }]">
              <span class="message-avatar" :class="{ 'has-image': message.role === 'assistant' && avatarIsImage }"><img v-if="message.role === 'assistant' && avatarIsImage" :src="avatar" alt=""><template v-else>{{ message.role === 'assistant' ? avatarText : '我' }}</template></span>
              <div class="message-bubble" :class="{ streaming: message.pending }">
                <div v-if="message.role === 'assistant' && !message.welcome && (message.pending || message.done)" class="process-panel" :class="{ done: message.done }">
                  <div class="process-head">
                    <span class="process-mark" aria-hidden="true">✦</span>
                    <span class="process-title">{{ message.done ? title + '已为您生成答案' : '正在思考与检索知识…' }}</span>
                    <i v-if="message.pending" class="thought-live" aria-label="处理中" />
                  </div>
                </div>
                <div v-if="message.role === 'assistant' && message.thought" class="thought-panel" :class="{ open: message.thoughtOpen }">
                  <button type="button" class="thought-head" :aria-expanded="message.thoughtOpen" @click="message.thoughtOpen = !message.thoughtOpen">
                    <span class="thought-mark">✻</span>
                    <span>深度思考</span>
                    <i v-if="message.pending && message.thoughtOpen && !message.content" class="thought-live" aria-label="思考中" />
                    <span class="thought-chevron" aria-hidden="true">{{ message.thoughtOpen ? '︿' : '﹀' }}</span>
                  </button>
                  <div v-show="message.thoughtOpen" class="thought-body">{{ message.thought }}</div>
                </div>
                <div class="message-markdown" v-html="renderMessage(message.displayContent ?? message.content)" />
                <!-- 欢迎消息内嵌快捷操作：常用下载（弹下载弹窗）+ 常见问题（直接提问） -->
                <template v-if="message.welcome">
                  <div v-if="downloads.length" class="welcome-group">
                    <span class="welcome-label">常用下载</span>
                    <div class="welcome-actions">
                      <button v-for="item in downloads" :key="item.name" type="button" class="welcome-dl" :disabled="!item.url" :title="item.url ? `下载${item.name}` : '链接待配置'" @click="openDownload(item)">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M4 21h16"/></svg>
                        <span>{{ item.name }}</span>
                      </button>
                    </div>
                  </div>
                  <div v-if="quickQuestions.length" class="welcome-group">
                    <span class="welcome-label">常见问题</span>
                    <div class="welcome-actions">
                      <button v-for="item in quickQuestions" :key="item.q" type="button" class="welcome-faq" @click="send(item.q)">{{ item.q }}</button>
                    </div>
                  </div>
                </template>
                <span v-if="message.pending && !message.displayContent && !message.thought" class="typing" aria-label="正在生成回复"><i></i><i></i><i></i></span>
                <span v-else-if="message.pending" class="stream-cursor" aria-hidden="true"></span>
              </div>
            </div>
            </template>
          </div>
          <div class="composer">
            <div v-if="authBlocked" class="auth-notice" role="status">请先登录业务系统后再使用智能助理</div>
            <textarea v-model="input" rows="3" :disabled="authBlocked" :placeholder="authBlocked ? '请从已登录的业务系统页面打开' : '请输入你的问题…'" aria-label="输入问题" @keydown.enter.exact.prevent="send()" />
            <div class="composer-footer"><span>{{ authBlocked ? '等待业务系统登录态' : 'Enter 发送 · Shift+Enter 换行' }}</span><button type="button" :disabled="loading || authBlocked || !input.trim()" @click="send()">发送</button></div>
          </div>
        </main>
      </div>
    </section>

    <!-- 回答内图片放大预览：点遮罩关闭 -->
    <div v-if="imagePreview" class="image-preview" role="dialog" aria-label="图片预览" @click="imagePreview = ''">
      <img :src="imagePreview" alt="预览大图">
    </div>

    <!-- 下载弹窗：扫码下载 + 直接下载（内容受后台方式勾选控制），点遮罩或关闭按钮退出 -->
    <div v-if="dlPreview" class="dl-mask" role="dialog" aria-modal="true" :aria-label="`${dlPreview.name}下载`" @click="closeDownload">
      <div class="dl-dialog" @click.stop>
        <button type="button" class="dl-close" aria-label="关闭" @click="closeDownload">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
        </button>
        <span class="dl-dialog-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M4 21h16"/></svg>
        </span>
        <h3>{{ dlPreview.name }}</h3>
        <p class="dl-dialog-sub">选择适合你的下载方式</p>
        <div v-if="dlQrImage" class="dl-dialog-qr">
          <img :src="dlQrImage" :alt="`${dlPreview.name}下载二维码`">
          <small>手机扫码下载 · 或用浏览器打开</small>
        </div>
        <a
          v-if="hasMethod(dlPreview, 'direct')"
          class="button primary dl-dialog-btn"
          :href="dlPreview.url"
          target="_blank"
          rel="noopener"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M4 21h16"/></svg>
          直接下载
        </a>
      </div>
    </div>
  </div>
</template>
