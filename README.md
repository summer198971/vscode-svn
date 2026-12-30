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
1. 在命令面板运行 **SVN: 版本管理**，选择工作副本。也可右键文件选择 **提交文件(显示差异)**。
2. 勾选变更，预览差异并展开 **提交清单** 核对路径。输入提交说明，也可以点击 **AI 生成** 后编辑草稿。
3. 点击 **提交**，或按 `Ctrl+Enter`（macOS 使用 `Cmd+Enter`）。提交成功后会显示新的修订号。

### 🔧 **AI配置（可选）**
- 命令面板 → `"SVN: 配置AI服务"`
- 支持OpenAI、通义千问等主流AI模型
- 配置一次，全局使用

---

## 切换工作副本

如果在编辑器中打开了多个项目的父目录，运行 **SVN: 版本管理** 可以查找其中的工作副本。选择器显示名称和完整路径，可按路径搜索，也可选择其他目录。点击提交页或日志页顶部的工作副本名称可以重新打开选择器。右键单个文件或目录时，扩展会定位到它所属的工作副本。

## 提交与恢复

- **上传文件** 保留快捷输入提交说明的方式。**提交文件(显示差异)** 与 **上传文件夹** 共用提交面板，可回填历史日志、应用前缀和生成草稿。再次应用前缀只替换上一次应用的前缀，保留多行正文。
- 文件按变更列表分组，可按名称、路径、状态、后缀和变更列表筛选。折叠分组保留勾选，筛选掉的条目会取消勾选。点击文件查看预览，双击或按 `Enter` 在编辑器中左右对比。按 `F5` 刷新清单。
- 展开 **提交清单** 核对勾选项和必要的新增父目录。带有属性修改的新增父目录需显式勾选。冲突和异常节点不可勾选。外部目录请单独打开，文件型外部引用不会随父目录或快捷上传提交。
- 移动需要同时勾选来源和目标。复制、删除、替换涉及整棵子树时会核对影响范围。丢失项需要确认后才会登记删除，可用 `showMissingFiles` 控制是否显示。
- 过期时可以取消、仅更新或更新后确认重试。重试最多一次。未确认新版本时保留面板和草稿，不会逐个补交。若已经执行过本地添加或删除登记，之后取消或失败，这些登记会留在工作副本中，可用 `svn status` 查看。结果不明时先查日志再决定是否再次提交。
- **恢复** 会丢弃所选目标的本地修改。**恢复文件夹** 按 SVN 递归处理目录，操作前请核对提示和路径。文件夹面板中的删除会把未受控文件移入回收站，受控文件会登记删除。

成功提交后，日志与显式保存的前缀按仓库 UUID 和工作副本根路径存入扩展的全局存储，分别保留最近 100 条和 10 条。首次读取可沿用旧工作区的 `.svn-logs/commit_logs.json` 和原扩展存储中的 `svn_prefix_history.json`。扩展不再向工作副本写入历史，也不会删除旧文件。

## 忽略与停止托管

**仅本地忽略** 让扩展跳过当前机器上的指定路径。**团队共享忽略** 将文件名写入父目录的 `svn:ignore` 属性，提交该属性后其他成员更新即可生效。两种忽略都可以单独取消。

**停止版本控制并保留本地文件** 会保留本地内容并登记仓库删除。请在父目录的提交面板核对属性和删除项。提交后，其他成员更新时也会收到删除。取消共享忽略不会撤销已登记的删除。更多示例见[忽略与过滤指南](docs/filter-usage-guide.md)。

## 更新、冲突与检出

- 工作副本按目标就近识别。自定义根目录只用于其范围内的查找，嵌套工作副本优先。多根工作区的“更新工作区”可选当前目录、指定目录或全部本地目录。
- 更新涉及未保存文档时，可保存后继续或取消。扩展由编辑器处理磁盘变更，不强制替换整个文档。同一扩展实例对同一工作副本的写操作排队执行。
- 在“扫描并解决冲突”中，文本冲突可使用本地版本、服务器版本，或编辑并保存后选择“保留当前合并结果”。仍有冲突标记时会停止。树和属性冲突应先手动处理，再标记已解决。批量操作取消后停止处理下一项并重新扫描。
- 在目标目录右键选择 **SVN: 检出|Checkout 地址**，输入仓库地址并测试连接。进度展示最近的 SVN 输出，取消后等待进程退出，已写入内容保留。已形成工作副本时可继续更新。
- 在文件上右键选择 **锁定文件**、**解锁文件** 或 **查看锁定信息**。锁定时可以输入备注。扩展根据工作副本的锁令牌判断归属。强制锁定或强制解锁会覆盖他人的锁，请先与对方确认。

