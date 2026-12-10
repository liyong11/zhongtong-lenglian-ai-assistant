// 统一 API 路径前缀：让同一份代码既能根路径部署，也能反代到子路径（如 /ai/）。
// Vite 构建时把 import.meta.env.BASE_URL 替换成 vite.config.mjs 的 base：
//   - 默认部署：base='/'   -> apiUrl('/api/chat') === '/api/chat'
//   - 同域反代：base='/ai/' -> apiUrl('/api/chat') === '/ai/api/chat'
// 这样前端请求始终落在气泡服务自己的域名路径下，不会打到宿主系统的 /api/。
// node 测试环境没有 import.meta.env，兜底为根路径
const env = import.meta.env || {}
export const API_BASE = (env.BASE_URL || '/').replace(/\/$/, '')

export function withBase(path) {
  const p = String(path || '').startsWith('/') ? String(path) : '/' + String(path || '')
  return API_BASE + p
}

// apiUrl 即带前缀的路径，用于 fetch；withBase 语义更通用，也用于页面跳转
export const apiUrl = withBase
