/**
 * 只在量体积时生效。
 * 正常构建里 __IMPORT_ALL__ 是 false，这段整体被摇掉；
 * scripts/size.mjs 把它定义成 true 再构建一次，得到「全量引入 antd 和 Ant Design X」的体积，用来和按需引入对比。
 */
if (__IMPORT_ALL__) {
  void Promise.all([import('antd'), import('@ant-design/x')]).then(([antd, x]) => {
    (window as unknown as { __cngpAll: unknown }).__cngpAll = { antd, x };
  });
}
