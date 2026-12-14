# Paseo Try

在 Paseo 左侧栏打开 **Try**，用同一个输入框找回已有项目、建立带日期的实验目录，或打开 Git 仓库开始工作。列表把磁盘目录和当前宿主的工作区合在一起，显示最近活动、Agent 状态和 Git 改动。

**Paseo Try is a search-or-create launcher for experiments and long-lived projects.** Open Try from the sidebar, type a name, and select an existing workspace or the proposed action. On web and desktop, Enter opens the selection and Shift+Enter also starts an Agent. On phones, use the **Go** button beside the search box (iOS also accepts the keyboard's Go key) and the **Start with Agent** toggle. A submit made while results are loading runs once, against that search, when the results arrive. The quick-search button beside Try opens a compact launcher whose Go opens the top match and only creates an experiment after a complete, error-free scan finds nothing.

## 安装与入口

在运行 Paseo 的宿主上使用 Paseo 0.15.2，准备好本插件的源码目录，将 `<path>` 替换为包含 `paseo-plugin.json` 的目录名。

```sh
paseo plugin install <path>
```

宿主编译客户端和服务端并分发界面。展开左侧栏点击 **Try**，或在工作区及 Agent 会话中输入 `/try <关键词>`。命令中心还提供当前工作区转正和无损收纳。插件设置可调整实验根目录、正式项目根目录、回收站、Agent 配置以及闲置发现规则。

## 单框语法

| 输入 | 结果 | 示例 |
| --- | --- | --- |
| 空输入 | 按分数浏览已有项目 | 点击项目的「打开」 |
| 名称或片段 | 模糊搜索，并在末行预览新实验的目录名 | `kv cache` → `YYYY-MM-DD-kv-cache` |
| Git 仓库 URL 或 GitHub 简写 | 克隆仓库，可指定目录后缀 | `gh:owner/repo demo` |
| GitHub PR URL | 克隆仓库并检出 PR | `https://github.com/owner/repo/pull/42` |
| `wt <repo> [topic]` | 从匹配的正式 Git 仓库创建独立 Worktree | `wt engine parser` |

预测目录名会考虑重名，实际创建时服务端会再次检查。方向键移动选择，Enter 执行，Shift+Enter 同时启动 Agent。Escape 清空搜索和勾选。输入框聚焦时，Alt+N 立即新建，Alt+G 转正，Alt+R 改名，Alt+D 处理当前项或已勾选项。

| 平台 | 执行当前项 | 同时启动 Agent |
| --- | --- | --- |
| 网页 / 桌面 | Enter 或输入框旁的「前往」 | Shift+Enter，或打开「同时启动 Agent」后按 Enter |
| iOS | 键盘上的「前往」键或「前往」按钮 | 打开「同时启动 Agent」后提交 |
| Android | 「前往」按钮（键盘回车只收起键盘） | 打开「同时启动 Agent」后点「前往」 |

结果仍在加载时提交，会在本次搜索结果返回后执行一次；继续输入或切换筛选会取消这次提交。速查弹窗的「前往」打开第一项，只有在扫描完整、没有目录错误且确实无匹配时才新建实验。触屏端也可直接点选每行动作和「创建并启动 Agent」，窄屏不会自动弹出键盘。

## 多设备选机与远端创建

当客户端连接多台 Paseo 设备时，主界面与侧栏速查顶部会显示当前目标设备选择器 `[设备名 ▾]`（单设备宿主保持原样）：

- **选机与默认设备**：点击 `[设备名 ▾]` 打开可滚动设备清单，可临时切换在线目标机（保留当前输入、清空待提交与勾选、使旧结果失效），或点击「设为默认」固定默认目标设备（也可在插件设置的「默认目标设备 ID」中配置，留空表示当前宿主）。离线设备不可选。`/try` 自动跟随当前工作区所在设备；`wt` 仅作用于所选目标机上的已注册 Git 仓库。
- **其他设备独立分组**：非当前目标的在线设备（含目标为远端时的本机）单独列在「其他设备（仅显式打开）」分组中，仅支持点击打开或启动 Agent，不参与方向键焦点，同名项绝不抢占 Enter。
- **远端检索范围与防误建**：远端设备仅查询该机在 Paseo 中**已登记的项目与工作区**（非完整磁盘扫描），并明确标注范围；远端扫描失败或不完整时不会自动新建实验。远端设备禁用转正、改名、收纳/清理与批量勾选等本机磁盘管理动作。
- **目标端版本与插件要求**：要在远端设备上直接新建实验、克隆仓库或检出 PR，目标设备须运行 **Paseo `>= 0.20.2`** 并安装启用最新版 `paseo-try` 插件（通过带 nonce/回执认证的 `workspace.create.before` 协议创建，认证通过后再单独启动 Agent）。在 **Paseo `0.15.2`** 或未安装新版插件的目标设备上，本机单机功能完全保留，远端新建会明确报错并提示升级/安装，不会产生任何残留目录或静默回落本机。

**Multi-device summary.** Use the `[device ▾]` selector to switch target hosts temporarily or pin a default host. Remote hosts list registered projects and workspaces only (never a full disk scan), never auto-create on incomplete/failed searches, and disable local disk-management actions. Remote creation requires Paseo `>= 0.20.2` with updated `paseo-try` installed and enabled on the target; Paseo `0.15.2` remains single-host compatible with zero side effects if targeted for remote creation.

## 从实验到正式项目

- **转正**会预览从实验目录到正式项目根目录的移动。默认去掉日期前缀，可以修改目标名。按设置保留旧名软链后，搜索旧名也能找到正式项目。改名或转正前请先结束活跃会话。
- **收纳**归档符合条件的工作区并移除侧栏项目记录，保留磁盘文件。后台只发现闲置候选，点击收纳后才执行。Paseo 0.15.2 会复核状态，其他标签页同时打开项目或终端时仍可能发生竞争。
- **回收站**保存被移走的实体目录，可从配置的回收目录移回。单独清理软链时只解除别名。永久删除需要再次确认，有未提交改动或 Git 状态不明时还需显式确认强制操作。

**Lifecycle in English.** Graduate moves an experiment into the projects root and can leave a searchable alias. Stow removes idle sidebar registrations while keeping files on disk. Trash moves files to a recoverable directory. Permanent deletion and cleanup of dirty worktrees require explicit confirmation.

## Clean-room 架构与验证

| 层 | 职责 |
| --- | --- |
| `shared/try-core/` | 零外部依赖的 TypeScript 内核，负责意图解析、模糊评分、目录与会话保护、生命周期和闲置判断。通过注入端口访问宿主能力。 |
| `shared/contracts.ts`、`shared/settings.ts` | 共享 RPC 输入输出和宿主设置的运行时校验。 |
| `server/`、`index.server.ts` | 将磁盘、Git 和 Paseo API 接到内核，注册处理器与只读后台发现任务。 |
| `client/`、`index.client.tsx` | 使用 Paseo Client SDK 和 React Native 渲染跨端界面，通过类型化 RPC 提交用户操作。 |

开发验证使用 Paseo 运行时的 Node、TypeScript 和真实插件编译器。可用 `PASEO_RUNTIME_APP` 指定运行时应用目录。下例使用 Linux 默认运行时位置，仓库无需安装 npm 依赖。

```sh
export PATH="$HOME/.local/share/paseo-runtime/node/bin:$PATH"
REQUIRE_PASEO_COMPILER=1 npm test
node "${PASEO_RUNTIME_APP:-$HOME/.local/share/paseo-runtime/app}/node_modules/typescript/bin/tsc" -p tsconfig.json --noEmit
```

编译测试在临时目录构建双端 bundle 并加载服务端入口。架构和保护条件见[设计文档](docs/ARCHITECTURE.md)。