## 日志与差异

从时间线选择修订，双击文件查看历史差异，双击有属性修改的目录查看该目录的属性差异。默认只显示与当前路径相关的变更。侧栏可浏览项目顶层目录及 `branches`、`tags` 下一级目录，选择分支只改变日志查询范围，工作副本保持原路径。

可组合筛选修订号、作者、提交说明、路径和本地自然日。版本支持单个修订、区间和列表，如 `r10:50` 或 `r10-15,3`。刷新保留筛选。如果本批次没有匹配项，可点击 **加载更多** 继续查找更早的提交。

列表显示工作副本基线、最后修改版本和混合基线范围。可在“显示本地修订版本号”中选择查看远端版本。日志页通过 `svn status -u` 查询待更新节点，关闭 `showUncommittedChanges` 可省去这次远端查询。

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

## 开发里程碑

新版功能和修复请参阅[更新日志](CHANGELOG.md)。以下为早期版本记录。

### 4.7.4
- **新增智能版本冲突处理功能**：提交时自动检测SVN "out of date"错误并引导用户解决
- 支持自动检测E155011和E170004错误码，识别版本冲突情况
- 提供三种智能处理选项：自动更新并重试提交、仅更新不重试、取消操作
- 友好的中文提示对话框，详细说明冲突原因和解决建议
- 适用于单文件提交和批量文件提交场景
- 完善的错误处理机制，确保操作安全可靠

### 4.4.1
- 修复SVN特殊字符处理问题：解决了文件名中包含@符号导致SVN命令执行失败的问题
- 增强文件路径处理逻辑，自动处理特殊字符转义
- 提高了插件对特殊字符的兼容性

### 4.4.0
- **新增文件夹恢复功能**：支持将整个文件夹及其所有子文件和子文件夹恢复到SVN版本库状态
- 在文件夹右键菜单中添加"SVN: 恢复文件夹"选项
- 使用`svn revert -R`命令进行递归恢复，确保所有修改都被撤销
- 添加安全确认对话框，防止意外操作导致数据丢失
- 支持自定义SVN根目录和过滤器规则
- 修复了单文件恢复功能中缺少revert命令的问题

### 4.3.3
- **修复missing文件提交错误**：解决了提交missing文件时出现"ENOENT: no such file or directory"错误的问题
- 优化文件状态检查逻辑，对missing文件进行特殊处理，避免尝试访问已删除的文件
- 增强错误处理机制，确保missing文件能够正常提交

### 4.3.2
- **修复文件删除检测问题**：解决了当文件被直接删除（而非通过SVN删除）时，文件夹提交无法检测到删除操作的问题
- 新增对"missing"状态文件的处理，自动将丢失的文件标记为删除状态
- 在提交前自动执行`svn remove`命令处理丢失的文件
- 为丢失状态的文件添加恢复按钮，允许用户恢复意外删除的文件
- 优化AI提交日志生成，正确处理删除和丢失状态的文件

### 4.3.1
- **完善文件夹上传的过滤功能**：在文件夹提交面板中集成排除系统
- 文件夹上传时自动应用过滤规则，排除不需要的文件
- 在提交面板顶部显示过滤统计信息
- 被排除的文件不会显示在文件列表中，提升用户体验

### 4.3.0
- 新增本地修订版本号显示功能
- 在SVN日志面板中标记尚未更新到本地的版本
- 优化了日志界面布局，避免标记遮挡提交者名称
- 添加了SVN日志面板筛选功能的支持
- 增加了本地版本与服务器版本对比功能

