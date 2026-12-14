import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vitest/config'

// 前端只有 lib/compare 这类纯函数需要单测，不引入 jsdom：用例全部不碰 DOM。
export default defineConfig({
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
