import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Tauri 在开发期会打开 devUrl，端口必须固定，否则窗口会指向空页面。
export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: 1420,
    strictPort: true,
  },
  build: {
    // 覆盖较新的 Safari / WKWebView 与 Chromium 内核基线。
    target: ['safari16', 'chrome110'],
    sourcemap: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor',
              test: /node_modules/,
              priority: 40,
            },
            {
              name: 'foundation',
              test: /src[\\/]shared[\\/]lib[\\/](contract|discoveryRegions|errors|format|playhead|runtime|theme|thumb)\.ts$/,
              priority: 35,
            },
            {
              name: 'core',
              test: /src[\\/](shared[\\/](?!lib[\\/](mock|realCovers))|app[\\/](?!App\.tsx))/,
              priority: 25,
            },
            {
              // 合并首屏静态共享碎片，减少 modulepreload 与零碎 CSS 请求；mock 与懒加载路由保持按需拆分。
              name: 'app',
              tags: ['$initial'],
              test: /src[\\/](?!shared[\\/]lib[\\/](mock|realCovers))/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
})
