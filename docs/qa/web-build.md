# Web 静态产物检查

Windows 下打开 `scripts/script-menu.bat` 选择 `B`，或直接运行 `scripts\script-menu.bat B`。首次构建输出到 `dist/web`。如果路径已占用，菜单会依次尝试 `dist/web-2`、`dist/web-3` 等，保留已有文件并在成功后显示发布目录。

在仓库根目录用 Node.js 24 执行下列命令。构建会启动带 `--experimental-vm-modules` 的 Node 子进程解析依赖，无需安装 Python。输出目录必须不存在，避免旧版本或其他文件混入。

```sh
node scripts/build-web.mjs dist/web-preview
node --test tests/web-build.test.mjs tests/web-build-browser.test.mjs
```

仅将新目录的内容交给静态服务器，使用独立 HTTPS 源。根目录与带结尾斜线的子路径均以 `index.html` 为入口。提供正确的 JavaScript、JSON、CSS 和 MP3 类型，缺失文件返回 404。不能把仓库目录当成静态站点，仓库中的 `index.html` 会启动 Local。子路径不会隔离浏览器存储。

构建从 Web 入口收集静态模块、字面量动态导入、协议 JSON、样式和样式导入，另列出 Worker、声音及许可文件。增加计算路径资源时须显式登记并测试。所有待写入的文本均检查常见密钥格式，不能据此保证发现任意格式的凭据。不要将个人配置、供应商密钥或调试数据写入源码。负向样本检查未引用文件、越界导入、懒加载密钥和已有输出目录。

桌面构建继续独立使用 `scripts/build-release-local.ps1`，不读取 Web 产物。复验时分别检查 ZIP 清单和体积，使用隔离数据在旧包编辑退出，再用旧更新器将本地测试包替换到该隔离目录，重开、编辑、退出并再次重开。禁止用真实项目做升级测试。

## 同源升级与回退

构建生成单个入口 `index.html` 与 `releases/<内容摘要>/` 下的完整资源。先上传新资源目录，再原子替换入口。入口使用 `Cache-Control: no-cache` 以重新验证，摘要目录可长期缓存。保留旧资源以供已打开的页面使用，包括懒加载模块、Worker 和声音。回退只需切回原入口，不能用删除站点数据的方式回退。站点标识和 HTTPS 源保持不变。

普通资源发布保持数据库版本不变。确须变更数据库格式时，在 `web-documents.js` 的同一升级事务内完成兼容迁移，先验证中止恢复和回退，再提升 `databaseVersion`。未验证恢复路径时不得发布。旧页收到升级请求会提示先确认保存再关闭，写入失败要先导出。新页面等待旧连接释放后继续，升级中断则重试。旧入口遇到更新的数据库会停止启动并提示使用新版，须恢复兼容入口。

`tests/web-build-browser.test.mjs` 在隔离副本中模拟数据库版本递增，在同一站点先制造未保存编辑和升级阻塞，再模拟升级事务中止，核对重试、回退拒写和数据保留。正式构建不会因此提升数据库版本。
