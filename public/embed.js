(() => {
  // 用户令牌认证：宿主页面登录成功后调用 window.ZtoChatAuth.setToken(token)。
  // 令牌只在内存中转给气泡 iframe，不写 localStorage、不进 URL。
  let userToken = ''
  let frameReady = false
  let widgetFrame = null
  function pushToken() {
    if (!frameReady || !widgetFrame || !widgetFrame.contentWindow || !userToken) return
    widgetFrame.contentWindow.postMessage({ source: 'zto-ai-widget-auth', type: 'token', token: userToken }, serviceOrigin)
  }
  if (!window.ZtoChatAuth) {
    window.ZtoChatAuth = {
      setToken(token) { userToken = typeof token === 'string' ? token : ''; pushToken() },
      clearToken() { userToken = ''; pushToken() }
    }
  }

  // data-auto-token：embed.js 运行在宿主页面，直接读宿主 localStorage 的登录令牌并推给气泡 iframe。
  // 跨域嵌入时宿主只需加一行 <script ... data-auto-token>，不必自己写 setToken。
  // 鲸天 jt.ztocc.com 的令牌在 MICRO_APP_MAIN_TOKEN_KEY（兼容另外两个常见 key）。
  const autoToken = () => {
    const keys = ['MICRO_APP_MAIN_TOKEN_KEY', 'APP_TOKEN_KEY', 'authorization']
    for (const key of keys) {
      try {
        const value = localStorage.getItem(key)
        if (value) return value
      } catch { /* 隐私模式：跳过 */ }
    }
    return ''
  }
  // 定时轮询：覆盖宿主续期/重新登录导致 localStorage 里的令牌变更。
  let autoTimer = null
  function startAutoToken() {
    const read = () => {
      const t = autoToken()
      if (t !== userToken) window.ZtoChatAuth.setToken(t)
    }
    read()
    if (autoTimer) clearInterval(autoTimer)
    // 3 秒轮询：宿主登录后令牌写入 localStorage 的时机不确定，缩短间隔让气泡尽快解锁，
    // 无需用户手动刷新页面。读操作只是本地 localStorage，开销可以忽略。
    autoTimer = setInterval(read, 3 * 1000)
  }

  if (document.querySelector('iframe[data-zto-ai-widget]')) return
  const script = document.currentScript
  if (!script) return
  const scriptUrl = new URL(script.src)
  const serviceOrigin = scriptUrl.origin
  // 支持部署到子路径：/ai/embed.js -> /ai/widget
  const basePath = scriptUrl.pathname.endsWith('/embed.js')
    ? scriptUrl.pathname.slice(0, -'embed.js'.length)
    : '/'
  const side = script.dataset.position === 'left' ? 'left' : 'right'
  const sideGap = Number(script.dataset.side) || 24
  const bottomGap = Number(script.dataset.bottom) || 24
  const FRAME = 80 // 待机（收起）时 iframe 尺寸，球 64 + 内边距 8
  const BALL = 64
  const INSET = 8
  const MARGIN = 8
  const POS_KEY = 'zto-ai-widget-pos'
  const frame = document.createElement('iframe')
  const url = new URL(basePath + 'widget', serviceOrigin)
  // 告诉 iframe 父页面来源，用于严格校验 postMessage 的 event.origin（不依赖 referrer）
  try { if (location.origin && location.origin !== 'null') url.searchParams.set('parent', location.origin) } catch (e) { /* file:// 等场景跳过 */ }
  // 仅嵌入方显式指定 data-title 时才覆盖名称，否则用管理后台「机器人形象」配置
  if (script.dataset.title) url.searchParams.set('title', script.dataset.title)
  frame.src = url.toString()
  frame.title = script.dataset.title || 'AI 智能助理'
  frame.dataset.ztoAiWidget = 'true'
  frame.setAttribute('allow', 'clipboard-write')
  Object.assign(frame.style, {
    position: 'fixed',
    width: '80px',
    height: '80px',
    border: '0',
    background: 'transparent',
    zIndex: script.dataset.zIndex || '2147483000',
  })

  // ---------- 悬浮球位置：宿主域 localStorage 记忆（每个嵌入站点各自记住），null = 默认角落 ----------
  let ballPos = loadPos() // 球左上角 { left, bottom }
  if (!ballPos) {
    ballPos = side === 'left'
      ? { left: sideGap, bottom: bottomGap }
      : { left: Math.max(MARGIN, window.innerWidth - sideGap - BALL), bottom: bottomGap }
  }
  let state = 'collapsed' // collapsed(80×80 球) | drag(全屏拖动中) | open(聊天窗) | maximized(全屏聊天)
  applyCollapsed()
  document.body.appendChild(frame)
  widgetFrame = frame
  frame.addEventListener('load', () => { frameReady = true; pushToken() })
  pushToken() // iframe 可能已同步加载完成（缓存场景）

  // 宿主声明了 data-auto-token 时，自动读宿主 localStorage 令牌并推给 iframe
  if (script.dataset.autoToken !== undefined) startAutoToken()

  function loadPos() {
    try {
      const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null')
      if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.bottom)) return saved
    } catch { /* 隐私模式/无记忆：走默认角落 */ }
    return null
  }
  function clamp(v, min, max) { return Math.min(Math.max(v, min), Math.max(min, max)) }
  function clampFrame(left, bottom) {
    // 框可贴视口边缘（球在框内自带 8px 内边距，吸附后球距边缘正好 8px）
    return {
      left: clamp(left, 0, window.innerWidth - FRAME),
      bottom: clamp(bottom, 0, window.innerHeight - FRAME),
    }
  }
  function place(left, bottom, width, height) {
    frame.style.transition = 'none'
    frame.style.top = 'auto'
    frame.style.right = 'auto'
    frame.style.left = `${left}px`
    frame.style.bottom = `${bottom}px`
    frame.style.width = width
    frame.style.height = height
  }
  function applyCollapsed() {
    const p = clampFrame(ballPos.left - INSET, ballPos.bottom - INSET)
    place(p.left, p.bottom, '80px', '80px')
  }
  function expandFull() {
    frame.style.transition = 'none'
    Object.assign(frame.style, { top: '0', left: '0', right: '0', bottom: '0', width: '100vw', height: '100vh' })
  }
  // ---------- 聊天窗位置：拖动后记忆（宿主域 localStorage），否则默认在球上方 ----------
  let chatPosMem = loadChatPos()
  let chatDrag = null
  function loadChatPos() {
    try {
      const s = JSON.parse(localStorage.getItem('zto-ai-chat-pos') || 'null')
      if (s && Number.isFinite(s.left) && Number.isFinite(s.bottom)) return s
    } catch { /* 无记忆 */ }
    return null
  }
  function applyOpen() {
    // 聊天窗默认在球上方（下缘=球顶上方12px，不压球与球下方按钮）；拖动过则用记忆位置
    const vw = window.innerWidth, vh = window.innerHeight
    const width = Math.min(760, vw - 32), height = Math.min(660, vh - 32)
    let left, bottom
    if (chatPosMem) {
      left = clamp(chatPosMem.left, MARGIN, vw - width - MARGIN)
      bottom = clamp(chatPosMem.bottom, MARGIN, vh - height - MARGIN)
    } else {
      left = clamp(ballPos.left - INSET, MARGIN, vw - width - MARGIN)
      bottom = clamp(ballPos.bottom + 76, MARGIN, vh - height - MARGIN)
    }
    place(left, bottom, 'min(760px, calc(100vw - 32px))', 'min(660px, calc(100vh - 32px))')
  }
  // 标题栏拖动：widget 逐帧转发屏幕坐标，按 delta 移动 iframe（与悬浮球拖动同思路，无漂移）
  function onChatDragStart(sX, sY) {
    const rect = frame.getBoundingClientRect()
    chatDrag = { startLeft: rect.left, startBottom: window.innerHeight - rect.top - rect.height, w: rect.width, h: rect.height, s0: { x: sX, y: sY }, moved: false }
  }
  function onChatDragMove(sX, sY) {
    if (!chatDrag) return
    chatDrag.moved = true
    const left = clamp(chatDrag.startLeft + sX - chatDrag.s0.x, MARGIN, window.innerWidth - chatDrag.w - MARGIN)
    const bottom = clamp(chatDrag.startBottom - (sY - chatDrag.s0.y), MARGIN, window.innerHeight - chatDrag.h - MARGIN)
    chatPosMem = { left, bottom }
    place(left, bottom, `${chatDrag.w}px`, `${chatDrag.h}px`)
  }
  function onChatDragEnd() {
    if (chatDrag && chatDrag.moved && chatPosMem) {
      try { localStorage.setItem('zto-ai-chat-pos', JSON.stringify(chatPosMem)) } catch { /* 隐私模式 */ }
    }
    chatDrag = null
  }

  // 视口变化后按当前状态重新钳位
  window.addEventListener('resize', () => {
    if (state === 'collapsed') applyCollapsed()
    else if (state === 'open') applyOpen()
    // drag/maximized 全屏，无需处理
  })

  window.addEventListener('message', event => {
    if (event.origin !== serviceOrigin || event.source !== frame.contentWindow) return
    const m = event.data
    if (!m || m.source !== 'zto-ai-widget') return

    // 用户点了隐藏：整个 iframe 移除显示（不持久化，刷新页面 embed.js 重新创建即恢复）
    if (m.type === 'hide') {
      frame.style.display = 'none'
      return
    }
    if (m.type === 'chat-drag') {
      if (m.state === 'start') onChatDragStart(m.sX, m.sY)
      else if (m.state === 'move') onChatDragMove(m.sX, m.sY)
      else if (m.state === 'end') onChatDragEnd()
      return
    }
    // 大动作（跳水/喷水）：临时扩框给动作空间，保持球屏幕位置不动，动作完缩回
    if (m.type === 'anim-expand') {
      if (state === 'open' || state === 'maximized') return // 聊天窗打开时不做动画扩框
      const rect = frame.getBoundingClientRect()
      const ballLeft = rect.left + INSET, ballTop = rect.top + INSET
      const w = m.w, h = m.h
      const left = ballLeft - m.ax
      const bottom = window.innerHeight - (ballTop - m.ay) - h
      state = 'anim'
      place(left, bottom, `${w}px`, `${h}px`)
      frame.contentWindow.postMessage({ source: 'zto-ai-widget', type: 'anim-expanded', ax: m.ax, ay: m.ay, H: h }, serviceOrigin)
      return
    }
    if (m.type === 'anim-collapse') {
      if (state === 'anim') { state = 'collapsed'; applyCollapsed() } // 仅动画状态才缩回，避免覆盖打开/拖动
      return
    }
    // 按下球：展开全屏透明层，让球在 iframe 内部原生拖动（无跨文档逐帧转发，零延迟零漂移）
    if (m.type === 'prepare') {
      // 展开前记录球当前位置（= iframe 当前位置 + 内边距），展开后球原位重锚
      const rect = frame.getBoundingClientRect()
      ballPos = { left: rect.left + INSET, bottom: window.innerHeight - rect.top - rect.height + INSET }
      state = 'drag'
      expandFull()
      frame.contentWindow.postMessage({ source: 'zto-ai-widget', type: 'expand', ballLeft: ballPos.left, ballTop: window.innerHeight - ballPos.bottom - BALL }, serviceOrigin)
      return
    }
    // 拖动结束：widget 上报吸附后的球位，存宿主并随后由 collapsed 收回小框
    if (m.type === 'launcher-pos') {
      ballPos = { left: Number(m.left), bottom: Number(m.bottom) }
      try { localStorage.setItem(POS_KEY, JSON.stringify(ballPos)) } catch { /* 隐私模式 */ }
      return
    }
    if (m.type !== 'resize') return
    if (m.state === 'collapsed') {
      state = 'collapsed'
      applyCollapsed()
    } else if (m.state === 'maximized') {
      state = 'maximized'
      expandFull()
    } else {
      state = 'open'
      applyOpen()
    }
  })
})()
