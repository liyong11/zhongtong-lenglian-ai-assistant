import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// 同域反代到子路径时设置 VITE_BASE=ai（不带首尾斜杠），例如 VITE_BASE=ai pnpm build。
// 不要用 VITE_BASE=/ai/：Git Bash 会把以 / 开头的值改写成 Windows 绝对路径，导致产物路径错误。
const rawBase = String(process.env.VITE_BASE || '').replace(/^\/+|\/+$/g, '')
const base = rawBase ? '/' + rawBase + '/' : '/'

export default defineConfig({
  base,
  plugins: [vue()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
})
