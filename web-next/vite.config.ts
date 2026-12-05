import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 设计稿阶段的打包配置。
// - base 固定为 '/'：正式迁移时 Go 把整个 dist/ 内嵌在站点根路径下（见 MIGRATION.md）。
// - 产物是一个 JS 加一个 CSS，不拆包：量过，拆开以后每个包各自压缩，
//   gzip 总量反而比合成一个多（见 MIGRATION.md「打包体积」一节）。
export default defineConfig({
  plugins: [react()],
  // 正常构建里是 false；只有 scripts/size.mjs 量「全量引入」的体积时才设成 true
  define: { __IMPORT_ALL__: false },
  base: '/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
  },
  server: { port: 5173, strictPort: true, host: '127.0.0.1' },
  preview: { port: 4173, strictPort: true, host: '127.0.0.1' },
});
