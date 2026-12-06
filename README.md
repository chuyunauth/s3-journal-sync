# S3 Journal Sync

Desktop-only Obsidian sync for a private S3-compatible bucket. It uses a replayable operation journal, preserves note history, supports empty folders, and shows a readable copy at the bucket root. It is an independent plugin, not affiliated with Obsidian, Cloudflare, or Remotely Save.

## 使用方法

1. 先备份你的笔记库，并用测试库安装。把 `bucket-journal-sync` 目录放到测试库的配置目录下的 `plugins/` 里，再在 Obsidian 启用。0.7.1 是社区提交候选版，仅声明支持桌面端，最低 Obsidian 版本为 1.11.4。
2. 填写自己的 HTTPS S3 终结点、存储桶、访问密钥 ID 和机密访问密钥。桶名默认留空，R2 的区域通常填 `auto`；请用你选定的私有桶。测试连接只列桶，不写入。
3. 第一台设备先点「预览同步」，确认文件范围后点「立即同步」。第二台设备用空测试库连接同一私有桶。先备份各端已有笔记，不用一个空库覆盖另一个库。
4. 在存储桶根目录浏览文件。根目录只是展示副本，不要在控制台编辑它。要重新生成缺失的展示文件，运行「完整检查并同步」，不要删除标记或历史。
5. 默认单轮最多处理 99 个不同文件或目录的删除；超过就停止，不弹窗放行。保留已有保存的上限。日常自动同步默认关闭，可选每 1、10 或 30 分钟。
6. 从 0.6.0 同库升级只替换插件文件、保留 `data.json`。原来的 V2 桶按旧协议继续使用，不迁移；新空桶会使用 V3 增量索引，新旧版本不可混用同一个 V3 桶。若想测请求降耗，请用新空桶。

## 从旧测试版升级

0.7.1 将 Obsidian 插件 ID 改为 `bucket-journal-sync`，显示名称不变。同一笔记库升级时，先关闭 Obsidian，备份插件目录，再把旧的 `plugins/s3-journal-sync` 目录改名为 `plugins/bucket-journal-sync`，用新版的三个安装文件覆盖旧文件。保留 `data.json` 和缓存，重开后重新启用插件；不要同时启用两个版本，不要改桶或清空远端。

## Privacy, access and data

- The plugin requires an account with an S3-compatible storage provider and credentials for a private bucket. Network traffic goes only to the HTTPS endpoint configured for that vault. It is used to list, read, write, and remove objects needed for sync. There is no plugin-operated server or client telemetry.
- It uploads in-scope note and attachment contents, names and directory paths, selected operation and version history, and a readable copy. The Obsidian configuration directory and plugin settings are excluded. The plugin keeps its own state and cache locally. It does not transmit credentials, plugin code, or workspace state, or install or enable other plugins.
- Credentials stay in Obsidian's local Secret Storage. They are not included in the local sync log or cloud data. Use a credential restricted to the selected bucket. R2 pricing and charges depend on the user's storage class and provider account.
- This plugin is **not end-to-end encrypted**. HTTPS protects transport; the storage provider can read the contents. Keep the bucket private. The working copy and history in one bucket are not independent backups.
- Opening **同步历史** explicitly writes a UTF-8 text copy to the desktop operating system's temporary directory, outside the vault, and opens it with the default text editor. It can include filenames, operation details, durations and safe errors, but not note contents or credentials. The plugin does not read other temporary files.
- Normal file operations are scoped to the current vault. Symlink or junction paths are rejected if detected; linked vault trees are not supported. Desktop native filesystem access is used to verify path boundaries and to remove genuinely empty directories without recursion. See [SECURITY.md](SECURITY.md).

## 同步和恢复规则

- 按本机记录的操作时间处理编辑、移动和删除；不按上线时间。删除必须来自明确操作，单纯没扫到文件不算删除。文件被删时移入库内回收站；目录只做非递归移除。后改的文件或不参与同步的文件仍在时，保留目录。
- 打开的 Markdown 有未保存内容时，暂缓应用该文件的远端更新、移动、删除或历史恢复；其他文件可继续。保存或关闭编辑器后再同步。设备时钟不校准，同毫秒使用确定性顺序。
- 正文没变不重传；Markdown 能合并就合并，冲突片段采用后改者，历史留原稿。需要恢复时先备份，使用「查看和恢复版本历史」。正文、展示副本和独立备份是不同的东西。
- `.obsidian` 配置目录和插件设置不参与同步。旧版开关或未提交的配置操作不会继续生效，也不会删除本地配置或已有云端历史。
- 本机日志分开显示 A 类、B 类和免费类请求的发送次数（包括重试），不是供应商的账单。在新 V3 桶里，完成首轮后若没有变更，在测试中只读取一份远端索引，不列表、不发 A 类请求。镜像索引按轮批量保存。V2 旧桶仍会列出远端日志两端状态。
- 桶须支持列表、读取、条件写入及删除插件管理的展示对象。标记/索引缺失时先停止并从备份排查；插件不会清空桶或手补标记。若另一端显示镜像锁忙，确认所有设备都已停止后才使用设置里的「解除目录锁」。
- 没有历史自动清理，也不应对受管历史对象设置自动过期。单文件上限 64 MiB；三方合并上限 512 KiB 和 20,000 行。仅大小写改名、库内符号链接、云端手工编辑和绕过插件的离线文件系统编辑都不作为支持场景。

## Build and verify

```bash
npm ci
npm run build
npm test
```

The installation files are `main.js`, `manifest.json` and `styles.css`. Source license and bundled dependency notices are in `LICENSE` and `THIRD-PARTY-NOTICES.txt`. See [SUBMISSION.md](SUBMISSION.md) for the review checklist. This candidate was built from a clean source archive and covered by automated tests; public review and real-app validation of 0.7.1 are still pending.
