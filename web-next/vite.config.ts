import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 设计稿阶段的打包配置。
// - base 固定为 '/'：正式迁移时 Go 把整个 dist/ 内嵌在站点根路径下（见 MIGRATION.md）。
// - 手动分块：把框架、antd、Ant Design X 各拆一块，方便分别量体积、也方便长期缓存。
export default defineConfig({
  plugins: [react()],
  base: '/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('@ant-design/x')) return 'x';
          if (id.includes('@ant-design/icons')) return 'icons';
          if (id.includes('antd') || id.includes('@rc-component') || id.includes('@ant-design/cssinjs')) return 'antd';
          if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('scheduler')) return 'react';
          return 'vendor';
        },
      },
    },
  },
  server: { port: 5173, strictPort: true, host: '127.0.0.1' },
  preview: { port: 4173, strictPort: true, host: '127.0.0.1' },
});
