# 🚀 VSCode SVN - 全平台AI智能版本控制神器

<div align="center">

[![GitHub stars](https://img.shields.io/github/stars/summer198971/vscode-svn?style=for-the-badge&logo=github)](https://github.com/summer198971/vscode-svn/stargazers)
[![GitHub issues](https://img.shields.io/github/issues/summer198971/vscode-svn?style=for-the-badge&logo=github)](https://github.com/summer198971/vscode-svn/issues)
[![GitHub license](https://img.shields.io/github/license/summer198971/vscode-svn?style=for-the-badge)](https://github.com/summer198971/vscode-svn/blob/main/LICENSE)
[![Visual Studio Marketplace](https://img.shields.io/visual-studio-marketplace/v/pengfeiSummer.vscode-svn-ai?style=for-the-badge&logo=visual-studio-code)](https://marketplace.visualstudio.com/items?itemName=pengfeiSummer.vscode-svn-ai)

[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-brightgreen?style=for-the-badge)](https://github.com/summer198971/vscode-svn)
[![AI Powered](https://img.shields.io/badge/AI%20Powered-OpenAI%20%7C%20Qwen-blue?style=for-the-badge)](https://github.com/summer198971/vscode-svn)
[![Open Source](https://img.shields.io/badge/Open%20Source-❤️-red?style=for-the-badge)](https://github.com/summer198971/vscode-svn)

</div>

> **突破传统SVN工具的限制，为现代开发者打造的全平台智能版本控制解决方案**

在资源管理器或编辑器中右键打开 SVN 菜单，可以检出、提交、更新、恢复、查看日志、处理冲突和管理文件锁。提交日志生成和历史分析可按需启用 AI。扩展调用本机的 Subversion 命令行客户端，使用前请在编辑器所在环境中运行 `svn --version` 检查安装。建议使用 SVN 1.14。

## 🚀 快速开始

### 📦 **一键安装**
1. **安装SVN命令行工具**（如果尚未安装）
   - **Windows**: 下载 [SlikSVN](https://sliksvn.com/download/) 或 [Apache Subversion](https://subversion.apache.org/packages.html#windows)
   - **macOS**: `brew install subversion`
   - **Linux**: `sudo apt-get install subversion` (Ubuntu/Debian) 或 `sudo yum install subversion` (CentOS/RHEL)
2. **验证安装**：终端运行 `svn --version` 确认命令行工具可用
3. **安装插件**：VSCode扩展市场搜索 `"VSCode SVN"` 并安装
4. **重启VSCode**，享受智能SVN体验！

> 💡 **重要提示**：本插件基于原生SVN命令行工具开发，无需安装TortoiseSVN等图形界面工具！

### ⚡ **30秒上手**
1. 右键任意文件 → 选择 `"SVN: 提交文件(显示差异)"`
2. 查看可视化差异对比，点击 `"使用AI生成提交日志"`
3. 一键提交，完成！

### 🔧 **AI配置（可选）**
- 命令面板 → `"SVN: 配置AI服务"`
- 支持OpenAI、通义千问等主流AI模型
- 配置一次，全局使用

---

## 提交与恢复

- **上传文件** 直接输入日志。**提交文件(显示差异)** 可预览差异、选择历史日志、应用前缀和生成草稿。再次应用前缀只替换上一次应用的前缀，保留多行正文。
- **上传文件夹** 展开未受控目录，并按状态、后缀和变更列表筛选。隐藏行会取消勾选。展开“提交清单”核对勾选项和必要的新增父目录。冲突和异常节点不可勾选，外部工作副本需单独打开。
- 正常提交只处理显式目标。移动需要同时勾选来源和目标。复制、删除、替换涉及整棵子树时会核对影响范围。丢失项需要确认后才会登记删除。过滤规则在设置中的 `excludeFiles` 和 `excludeFolders` 配置。
- 过期时可以取消、仅更新或更新后确认重试。重试最多一次。未确认新版本时保留面板和草稿，不会逐个补交。若已经执行过本地添加或删除登记，之后取消或失败，这些登记会留在工作副本中，可用 `svn status` 查看。结果不明时先查日志再决定是否再次提交。
- **恢复** 会丢弃所选目标的本地修改。**恢复文件夹** 按 SVN 递归处理目录，操作前请核对提示和路径。文件夹面板中的删除会把未受控文件移入回收站，受控文件会登记删除。

成功提交后，日志与显式保存的前缀按仓库 UUID 和工作副本根路径存入扩展的全局存储，分别保留最近 100 条和 10 条。首次读取可沿用旧工作区的 `.svn-logs/commit_logs.json` 和原扩展存储中的 `svn_prefix_history.json`。扩展不再向工作副本写入历史，也不会删除旧文件。

## 更新、冲突与检出

- 工作副本按目标就近识别。自定义根目录只用于其范围内的查找，嵌套工作副本优先。多根工作区的“更新工作区”可选当前目录、指定目录或全部本地目录。
- 更新涉及未保存文档时，可保存后继续或取消。扩展由编辑器处理磁盘变更，不强制替换整个文档。同一扩展实例对同一工作副本的写操作排队执行。
- 在“扫描并解决冲突”中，文本冲突可使用本地版本、服务器版本，或编辑并保存后选择“保留当前合并结果”。仍有冲突标记时会停止。树和属性冲突应先手动处理，再标记已解决。批量操作取消后停止处理下一项并重新扫描。
- 检出支持测试连接。进度展示最近的 SVN 输出，取消后等待进程退出，已写入内容保留。已形成工作副本时可继续更新。
- 使用锁定、解锁和查看锁定信息命令管理文件锁。锁备注按 XML 解码，锁的归属根据本工作副本的锁令牌判断。

## 日志与差异

日志支持修订号、范围、作者、正文和本地自然日筛选。刷新保留筛选，清除后重新查询。列表显示工作副本基线、最后修改版本和混合基线范围。可在“显示本地修订版本号”中选择查看远端版本。日志页通过 `svn status -u` 查询待更新节点，关闭 `showUncommittedChanges` 可省去这次远端查询。

差异基线和历史内容以只读虚拟文档打开。文件正文按原始字节解码，支持 UTF-8、GBK、GB2312、Big5 等，二进制内容显示摘要。可通过 `defaultFileEncoding` 指定编码，或在自动模式下调整 `enableEncodingDetection`、`encodingFallbacks` 和 `showEncodingInfo`。`forceUtf8Output` 用于控制 SVN 命令的语言环境。

## 认证与 AI

- “管理认证信息”支持添加、测试、刷新和删除。扩展使用 VS Code SecretStorage 存储 SVN 凭据。优先匹配完整 URL，再检查显式 `authenticationConfig.serverPatterns` 映射，最后沿同源路径向上查找最近的已保存账号。子项目账号不会自动用于父项目。
- `authenticationConfig.credentialTimeout` 单位为秒，默认 86400，设为 0 表示不过期。`autoSaveCredentials` 和 `defaultAuthPrompt` 分别控制扩展凭据保存和认证失败后的提示，均位于 `authenticationConfig` 下。SVN 命令行客户端另有自己的认证缓存。
- “配置AI服务”支持编辑器可用的语言模型，或自定义 Chat Completions 兼容接口和 DashScope 原生接口。编辑器模型使用 `editorModelId`。自定义接口使用 `aiApiUrl`、`aiModelId`、`aiApiKey`，配置向导将其写入用户设置。
- 主动请求 AI 时会将所选范围的差异送给对应模型。历史页面按完整路径段筛选相关文件，零项时不会发起请求。长差异按文件分配空间并标明截断。历史分析缓存区分仓库、模型、修订、文件范围和提示词版本，最多 1000 条，有效期 30 天。可从命令面板查看统计或清理缓存。

## 本地开发与验证

建议使用 Node.js 22 或更新版本，并准备 `svn`、`svnadmin`、`svnlook`、`svnserve`。模板源文件在 `src/templates`，编译和监听均会同步到 `out/templates`。

| 命令 | 用途 |
| --- | --- |
| `npm ci` | 根据锁文件安装依赖 |
| `npm run compile` 或 `npm run watch` | 编译一次或持续监听 TypeScript 和模板 |
| `npm test` | 编译并在临时仓库中验证 SVN 操作、AI、认证和面板逻辑 |
| `npm run test:browser` | 在本机 Chrome 中验证生成的页面，可通过 `CHROME_PATH` 指定程序路径 |
| `npm run package` | 生成本地 VSIX 文件，不执行安装或发布 |
| `npm run test:host` | Linux 下在隔离的 VS Code 宿主加载已生成的安装包 |

宿主测试依赖 Bash、unzip、timeout、xvfb-run、xauth、Python 3、libX11、libXtst 和 VS Code 可执行程序。可通过 `VSCODE_BIN` 指定程序，默认使用 `/usr/share/code/code`。详情见 [4.16.0 验收记录](docs/svn-4.16.0-validation.md)、[更新日志](CHANGELOG.md) 和[打包说明](PUBLISHING.md)。