### 4.2.6
   - **新增文件和文件夹过滤功能**：支持配置排除文件和文件夹，这些文件和文件夹将不参与SVN操作（提交、更新、添加等）
   - 支持glob模式匹配文件名
   - 提供配置界面管理过滤规则
   - 默认排除常见的临时文件和构建目录

### 4.2.5
   - 增加文件|文件夹目录获取 svn 记录界面
   - **提交前缀存储优化**：将SVN提交前缀的存储方式从项目级别改为用户/本机级别，现在所有项目都可以共享相同的前缀历史记录
### 4.2.4
   - 目录提交界面 修复状态刷新问题

### 4.2.3

1. **对比按钮功能优化**
   - 根据文件状态显示不同的按钮文本和行为
   - 修改状态(`modified`)的文件：显示"对比"按钮，点击后显示左右对比视图
   - 其他状态的文件：显示"打开"按钮，点击后直接在编辑器中打开文件

2. **恢复按钮功能添加**
   - 为修改状态(`modified`)和删除状态(`deleted`)的文件添加"恢复"按钮
   - 点击恢复按钮会弹出确认对话框
   - 确认后执行 `svn revert` 操作
   - 操作成功后自动刷新文件状态列表

3. **界面布局优化**
   - 调整了按钮的样式和布局，使用更紧凑的设计
   - 优化了文件状态显示的宽度和对齐方式
   - 添加了按钮的 tooltip 提示文本
   - 使用 grid 布局确保各列宽度合理分配

4. **文件状态显示优化**
   - 根据不同的文件状态显示不同的颜色
   - 添加了状态图标的 tooltip 提示
   - 优化了状态文本的显示效果


### 4.1.2
- 完善单个文件上传流程
- 修改了提示词 加快了生成速度
- 增加了文件夹上传功能 

---

## 🎉 加入我们的社区

### 🌟 **为什么选择开源？**
我们坚信开源的力量，透明的代码让每个人都能：
- 🔍 **审查代码**：确保安全性和质量
- 🛠️ **定制功能**：根据团队需求进行个性化修改
- 🤝 **贡献代码**：与全球开发者共同完善产品

### 📞 **联系我们**
- 🐛 **发现问题**：[提交Issue](https://github.com/summer198971/vscode-svn/issues)
- 💡 **功能建议**：[GitHub Discussions](https://github.com/summer198971/vscode-svn/discussions)
- 🔧 **贡献代码**：[提交Pull Request](https://github.com/summer198971/vscode-svn/pulls)
- ⭐ **支持项目**：[GitHub Star](https://github.com/summer198971/vscode-svn)

### 🏆 **成为贡献者**
无论你是：
- 👨‍💻 **开发者**：提交代码、修复Bug
- 📝 **文档专家**：完善文档、翻译内容
- 🎨 **设计师**：优化界面、提升体验
- 🧪 **测试人员**：发现问题、验证功能

我们都欢迎你的参与！

---

## 💝 支持项目

如果这个项目对你有帮助，请考虑：

1. ⭐ **给项目点个Star** - 这是对我们最大的鼓励
2. 🔄 **分享给同事朋友** - 让更多人受益
3. 📝 **提供反馈** - 帮助我们不断改进
4. 🤝 **参与贡献** - 成为项目的一部分

---

<div align="center">

## 🚀 立即体验全平台AI智能SVN！

**VSCode扩展市场搜索：`VSCode SVN`**

[![GitHub](https://img.shields.io/badge/GitHub-100000?style=for-the-badge&logo=github&logoColor=white)](https://github.com/summer198971/vscode-svn)
[![VSCode](https://img.shields.io/badge/VSCode-0078D4?style=for-the-badge&logo=visual%20studio%20code&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=pengfeiSummer.vscode-svn-ai)

**让版本控制变得简单、智能、高效！**

</div>

## 技术栈
- TypeScript
- VS Code Extension API
- SVN命令行工具集成
- 编辑器语言模型、OpenAI 兼容接口和 DashScope 接口

## 贡献指南
欢迎提交问题报告和功能请求。如果您想贡献代码，请先开issue讨论您想要更改的内容。

## 许可证
[MIT](LICENSE)
