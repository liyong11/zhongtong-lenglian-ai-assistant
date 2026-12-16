(() => {
  // 用户令牌认证：宿主页面登录成功后调用 window.ZtoChatAuth.setToken(token)。
  // 令牌只在内存中转给气泡 iframe，不写 localStorage、不进 URL。

  // ---------- 状态机 ----------
  // 这块曾经出过一个隐蔽的线上故障，改动前务必读完：
  //
  //   原实现只有 userToken + frameReady 两个变量，pushToken() 里
  //     if (!frameReady || ... || !userToken) return
  //   帧还没加载完时静默丢弃；而轮询 read() 里是
  //     if (t !== userToken) setToken(t)
  //   —— 只在「令牌值变了」时才推。两者叠加后：
  //     ① 首屏时 localStorage 已有令牌 → read() 设上 userToken → pushToken() 因 frameReady=false 丢弃
  //     ② iframe load 后确实会再 push 一次，但若 load 早于监听器注册（缓存命中）就永远等不到
  //     ③ 即便 ① 侥幸成功，只要 iframe 之后被重建（SPA 路由切换 / 宿主重渲染），
  //        新帧拿不到令牌，而 read() 因为「值没变」再也不推 → 该用户永久未认证
  //   用户侧表现：第一次点开没认证，刷新一次好了，再打开又丢了。
  //
  // 正确的模型是：把「令牌值」和「这一帧是否已成功收到令牌」分开记。
  //   令牌值不变但换了一帧 → 必须重推（frameSynced 复位即可）
  //   令牌值变了但帧没变   → 必须重推
  //
  // serviceOrigin 依赖 currentScript 才能算出来，但 pushToken 可能被
  // 「上一次执行残留的轮询定时器」在本轮赋值之前调用，所以先给个空值兜底，
  // 真正的值在下面解析 script.src 时写进 shared。

  // 状态必须挂在 window 上，不能只放在闭包里。
  // embed.js 在 SPA 里可能被重复执行（路由切换、宿主重渲染），第二次执行时
  // `if (!window.ZtoChatAuth)` 会命中已存在的对象 —— 若不共享状态，
  // 复用到的 setToken 仍然操作**旧闭包**里的 widgetFrame（那个 iframe 早已被移除），
  // 推送全部打到空气里，表现为「重建后永久未认证」。
  const shared = (window.__ztoAiAuthState = window.__ztoAiAuthState || {
    userToken: '',
    widgetFrame: null,
    frameReady: false,
    frameSynced: false,
    serviceOrigin: '',
    autoTimer: 0,
    push: null,     // 由最近一次执行注入
    bind: null,
  })

  function pushToken(force) {
    const f = shared.widgetFrame
    if (!f || !f.contentWindow || !shared.userToken) return false
    if (!shared.frameReady) return false          // 帧没就绪，等 load 回调再推，不要在这里放弃
    if (!force && shared.frameSynced) return true // 这一帧已经同步过了，避免每次轮询都刷一遍
    if (!shared.serviceOrigin) return false       // 还不知道目标源，等解析完再推
    f.contentWindow.postMessage(
      { source: 'zto-ai-widget-auth', type: 'token', token: shared.userToken },
      shared.serviceOrigin
    )
    shared.frameSynced = true
    return true
  }
  shared.push = pushToken

  // iframe 被重建时重新绑定：load 完就补推当前令牌。
  // 这是修「SPA 路由切换后永久未认证」的关键——旧帧的 frameSynced=true 不能带到新帧上。
  function bindFrame(frame) {
    shared.widgetFrame = frame
    shared.frameReady = false
    shared.frameSynced = false
    frame.addEventListener('load', () => {
      shared.frameReady = true
      shared.frameSynced = false  // 新文档、新上下文，之前推成功过也不算数
      pushToken(true)             // 强制推一次，不依赖「值有没有变」
    })
  }
  shared.bind = bindFrame

  // setToken 只创建一次，但读写的永远是 shared 上的状态，所以重复执行也安全。
  if (!window.ZtoChatAuth) {
    window.ZtoChatAuth = {
      // force：宿主明确要求重推时传 true（值没变但知道帧换过了）
      setToken(token) {
        const next = typeof token === 'string' ? token : ''
        const changed = next !== shared.userToken
        shared.userToken = next
        // 值没变也可能是因为换了帧，交给 pushToken 用 frameSynced 判断要不要真推
        pushToken(changed)
      },
      clearToken() { shared.userToken = ''; shared.frameSynced = false; pushToken(true) },
      // 暴露给宿主：iframe 被重建/重挂后调一下即可恢复
      resync() { shared.frameSynced = false; pushToken(true) },
    }
  }

  // data-auto-token：embed.js 运行在宿主页面，直接读宿主 localStorage 的登录令牌并推给气泡 iframe。
  // 跨域嵌入时宿主只需加一行 <script ... data-auto-token>，不必自己写 setToken。
  // 鲸天 jt.ztocc.com 的令牌在 MICRO_APP_MAIN_TOKEN_KEY（兼容另外两个常见 key）。
  //
  // 取值优先级说明：按顺序取第一个非空的，这是刻意的「宽松兼容」。
  // 但 `authorization` 是个极通用的 key 名，宿主站点上任何第三方库都可能往这里
  // 写不属于业务系统的凭据（例如别的服务发的 Bearer token）。一旦主 key 被短暂清空
  // 就会 fall through 到它，把错令牌推下去 → 网关 401 → 用户看到「登录已失效」。
  // 应对：优先用主 key；只在主 key 完全没有值时才启用兜底 key，
  // 且兜底值要求看起来像业务系统令牌（非空、无空格、长度合理），否则宁可不用。
  // 宿主可在 script 上显式声明 data-token-key 来彻底规避歧义。
  const autoToken = () => {
    // 不依赖外层的 script 变量（它在本函数之后才赋值），自己取当前执行脚本。
    // 拿不到 currentScript 时（异步/动态插入）退回 document.querySelector 兜底。
    const el = document.currentScript
      || document.querySelector('script[src*="embed.js"]')
    const declared = (el && el.dataset && el.dataset.tokenKey) || ''
    const keys = declared
      ? [declared]                       // 宿主显式指定：只认它，不做任何猜测
      : ['MICRO_APP_MAIN_TOKEN_KEY', 'APP_TOKEN_KEY', 'authorization']
    const lookalike = (v) => typeof v === 'string' && v.length >= 16 && !/\s/.test(v)
    for (let i = 0; i < keys.length; i++) {
      try {
        const value = localStorage.getItem(keys[i])
        if (!value) continue
        // 主 key 无条件信任（历史行为，避免破坏已有部署）；
        // 兜底 key 才做格式校验，挡住第三方库写进来的杂项凭据。
        if (i === 0 || lookalike(value)) return value
      } catch { /* 隐私模式：跳过 */ }
    }
    return ''
  }
  // 定时轮询：覆盖宿主续期/重新登录导致 localStorage 里的令牌变更。
  // autoTimer 也挂在 shared 上：embed.js 重复执行时如果各自持有定时器，
  // 旧的那个既清不掉又会在后台一直跑，越叠越多。
  function startAutoToken() {
    const read = () => {
      const t = autoToken()
      if (t !== shared.userToken) {
        window.ZtoChatAuth.setToken(t)
        return
      }
      // 令牌值没变：可能是 iframe 刚被重建（或首次 push 时帧还没就绪，
      // 而 load 事件已经被缓存命中跳过）。这时必须补推，不能因为「值相同」就跳过。
      if (t) pushToken(false)
    }
    read()
    if (shared.autoTimer) clearInterval(shared.autoTimer)
    // 3 秒轮询：宿主登录后令牌写入 localStorage 的时机不确定，缩短间隔让气泡尽快解锁，
    // 无需用户手动刷新页面。读操作只是本地 localStorage，开销可以忽略。
    shared.autoTimer = setInterval(read, 3 * 1000)
  }

  // ---------- 重复执行保护 ----------
  // 原实现是 `if (document.querySelector('iframe[data-zto-ai-widget]')) return`，
  // 直接退出。但 SPA 场景下 embed.js 会被重复执行（路由切换、组件重挂），
  // 此时页面里可能还剩一个**同名 iframe**，直接 return 有两个后果：
  //   ① 新执行流程没机会把 widgetFrame 指到当前真实的 iframe 上
  //   ② 若那个 iframe 其实是被宿主重建出来的新帧，它永远等不到令牌
  // 正确做法：复用已有 iframe（不重复创建，避免双气泡），
  // 但必须重新绑定 + 补推令牌，并确保自动令牌轮询是活着的。
  const existing = document.querySelector('iframe[data-zto-ai-widget]')
  if (existing) {
    // serviceOrigin 从 iframe 的 src 反推（重复执行时拿不到 currentScript 的语义）
    try { shared.serviceOrigin = new URL(existing.src).origin } catch { /* about:blank 等 */ }
    bindFrame(existing)          // load 时强制补推，且 frameSynced 复位
    pushToken(true)              // 帧可能已就绪，立即再试一次
    startAutoToken()             // 确保轮询在跑（含 data-auto-token 的复用场景）
    return
  }

  const script = document.currentScript
  if (!script) return
  const scriptUrl = new URL(script.src)
  // serviceOrigin 要同步到共享状态：重复执行时上一轮的定时器还在跑，
  // 它调 pushToken 时用的是 shared.serviceOrigin，必须指向当前这次的服务地址。
  shared.serviceOrigin = scriptUrl.origin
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
  // 统一走 bindFrame：它把 widgetFrame 指到当前帧、复位 frameSynced，
  // 并在 load 时强制补推一次令牌（不依赖「值有没有变」）。
  // 原来的写法是 `frame.addEventListener('load', () => { frameReady = true; pushToken() })`，
  // 而 pushToken 在 frameReady=false 时静默返回、之后又只靠 read() 的「值变了才推」，
  // 于是首次加载 + 缓存命中时令牌永远进不去。
  bindFrame(frame)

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

    // iframe 主动索要令牌（页面挂载、用户点开气泡时各发一次）。
    // 这是「请求-应答」握手，用来替代原来只靠单向推的脆弱模型：
    // postMessage 不缓冲，iframe 没准备好时推的那一次会直接消失，
    // 而轮询只在令牌「值变了」才补推 —— 于是永久漏推。有了这条就总能补上。
    if (m.type === 'auth-request') {
      // 主动索要时把本地登录态再读一遍，避免宿主登录后 embed.js 缓存了旧值。
      // 判断「是否启用了自动令牌」要看页面里所有 embed 脚本，
      // 而不是只看 currentScript —— 重复执行/动态插入时它可能是 null。
      const autoOn = (script && script.dataset && script.dataset.autoToken !== undefined)
        || !!document.querySelector('script[src*="embed.js"][data-auto-token]')
      if (autoOn) {
        const latest = autoToken()
        if (latest && latest !== shared.userToken) shared.userToken = latest
      }
      // 强制重推：这一帧可能因为各种原因没收到过，不能受 frameSynced 阻挡
      shared.frameSynced = false
      pushToken(true)
      return
    }
    // iframe 确认已收到令牌：标记本帧已同步，轮询不必再重推（省掉无谓的 postMessage）
    if (m.type === 'token-ack') {
      shared.frameSynced = true
      return
    }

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
