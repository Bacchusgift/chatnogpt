import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import pkg from './package.json';

// 设计稿阶段的打包配置。
// - base 固定为 '/'：正式迁移时 Go 把整个 dist/ 内嵌在站点根路径下（见 MIGRATION.md）。
// - 产物是一个 JS 加一个主 CSS，业务代码不拆包：量过，拆开以后每个包各自压缩，
//   gzip 总量反而比合成一个多（见 MIGRATION.md「打包体积」一节）。字体的样式表是单独的一个 CSS（动态引入）。
// - 头像（12 个 SVG）和壁纸一律作为单独的文件进 assets/，不内联进 JS：体积好分开量，也方便缓存。
export default defineConfig({
  plugins: [react()],
  // 正常构建里是 false；只有 scripts/size.mjs 量「全量引入」的体积时才设成 true
  // __APP_VERSION__：package.json 的版本号（和产品的版本号是同一个），「关于」那一行显示它
  define: { __IMPORT_ALL__: false, __APP_VERSION__: JSON.stringify(pkg.version) },
  base: '/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
    // 默认 4 KB 以下的文件会内联。头像和壁纸不内联（见上）；其余的保持默认（几个很小的字体切片照旧并进字体样式表）
    assetsInlineLimit: filePath => (/\.(svg|webp)$/.test(filePath) ? false : undefined),
  },
  server: { port: 5173, strictPort: true, host: '127.0.0.1' },
  preview: { port: 4173, strictPort: true, host: '127.0.0.1' },
});
