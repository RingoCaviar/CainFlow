# Local 双入口行为基线

2026-12-28 在 Windows 上对照 `85bd6f6a`，使用 WebView2 159 与 Chrome 159（无头模式）。两端均从回环地址根路径启动 Python 服务。桌面端由 `backend.desktop.run_desktop` 打开真实窗口，浏览器端使用 `startCainflowServer` 和 `startChromium`。各自使用新的临时目录、随机端口和同构旧会话。每次重开复用本轮数据目录，浏览器配置独立。模型配置指向测试域名，使用假凭据与受控响应。

## 启动和退出实测

| 操作和预期 | 桌面窗口 | Python 浏览器 |
| --- | --- | --- |
| 空库应启动成功 | 打包冒烟完成，应用就绪后正常关闭 | 空库启动并完成自动保存 |
| 导入没有工作流 ID 的旧文本节点，预期保留内容 | 显示 old，桥接可用 | 显示 old，无 pywebview |
| 输入 edited，阻断工作流 POST，退出应受阻 | 调用 cainflowPrepareExit，连续两次 503 后显示“关闭前保存失败”，选择“返回软件” | 触发可取消的 beforeunload，事件被取消，观测到写请求失败。未断言浏览器原生弹窗 |
| 恢复写入并重开，预期 edited | 重试关闭后重新启动独立进程，显示 edited | 故障恢复后刷新保留 edited。另测正常编辑完成后关闭浏览器和 Python 服务，两者重启仍显示 edited |
| 会话 GET 返回 503，预期保留数据 | 启动失败并显示停止写入错误，直接读库仍为 edited | 启动失败并报告停止写入，故障前后比对节点及工作流 ID 一致 |
| 缺图不能挤掉批次位置 | 三个槽位首项缺失，首项 404，第二项原图 200、4212 字节 | 受控生成三张后移走首图，重载仍保留三槽，可直接打开第二张原图 |
| 旧供应商凭据不返回前端会话 | session 响应不含测试密钥 | session 响应不含测试密钥 |

复测桌面时，先将 `CAINFLOW_DATA_DIR`、`CAINFLOW_WORKFLOWS_DIR`、`CAINFLOW_LOG_DIR`、`CAINFLOW_EXPORTS_DIR` 指向临时目录。在测试进程中用冒烟回调执行以上操作。用 `storage_service.put_document` 写入与浏览器测试相同的旧会话。缺图样本先用 `put_asset` 登记测试图片，再从临时库移走其中一张原件，保留其索引。通过测试窗口的 fetch 拦截工作流 POST，通过测试服务的 storage_routes.handle_get 注入 session GET 错误。原件遗失和从未登记的任意键是不同场景。

## 依赖清单

- `index.html` 先读 `/api/storage/documents/ui_bootstrap`。两端都观测到同一前缀下的 session、viewport_state、prompt_library、logs_state、request_statistics、update_state、network_detection、notice_state。请求顺序可变。仅成功读取的空会话允许新建。
- `js/app/bootstrap.js` 等待主题、磁盘文档与桌面桥接，然后导入 bootstrap-impl。桌面服务通过一次性引导建立会话，pywebview 提供目录选择、文件导入、原生保存和重启等能力。浏览器不提供这些原生接口。桌面退出等待保存后调用 finish_close，浏览器依赖 beforeunload 拦截及 pagehide 刷写。
- 大 JSON 和压缩导出分别引用 `js/services/json-body-worker.js`、`js/core/zip-archive-worker.js`。系统通知按需注册 `js/services/notification-sw.js`。这些是源码依赖，启动旧作不保证触发全部 Worker。
- 图片、视频及下载直接使用 `/api/storage/assets/<编码键>`，目录原件使用 `/api/storage/file-imports/content` 并校验作用域和文件版本。工作流和引用写入经过 `/api/workflows/` 与 `/api/storage/media-assets`。
- 由 `backend/handler.py` 分派的其他本机依赖包括网络探测和代理配置、通知、更新、协议、诊断、对话、蓝图、快照、素材包、模型桥接 `/api/model/bridge` 与 `/proxy`。Canvas MCP 的 `/api/canvas-mcp` 单独鉴权。未调用真实供应商。

## 定向证据

- `tests/local-runtime-baseline-app-browser.test.mjs` 覆盖浏览器读写失败及恢复，已登记 workflow 和 desktop 组。
- `workflow-legacy-session-autosave-app-browser`、`image-result-batch-app-browser`、`prompt-agent-canvas-app-browser`、`canvas-mcp-app-browser` 的五项定向测试通过，覆盖旧作迁移、缺图、受控模型计划预览执行与撤销、桌面选择约束、MCP 与旧草稿冲突。
- `test_file_import` 中匹配 original 的七项、`test_model_bridges` 的 legacy_credentials 和 `test_canvas_mcp_bridge` 的 distinct_credentials 通过。共用后端验证了目录原件字节与范围、文件变更拒读、凭据脱敏及 MCP 跨源拒绝。
- 使用独立源码归档和仅安装 requirements.txt 与 PyInstaller 的 Python 3.13 虚拟环境，运行 build-release-local.ps1 后对产物执行 smoke-test-cainflow.ps1 的 release 模式。ZIP 17,098,390 字节，启动冒烟通过。开发环境混入额外依赖时两次产物分别为 40,935,956 和 22,258,224 字节，均超过 20 MiB。以干净环境复测，保留原体积检查。
