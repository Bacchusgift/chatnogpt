import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 后台管理（/admin/）的打包配置。产物一个 JS + 一个主 CSS，不拆包：页面就六块，拆开得不偿失。
// base 是 /admin/：Go 把 web/admin/ 内嵌在这个前缀下（见 web_ui.go）。
export default defineConfig({
  plugins: [react()],
  base: '/admin/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
  },
  server: {
    port: 5174,
    strictPort: true,
    host: '127.0.0.1',
    // 开发时接口和素材都打到本机的 chatnogpt（go run . 默认 127.0.0.1:8080）
    proxy: { '/api': 'http://127.0.0.1:8080' },
  },
  preview: { port: 4174, strictPort: true, host: '127.0.0.1' },
});
