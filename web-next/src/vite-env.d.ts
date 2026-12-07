/// <reference types="vite/client" />

/** 由 vite.config.ts 的 define 注入；只有量体积的脚本会把它设成 true。 */
declare const __IMPORT_ALL__: boolean;

/** 由 vite.config.ts 的 define 注入：package.json 里的版本号。「关于」那一行显示它。 */
declare const __APP_VERSION__: string;
