// 用轻量 DOM/localStorage 桩执行 dist/embed.js，验证 data-auto-token 自动读取宿主令牌并 postMessage 给 iframe。
// 用法：node test-embed-auto-token.cjs
const fs = require('fs')
const vm = require('vm')
const path = require('path')

const CODE = fs.readFileSync(path.join(__dirname, 'dist/embed.js'), 'utf8')
const SERVICE = 'https://ai.example.com'

function run({ autoToken, store }) {
  const posted = []
  const listeners = {}
  const frame = {
    style: {},
    dataset: {},
    contentWindow: { postMessage: (msg, origin) => posted.push({ msg, origin }) },
    addEventListener: (ev, fn) => { if (ev === 'load') frame._onload = fn },
    setAttribute: () => {},
    getBoundingClientRect: () => ({ left: 100, top: 100, width: 80, height: 80 }),
  }
  const script = {
    src: SERVICE + '/embed.js',
    dataset: { ...(autoToken ? { autoToken: '' } : {}), title: '小冷' },
  }
  const localStorage = {
    getItem: key => (key in store ? store[key] : null),
    setItem: () => {},
  }
  const sandbox = {
    window: {
      ZtoChatAuth: undefined,
      innerWidth: 1200,
      innerHeight: 800,
      addEventListener: (ev, fn) => { listeners[ev] = fn },
      parent: {},
    },
    document: {
      currentScript: script,
      querySelector: () => null,
      createElement: () => frame,
      body: { appendChild: () => {} },
      addEventListener: () => {},
    },
    localStorage,
    location: { origin: 'https://jt.ztocc.com' },
    URL,
    URLSearchParams,
    setInterval: () => 1,
    clearInterval: () => {},
    console,
  }
  sandbox.window.window = sandbox.window
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(CODE, sandbox)
  // 模拟 iframe load 完成，触发推送
  frame._onload && frame._onload()
  return { posted, api: sandbox.window.ZtoChatAuth }
}

let pass = 0, fail = 0
function check(name, cond) {
  if (cond) { pass++; console.log('  ok  ' + name) }
  else { fail++; console.log('  FAIL ' + name) }
}

console.log('case 1: 无 data-auto-token，不应自动读令牌')
{
  const { posted, api } = run({ autoToken: false, store: { MICRO_APP_MAIN_TOKEN_KEY: 'REAL_TOKEN_123' } })
  check('setToken 接口存在', typeof api.setToken === 'function')
  check('未自动推送令牌', posted.filter(p => p.msg && p.msg.type === 'token').length === 0)
}

console.log('case 2: data-auto-token + localStorage 有令牌，应自动推送')
{
  const { posted } = run({ autoToken: true, store: { MICRO_APP_MAIN_TOKEN_KEY: 'REAL_TOKEN_123' } })
  const tokens = posted.filter(p => p.msg && p.msg.type === 'token')
  check('推送了令牌', tokens.length >= 1)
  check('令牌值正确', tokens.some(p => p.msg.token === 'REAL_TOKEN_123'))
  check('targetOrigin 是服务域名', tokens.every(p => p.origin === SERVICE))
  check('消息来源标记正确', tokens.every(p => p.msg.source === 'zto-ai-widget-auth'))
}

console.log('case 3: data-auto-token 但无令牌，不应推送')
{
  const { posted } = run({ autoToken: true, store: {} })
  check('未推送空令牌', posted.filter(p => p.msg && p.msg.type === 'token' && !p.msg.token).length === 0)
}

console.log('\n结果: ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail ? 1 : 0)
