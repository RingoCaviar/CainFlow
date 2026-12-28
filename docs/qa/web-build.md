# Web 静态产物检查

在仓库根目录用 Node.js 24 执行下列命令。构建会启动带 `--experimental-vm-modules` 的 Node 子进程解析依赖，无需安装 Python。输出目录必须不存在，避免旧版本或其他文件混入。

```sh
node scripts/build-web.mjs dist/web-preview
node --test tests/web-build.test.mjs tests/web-build-browser.test.mjs
```

仅将新目录的内容交给静态服务器，使用独立 HTTPS 源。根目录与带结尾斜线的子路径均以 `index.html` 为入口。提供正确的 JavaScript、JSON、CSS 和 MP3 类型，缺失文件返回 404。不能把仓库目录当成静态站点，仓库中的 `index.html` 会启动 Local。子路径不会隔离浏览器存储。

构建从 Web 入口收集静态模块、字面量动态导入、协议 JSON、样式和样式导入，另列出 Worker、声音及许可文件。增加计算路径资源时须显式登记并测试。所有待写入的文本均检查常见密钥格式，不能据此保证发现任意格式的凭据。不要将个人配置、供应商密钥或调试数据写入源码。负向样本检查未引用文件、越界导入、懒加载密钥和已有输出目录。

桌面构建继续独立使用 `scripts/build-release-local.ps1`，不读取 Web 产物。复验时分别检查 ZIP 清单和体积，使用隔离数据在旧包编辑退出，再用旧更新器将本地测试包替换到该隔离目录，重开、编辑、退出并再次重开。禁止用真实项目做升级测试。
