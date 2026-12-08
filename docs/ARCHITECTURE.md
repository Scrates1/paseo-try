# Paseo Try 技术架构与模块契约设计文档

> 版本：`v1.0-draft` · 工作目录：[2026-12-08-paseo_try](file:///home/socrates/src/tries/2026-12-08-paseo_try) · 目标基线：`Paseo >= 0.15.2`

已完成 Paseo 底层协议核查（确认了 `project.remove.request` 与 `emptyProjects` 左侧栏残留机制），现进入独立自研内核与双外壳契约的完整架构定稿。

---

## 1. 设计目标、知识产权边界与商业化战略

### 1.1 要解决的核心问题

Paseo 现有的项目管理采用 **`Project → Workspace/Worktree → Agent` 三层静态注册树**，在高频实验与多项目切换场景下存在三大结构性摩擦：

1. **新建路径过重（4～5 步弹窗向导）**：新建实验必须经过 `Add project → 选 Host/方式 → 选父目录 → 填目录名 → 再建 Workspace/Agent`。
2. **检索割裂且强依赖预先注册**：原生左侧栏只能展示已写入 [projects.json](file:///home/socrates/.paseo/projects/projects.json) 的项目，无法直接发现磁盘上（如 `~/src/tries` 或 `~/documents/code`）未注册的目录，也缺乏时间衰减与词边界模糊排序。
3. **临时实验污染左侧栏（`emptyProjects` 墓地效应）**：经核查 Paseo `0.15.2` 协议层（[messages.js](file:///home/socrates/.local/share/paseo-runtime/app/node_modules/@getpaseo/protocol/dist/messages.js#L3761-L3792)），单纯调用 `workspaces.archive` 归档工作区后，父级项目仍会作为 `emptyProjects` 常驻左侧栏，导致临时实验越积越多。

### 1.2 知识产权（IP）与商业化合规边界

结合未来商业化售卖（独立插件套件或自有品牌定制发行版）的诉求，系统采用 **Clean-Room 内核隔离架构**：

| 组件层 | 代码归属与依赖约束 | 协议与商业化策略 |
| :--- | :--- | :--- |
| **`packages/try-core`**<br>（自研核心引擎） | **100% 原创 TypeScript 实现**；零 `@getpaseo/*` 运行时耦合，零 `tobi/try` Ruby 代码拷贝（仅在交互理念与目录命名习惯上保持终端互通） | **完全自有版权（可闭源专有 / 双协议授权）**；可独立移植至 Paseo 插件、自有品牌 Fork 版客户端、CLI 或 VS Code 扩展 |
| **`packages/paseo-try`**<br>（阶段 1：Paseo 插件壳） | 仅依赖 `@getpaseo/plugin` 公共契约与 `zod`，把 `try-core` 桥接到 Paseo Daemon 与多端 UI（Web / Desktop / iOS / Android） | 自有协议发布；通过 Paseo Daemon 动态分发 `clientBundle`，即装即用且天然兼容 [paseo-fleet](file:///home/socrates/documents/code/paseo-fleet) 多机同步 |
| **`Shell B`（预留）**<br>（阶段 2：自有品牌发行版） | 基于 `getpaseo/paseo` 改签 **Apache-2.0** 后的主线提交，仅在 `packages/app` 左侧栏做薄组件替换接入 `try-core` | 遵守 Apache-2.0 第 4/6 条：更换自有品牌名与 Logo、保留上游版权声明与修改标注、发版前扫描剔除 GPL/非商用第三方子依赖 |

> [!IMPORTANT]
> **终端 `try` 100% 双向互通约定**：`try-core` 默认读写与终端 [try.rb](file:///home/socrates/anaconda3/envs/try-ruby/share/rubygems/gems/try-cli-1.10.1/try.rb) 完全一致的 `~/src/tries`（实验区）与 `~/documents/code`（正式项目区），并在每次打开目录时通过 `utimes` 刷新目录 `mtime`，使终端 `try` 与 Paseo 内的时间衰减排序实时同步。

---

## 2. 总体分层架构与仓库目录拓扑

### 2.1 六边形分层拓扑（Hexagonal Architecture）

```mermaid
flowchart TD
    subgraph ClientSurfaces["客户端交互层 (Web / Electron / iOS / Android)"]
        SidebarHeader["左侧栏置顶入口 (addSidebarHeaderItem)"]
        QuickPopover["侧栏速查浮层 (SidebarPopover)"]
        OmniScreen["Try 全键盘单框主面板 (addScreen)"]
        CmdCenter["Cmd/Ctrl+K 命令中心 & /try 斜杠命令"]
        SettingsUI["插件设置页 (addSettingsScreen)"]
    end

    subgraph PluginBridge["阶段 1 插件桥接层 (packages/paseo-try)"]
        RpcContracts["Zod 强类型 RPC 契约 (shared/contracts.ts)"]
        ServerEntry["PluginServerContext 控制器 (index.server.ts)"]
        PaseoAdapter["PaseoDaemonHostAdapter (实现 WorkspaceHostPort)"]
    end

    subgraph CleanCore["100% 独立自研内核 (packages/try-core)"]
        OmniParser["单框意图解析器 (OmniIntentParser)"]
        CatalogEngine["双层目录合并与状态融合器 (CatalogScanner)"]
        FuzzyRanker["时间衰减 x 词边界模糊评分器 (TryScorer)"]
        LifecycleSvc["生命周期服务 (Create / Clone / Worktree / Graduate / Cleanup)"]
        AutoStow["闲置实验自动收纳状态机 (AutoArchiveSweeper)"]
        Ports["抽象端口 (WorkspaceHostPort / FilesystemPort / GitPort)"]
    end

    subgraph HostInfra["宿主机基础设施"]
        DiskTries["~/src/tries (YYYY-MM-DD-* 实验区 + 转正软链)"]
        DiskCode["~/documents/code (正式项目仓库区)"]
        TrashDir["可恢复回收站 (~/.local/share/Trash 或 ~/.paseo-try-trash)"]
        PaseoDaemon["Paseo Daemon (PaseoApi + project.remove 桥接)"]
    end

    SidebarHeader --> QuickPopover
    SidebarHeader --> OmniScreen
    QuickPopover -->|"openScreen 跳板参数"| OmniScreen
    CmdCenter --> OmniScreen
    OmniScreen <-->|"Plugin RPC"| RpcContracts
    SettingsUI <-->|"useSettings"| RpcContracts
    RpcContracts <--> ServerEntry
    ServerEntry --> LifecycleSvc
    ServerEntry --> CatalogEngine
    ServerEntry --> AutoStow
    CatalogEngine --> FuzzyRanker
    LifecycleSvc --> OmniParser
    CatalogEngine --> Ports
    LifecycleSvc --> Ports
    AutoStow --> Ports
    Ports --> PaseoAdapter
    PaseoAdapter --> PaseoDaemon
    PaseoAdapter --> DiskTries
    PaseoAdapter --> DiskCode
    PaseoAdapter --> TrashDir
```

### 2.2 仓库目录结构（Monorepo-lite 设计）

在当前工作区 `/home/socrates/src/tries/2026-12-08-paseo_try`（转正后可迁入 `~/documents/code/paseo-try`）采用单仓库双模块清晰隔离，`paseo-plugin.json` 位于根目录以便 `paseo plugin install .` 一键安装：

```text
paseo-try/
├── paseo-plugin.json              # Paseo 插件清单 (id: "paseo-try", paseo: ">=0.15.2")
├── package.json                   # TypeScript + Zod + React Native 类型 + Node 原生测试脚本
├── tsconfig.json                  # 严格模式 + 路径约束（禁止 core 反向引用 client/server）
├── index.client.tsx               # Paseo 插件客户端入口（极薄挂载壳）
├── index.server.ts                # Paseo 插件服务端入口（RPC 绑定 + 定时自动收纳器）
├── docs/
│   └── ARCHITECTURE.md            # 本文档
├── core/                          # 【100% 独立自研内核：禁止 import 任何 @getpaseo/* 包】
│   ├── index.ts                   # 内核统一导出门面
│   ├── types.ts                   # 领域模型与抽象端口 (Ports) 定义
│   ├── scorer.ts                  # 时间衰减 × 词边界紧密度 Fuzzy 打分与高亮位置计算
│   ├── intent-parser.ts           # 单框输入意图识别（搜索/新建/Git URL/PR/Worktree）
│   ├── naming.ts                  # YYYY-MM-DD 前缀、重名递增 (-2 / 尾号+1)、slug 清洗
│   ├── catalog-service.ts         # tries + code 双层扫描、软链折叠去重、实时状态融合
│   ├── lifecycle-service.ts       # 新建(+git init)、Clone/PR、切 Worktree、Graduate 转正、改名、清理
│   ├── auto-stow.ts               # 闲置实验自动收纳评估器（纯确定性状态机）
│   └── guards.ts                  # 路径越界防护、软链逃逸校验、活跃 Agent 互斥锁
├── shared/                        # 插件前后端共享 Schema
│   ├── settings.ts                # defineSettings 配置项定义与校验
│   └── contracts.ts               # defineRpc 强类型前后端通信契约
├── server/                        # Paseo 宿主适配层
│   ├── node-fs-git-adapter.ts     # FilesystemPort & GitPort 的 Node.js 安全实现
│   ├── paseo-host-adapter.ts      # WorkspaceHostPort 的 PaseoApi + CLI 桥接实现
│   └── sweeper-scheduler.ts       # 后台定时收纳调度与生命周期 Hook 监听
├── client/                        # Paseo 多端 UI 层 (Web / Electron / iOS / Android)
│   ├── try-screen.tsx             # 全键盘 Search-is-Create 主面板 + 瞬时跳转跳板
│   ├── sidebar-header.tsx         # 左侧栏置顶入口 + QuickPopover 速查浮层
│   ├── graduate-modal.tsx         # Ctrl+G 转正预览与目标名编辑弹窗
│   ├── cleanup-bar.tsx            # Ctrl+D 批量收纳/回收站确认底栏
│   ├── settings-screen.tsx        # 插件可视化配置页
│   └── i18n.ts                    # 中英双语文案字典
└── tests/                         # 全链路自动化测试
    ├── scorer.test.ts             # 模糊评分、排序稳定性与高亮坐标单测
    ├── intent-parser.test.ts      # 普通词、日期碰撞、GitHub URL/PR、wt 语法单测
    ├── lifecycle.test.ts          # 真实临时目录新建(+git init)、Worktree 转正软链、回收站单测
    ├── auto-stow.test.ts          # 闲置判定、运行中 Agent 保护、tries vs code 区分策略单测
    └── plugin-contract.test.ts    # RPC 契约集成测试与路径逃逸红队反例测试
```

---

## 3. 核心领域模型与算法契约（`core/`）

`core/` 模块是整个产品的核心资产，**严禁导入 `@getpaseo/*` 或 React**，所有外部副作用通过显式注入的 Port 完成。

### 3.1 领域实体契约（`core/types.ts`）

```typescript
export type ProjectTier = "try" | "code";

export type LiveWorkspaceState =
  | "unregistered"   // 仅存在于磁盘，尚未注册进宿主（零侧边栏占用）
  | "idle"           // 已在宿主打开，当前无运行中 Agent
  | "running"        // 至少 1 个 Agent 正在执行 Turn
  | "needs_input"    // 存在等待权限批准或人工确认的 Agent
  | "attention"      // Agent 刚完成或报错待查看
  | "archiving";     // 正在归档过渡中

export interface LiveWorkspaceSummary {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly title: string | null;
  readonly branch: string | null;
  readonly kind: "directory" | "local_checkout" | "checkout" | "worktree";
  readonly state: Exclude<LiveWorkspaceState, "unregistered">;
  readonly activeAgentCount: number;
  readonly runningAgentCount: number;
  readonly lastActivityAtMs: number | null;
  readonly diffStat: { readonly additions: number; readonly deletions: number } | null;
}

export interface TryCatalogItem {
  /** 稳定主键：`tier:realpath` */
  readonly id: string;
  readonly tier: ProjectTier;
  /** 目录基名，例如 "2026-12-08-paseo_try" 或 "paseo-fleet" */
  readonly basename: string;
  /** 剥离 YYYY-MM-DD- 后的语义短名，例如 "paseo_try" */
  readonly displayName: string;
  /** 若带 YYYY-MM-DD- 前缀则为 "2026-12-08"，否则为 null */
  readonly datePrefix: string | null;
  /** 物理真实路径（若为转正软链，指向转正后的 code 目录） */
  readonly realPath: string;
  /** 扫描入口路径（若为转正软链，保留 tries 下的原软链路径用于溯源） */
  readonly entryPath: string;
  readonly isSymlink: boolean;
  /** 若该正式项目由 tries 转正而来，记录关联的历史软链名 */
  readonly graduatedFromTryName: string | null;
  readonly isGitRepo: boolean;
  readonly isGitWorktree: boolean;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  /** 融合后的实时活动时间戳：max(mtimeMs, workspace.lastActivityAtMs) */
  readonly effectiveActivityMs: number;
  /** 关联的 Paseo 活跃工作区列表（可能为 0、1 或多个分支 Worktree） */
  readonly workspaces: readonly LiveWorkspaceSummary[];
  readonly aggregateState: LiveWorkspaceState;
}

export interface ScoredCatalogItem {
  readonly item: TryCatalogItem;
  readonly score: number;
  /** 针对 item.basename 的匹配字符索引集合，供 UI 精确高亮 */
  readonly highlightPositions: readonly number[];
}
```

### 3.2 软链去重融合规则（`tries ↔ code` 双层合并）

当一个实验通过 `Graduate` 从 `~/src/tries/2026-12-08-foo` 迁移到 `~/documents/code/foo` 并在原处留下软链 `🔗` 时，双层扫描器会同时在 `triesRoot` 和 `codeRoot` 扫到指向同一 `realPath` 的两条记录。`CatalogScanner` 执行**确定性折叠去重**：
- 以 `realPath` 为归并键合并为**单条** `tier: "code"` 记录；
- 将 `graduatedFromTryName: "2026-12-08-foo"` 挂在该记录上作为检索别名（用户输入旧日期或旧实验名如 `12-08 foo` 依然能搜到它！），彻底避免列表出现重复双影。

### 3.3 时间衰减 × 词边界模糊打分公式（`core/scorer.ts`）

在兼容 `tobi/try` 经典体感的基础上，加入**宿主实时活跃态加权**：

1. **基础时间衰减分（`baseScore`）**：
   $$\Delta h = \frac{\max(0, \text{nowMs} - \text{effectiveActivityMs})}{3600 \times 1000}$$
   $$\text{recencyScore} = \frac{3.0}{\sqrt{\Delta h + 1.0}}$$
   - 日期前缀加分：`datePrefix !== null` 时 `+2.0`（鼓励近期实验自然浮出）；
   - 宿主活跃加分（仅在空查询或同梯队匹配时生效，确保正在干活的工作区不掉队）：
     - `needs_input`：`+4.0`
     - `running`：`+3.0`
     - `attention`：`+1.5`
     - `idle`（已打开但空闲）：`+0.6`

2. **空查询（`query === ""`）**：
   - 直接按 `baseScore` 降序返回全部条目，耗时 $< 1\text{ms}$。

3. **非空模糊查询（`query !== ""`）**：
   - 将空白符归一或按多词 Token / 子序列扫描目标串 $T = \text{basename.toLowerCase()}$（若 `basename` 未命中且存在 `graduatedFromTryName`，回退匹配历史别名）：
   - 按序定位查询字符 $q_0, q_1, \dots, q_{k-1}$ 在 $T$ 中的位置 $p_0 < p_1 < \dots < p_{k-1}$（任一字符未找到则淘汰）：
     - 每个命中字符基础分：`+1.0`
     - **词边界奖励**（$p_i = 0$ 或 $T[p_i - 1]$ 为非字母数字如 `-`、`_`、`.`）：`+1.0`
     - **连续紧密度奖励**（对 $i > 0$，间隔 $g = p_i - p_{i-1} - 1$）：$+\frac{2.0}{\sqrt{g + 1}}$
   - **跨度密度乘子**与**短名紧凑乘子**：
     $$\text{finalScore} = \left(\text{baseScore} + \text{matchPoints}\right) \times \frac{k}{p_{k-1} + 1} \times \frac{10.0}{|T| + 10.0}$$

### 3.4 单框意图解析语法（`core/intent-parser.ts`）

用户无需切换任何下拉框，同一个输入框自动识别 4 类确定性意图：

| 输入模式示例 | 识别出的 `OmniIntent` 类型 | 列表底部/顶部合成的动作行 (`SynthesizedAction`) | `Enter` / `Shift+Enter` 行为 |
| :--- | :--- | :--- | :--- |
| `""`（空输入） | `browse` | 底部附带：`+ 新建今日空白实验 (2026-12-08-untitled)` | 浏览按活跃度+时间衰减排序的列表 |
| `kv cache` 或 `s5m2_speed` | `search_or_create` | 模糊过滤已有项 + 底部常驻：<br>`+ 📂 新建实验: 2026-12-08-kv-cache`（若当日已存在则自动算好 `2026-12-08-kv-cache-2`；若以数字结尾如 `demo1` 已存在则递增为 `demo2`） | 选中已有项回车 → 秒开跳转；<br>选中新建行（或随时按 `Ctrl+T`）→ 建目录 + 自动 `git init` + 打开 Workspace（`Shift+Enter` 同步拉起新 Agent） |
| `https://github.com/owner/repo`<br>`git@github.com:owner/repo.git`<br>`gh:owner/repo [custom-slug]` | `clone_repo` | 顶部高亮主动作：<br>`📥 克隆仓库到实验区: 2026-12-08-owner-repo` | 在 `triesRoot` 创建带日期目录 → 执行 `git clone` → 打开 Paseo Workspace 并跳转 |
| `https://github.com/owner/repo/pull/123` | `checkout_pr` | 顶部高亮主动作：<br>`🔀 检出 PR #123 到实验区: 2026-12-08-repo-pr-123` | 克隆仓库 → `git fetch origin pull/123/head:pr-123` → `git checkout pr-123` → 打开 Workspace 并跳转 |
| `wt <repo模糊词> [topic]`<br>例：`wt fleet fix-lease` | `cut_worktree` | 自动匹配 `code` 区的 `paseo-fleet`，顶部生成：<br>`🌿 从 paseo-fleet 切独立 Worktree: 2026-12-08-paseo-fleet-fix-lease` | 从目标 Git 仓库切出新分支 `try/2026-12-08-fix-lease` 到 `triesRoot` 对应目录 → 打开 Workspace 并跳转 |

### 3.5 项目全生命周期与“闲置自动收纳”底层机制

```mermaid
stateDiagram-v2
    [*] --> DiskOnlyTry: "+ 新建实验 (mkdir + git init)"
    DiskOnlyTry --> ActiveTryWorkspace: "打开 / Shift+Enter 启动 Agent"
    ActiveTryWorkspace --> ActiveTryWorkspace: "Agent 运行中 / 交互中 (刷新 mtime)"
    ActiveTryWorkspace --> DiskOnlyTry: "闲置超 N 小时自动收纳 (project.remove，磁盘保留!)"
    DiskOnlyTry --> ActiveTryWorkspace: "随时在 Try 搜索框回车秒唤醒"
    ActiveTryWorkspace --> GraduatedCodeProject: "Ctrl+G 一键转正 (迁移至 code + tries 留软链)"
    DiskOnlyTry --> GraduatedCodeProject: "Ctrl+G 一键转正"
    DiskOnlyTry --> Trashed: "Ctrl+D 移入可恢复回收站"
    ActiveTryWorkspace --> Trashed: "Ctrl+D 归档并移入回收站 (无运行中 Agent 时)"
```

#### 关键设计发现：为什么 `tries` 自动收纳必须调 `project.remove` 而不是 `workspace.archive`？

通过对 Paseo `0.15.2` 服务端 [session.js](file:///home/socrates/.local/share/paseo-runtime/app/node_modules/@getpaseo/server/dist/server/server/session.js#L2722-L2776) 与 [workspace-registry.js](file:///home/socrates/.local/share/paseo-runtime/app/node_modules/@getpaseo/server/dist/server/server/workspace-registry.js#L327-L332) 的源码级核查：
1. 若仅调用 `paseo.workspaces.archive(workspaceId)`：工作区虽被归档，但 `projects.json` 中的 `Project` 记录仍在，Paseo 协议会将其放入 `emptyProjects` 下发给所有客户端，**原生左侧栏依然会挂着一排排空项目壳**。
2. 而调用 `project.remove.request`（对应 CLI `paseo project delete <projectId>`）：
   - 服务端会先安全归档该项目下的活跃工作区与终端，再从 [projects.json](file:///home/socrates/.paseo/projects/projects.json) 移除注册记录，并向所有客户端实时广播 `removedProjectId`；
   - **`FileBackedProjectRegistry.remove` 绝对不会触碰或删除磁盘上的任何真实文件！**
3. 因此，`AutoArchiveSweeper` 采用**双层差异化收纳策略**：
   - **针对 `triesRoot`（`~/src/tries/*`）下的实验项目**：当满足 ① 该项目下**所有** Workspace 均无 `running` / `initializing` / `needs_input` / `attention` 状态的 Agent；② 距离最后活跃时间 `now - effectiveActivityMs >= autoArchiveIdleHours * 3600_000`；③ 未被手动 Pin 锁定时，调用 `unregisterProjectKeepFiles(projectId)` —— **原生左侧栏瞬间清零该实验行，而磁盘目录 100% 完好保留，下次在 `Try` 面板敲几个字母回车即可 0.2 秒重新挂载打开**。
   - **针对 `codeRoot`（`~/documents/code/*`）下的正式项目**：永不自动注销父级 `Project`（保留你为正式仓库配置的 Worktree Setup 脚本与自定义图标），确保正式项目资产稳固。

### 3.6 六边形端口契约（`core/types.ts`）

```typescript
export interface FilesystemPort {
  listDirectories(rootPath: string): Promise<readonly RawDirStat[]>;
  exists(targetPath: string): Promise<boolean>;
  mkdir(targetPath: string): Promise<void>;
  touch(targetPath: string, timeMs?: number): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  symlink(targetPath: string, linkPath: string): Promise<void>;
  moveToTrash(targetPath: string, trashRoot: string): Promise<{ trashedTo: string }>;
  removeRecursive(targetPath: string): Promise<void>;
  realpath(targetPath: string): Promise<string>;
}

export interface GitPort {
  isGitRepository(dirPath: string): Promise<{ isRepo: boolean; isWorktree: boolean }>;
  initRepository(dirPath: string): Promise<void>;
  cloneRepository(input: {
    remoteUrl: string;
    targetDir: string;
    prNumber?: number;
  }): Promise<{ branch: string | null }>;
  addWorktree(input: {
    repoDir: string;
    targetDir: string;
    branchName: string;
  }): Promise<void>;
  moveWorktree(input: {
    oldWorktreeDir: string;
    newWorktreeDir: string;
  }): Promise<void>;
}

export interface WorkspaceHostPort {
  listLiveProjectsAndWorkspaces(): Promise<{
    projects: readonly HostProjectRecord[];
    workspaces: readonly LiveWorkspaceSummary[];
  }>;
  openDirectoryWorkspace(input: {
    cwd: string;
    title?: string;
    spawnAgent?: {
      providerModel: string;
      modeId?: string;
      thinkingOptionId?: string;
      initialPrompt?: string;
    };
  }): Promise<{
    workspaceId: string;
    projectId: string;
    agentId: string | null;
  }>;
  archiveWorkspace(workspaceId: string): Promise<void>;
  /** 仅从宿主注册表注销 Project 及其空闲 Workspace，严禁删除磁盘目录 */
  unregisterProjectKeepFiles(projectId: string): Promise<void>;
}
```

---

## 4. 阶段 1 Paseo 插件壳契约（`shared/`、`server/`、`client/`）

### 4.1 插件设置契约（`shared/settings.ts`）

使用 `@getpaseo/plugin` 的 `defineSettings` 注册可视化设置，支持跨端实时修改与持久化（保存在 `~/.paseo/plugin-settings/paseo-try`）：

| 字段名 | 类型与默认值 | 说明 |
| :--- | :--- | :--- |
| `triesRoot` | `string` (默认 `"~/src/tries"`) | 实验目录根路径（与终端 `TRY_PATH` 对齐） |
| `codeRoot` | `string` (默认 `"~/documents/code"`) | 正式项目根路径（`Graduate` 转正目标目录，支持附加额外扫描根目录列表 `extraCodeRoots`） |
| `autoGitInit` | `boolean` (默认 `true`) | 新建空白实验目录时自动执行 `git init`（开箱即享 Paseo Diff 与 Worktree 能力） |
| `leaveSymlinkOnGraduate` | `boolean` (默认 `true`) | `Ctrl+G` 转正迁入 `codeRoot` 后，在 `triesRoot` 原位置保留 `🔗` 软链不断旧路径 |
| `shiftEnterAgentProfile` | `string` (默认 `"auto"`) | `Shift+Enter` 直接拉起新 Agent 时使用的 `provider/model` 或 `~/.paseo/config.json` 中的 Profile ID |
| `autoArchiveEnabled` | `boolean` (默认 `true`) | 开启 `triesRoot` 闲置实验自动从原生左侧栏收纳 |
| `autoArchiveIdleHours` | `number` (默认 `12`，范围 `1..720`) | 无活跃 Agent 且无文件/会话活动超过该小时数后自动收纳 |
| `cleanupDefaultMode` | `"stow" \| "trash"` (默认 `"trash"`) | `Ctrl+D` 清理时的默认安全级别（移入可恢复回收站 vs 仅从左侧栏收纳；彻底物理删除需二次勾选确认） |

### 4.2 前后端 Zod RPC 契约（`shared/contracts.ts`）

所有 Client ↔ Server 交互均通过 `defineRpc` 强类型校验：

1. **`tryCatalogQueryRpc` (`try.catalog.query`)**
   - **Input**: `{ query: string; limit?: number; tierFilter?: "all" | "try" | "code" }`
   - **Output**:
     - `intent`: 解析出的当前单框意图（含预览目标路径与冲突消解后的最终目录名）
     - `entries`: `ScoredCatalogItem[]`（带 `highlightPositions`、目录层级标签、实时 Agent 状态与 `diffStat`）
     - `synthesizedAction`: 合成的 `+ 新建` / `📥 Clone` / `🔀 Checkout PR` / `🌿 Cut Worktree` 动作描述
     - `stats`: `{ totalTries: number; totalCode: number; activeTryWorkspaces: number; lastAutoStowCount: number }`
2. **`tryExecuteIntentRpc` (`try.intent.execute`)**
   - **Input**: `{ action: "open" | "create" | "clone" | "checkout_pr" | "cut_worktree"; targetPath?: string; query?: string; remoteUrl?: string; prNumber?: number; sourceRepoPath?: string; topic?: string; spawnAgent: boolean }`
   - **Output**: `{ workspaceId: string; projectId: string; agentId: string | null; cwd: string; createdNew: boolean }`
3. **`tryGraduateRpc` (`try.lifecycle.graduate`)**
   - **Input**: `{ sourceTryPath: string; targetName: string }`
   - **Output**: `{ newPath: string; symlinkPath: string | null; workspaceId: string; projectId: string }`
4. **`tryRenameRpc` (`try.lifecycle.rename`)**
   - **Input**: `{ targetPath: string; newBasename: string }`
   - **Output**: `{ newPath: string; workspaceId: string | null }`
5. **`tryCleanupRpc` (`try.lifecycle.cleanup`)**
   - **Input**: `{ targetPaths: string[]; mode: "stow" | "trash" | "hard_delete"; forceDirty?: boolean }`
   - **Output**: `{ processed: Array<{ path: string; outcome: "stowed" | "trashed" | "deleted"; trashedTo?: string }>; blocked: Array<{ path: string; reason: string }> }`
6. **`trySweepNowRpc` (`try.sweeper.run`)**
   - **Input**: `{ dryRun?: boolean }`
   - **Output**: `{ candidates: string[]; stowedProjectIds: string[]; skippedActiveCount: number }`

### 4.3 客户端多槽位交互与“零延迟跳转”设计（`client/`）

```mermaid
sequenceDiagram
    participant User as 用户 (键盘/触控)
    participant Sidebar as 左侧栏置顶项 / Cmd+K
    participant Screen as Try 全键盘主面板 (PluginScreen)
    participant Server as 插件服务端 (TryCore + PaseoAdapter)
    participant HostNav as Paseo Host Navigation

    User->>Sidebar: 点击左侧栏顶部 "⚡ Try" 或 Cmd+K 回车
    Sidebar->>Screen: openScreen({ screenId: "try" }) (输入框自动聚焦)
    User->>Screen: 输入 "paseo try" 或按 ↑/↓ 选择
    Screen->>Server: rpc(tryCatalogQueryRpc, { query })
    Server-->>Screen: 返回毫秒级 Fuzzy 排序结果 + "+ 新建: 2026-12-08-paseo-try-2"
    User->>Screen: 按 Enter (或 Shift+Enter 直起 Agent)
    Screen->>Server: rpc(tryExecuteIntentRpc, { ..., spawnAgent })
    Server->>Server: mkdir + git init (若新建) / utimes 刷 mtime / workspaces.open
    Server-->>Screen: { workspaceId, agentId }
    alt spawnAgent === true 且返回了 agentId
        Screen->>HostNav: props.navigation.openAgent({ agentId, serverId: host.id })
    else 普通打开/新建工作区
        Screen->>HostNav: props.navigation.openWorkspace({ workspaceId, serverId: host.id })
    end
```

#### 跨槽位跳转细节处理（针对 Paseo `0.15.2` Bundle 实测边界）
- **实测边界**：在 Paseo `0.15.2` 中，`props.navigation.openWorkspace` 仅注入在 `PluginScreenProps` 与 `PluginPanelProps` 上，未直接注入 `PluginPopoverProps`。
- **双通道设计**：
  1. **主通道（点击左侧栏顶部 `⚡ Try` 主行 / `Cmd+K`）**：直接进入 `TryScreen`，输入框 `autoFocus`，拥有完整键盘快捷键（`↑/↓`、`Enter`、`Shift+Enter`、`Ctrl+T` 立即新建、`Ctrl+G` 转正、`Ctrl+R` 改名、`Ctrl+D` 批量标记收纳/回收、`Esc` 清空）并直接调用 `props.navigation.openWorkspace` 秒跳。
  2. **速查通道（左侧栏置顶项右侧闪电小按钮打开 `SidebarPopover`）**：在浮层内点击任意近期项目时，调用 `close()` + `openScreen({ screenId: "try", params: { jumpWorkspaceId, jumpAgentId } })`；`TryScreen` 在挂载首帧检测到 `jumpWorkspaceId` 立即触发 `props.navigation.openWorkspace` 完成无感瞬跳。
  3. **工作区内快捷动作**：
     - 注册 `context: "workspace"` 的 Command Center 项 **`🎓 Try: 将当前实验转正到正式目录 (Graduate)`** 与 **`📥 Try: 收纳当前实验工作区`**；
     - 注册 `/try <query>` 斜杠命令，在任意对话输入框内可直接检索或切新实验。

---

## 5. 阶段 2 预留：自有品牌发行版（原生左侧栏薄替换）契约

当后续准备打包自有品牌商业版（或自编译桌面/Web 极客版）时，`core/` 无需改动一行代码：

1. **Fork 基线要求**：从 `getpaseo/paseo` 改签 `Apache-2.0` 后的最新稳定 Tag 切出分支。
2. **最小侵入挂点（仅 2 处薄接合，确保上游 `git rebase` 零泥潭）**：
   - **服务端挂点**：在 `packages/server` 内置插件目录（`builtin-plugins/`）直接内置 `paseo-try` 服务端模块；
   - **客户端挂点**：在 `packages/app` 左侧边栏头部挂载常驻 `<TryOmniSidebarBox />`，并在侧边栏视图模式中增加 `"try-stream"`（与原有的 `groupByProject` / `groupByStatus` 并列），直接消费同一套 `tryCatalogQueryRpc` 与 `tryExecuteIntentRpc`，同时绑定宿主全局快捷键 `Cmd/Ctrl + J` 一键聚焦左侧栏单框。
3. **商业发布合规自动化门禁**：
   - 品牌配置抽离（替换产品名、Bundle ID、图标与配色主题，移除 Paseo 商标素材）；
   - 根目录保留 `NOTICE` 与 `THIRD-PARTY-LICENSES.txt`（包含 Mohamed Boudra 的 Apache-2.0 版权声明及 Tobi Lutke 的 MIT 参考致谢）；
   - CI 增加许可证白名单检查（仅允许 `MIT / Apache-2.0 / BSD / ISC / 0BSD`，拦截任何 GPL/AGPL 依赖混入分发产物）。

---

## 6. 安全红线与并发不变量（Safety & Invariants）

在文件系统变更（移动、改名、软链、回收站）与多 Agent 并发运行共存的环境下，`core/guards.ts` 强制执行以下 5 条硬约束：

1. **目录边界沙箱（Path Containment Invariant）**：
   - 所有写操作（`create` / `rename` / `graduate` / `trash` / `hard_delete`）必须先校验目标路径经 `path.resolve` 及父目录 `realpath` 解析后严格位于 `triesRoot` 或 `codeRoot` 子树内部；
   - 严禁操作 `triesRoot` / `codeRoot` 根目录本身、`$HOME`、`/`，严禁目录名包含 `/`、`\`、`..` 或控制字符。
2. **运行中 Agent 物理互斥锁（Active-Agent Mutation Guard）**：
   - 当某目录关联的任何 Workspace 处于 `running` 或 `needs_input` 状态时，**硬性拒绝**对该目录执行 `Graduate`（移动路径）、`Rename`（改名）、`Trash/Delete`（删除）以及 `Auto-Archive`（自动收纳），防止正在执行工具调用的 Agent 因 `cwd` 失效而损坏文件或崩溃。
3. **非破坏性默认清理（Recoverable-First Cleanup）**：
   - 自动收纳器（`AutoArchiveSweeper`）在代码层面**不持有**任何 `fs.rm` 或 `moveToTrash` 引用（物理只读磁盘，仅调用 `WorkspaceHostPort.unregisterProjectKeepFiles`），从架构上杜绝“后台自动删代码”的可能；
   - 手动 `Ctrl+D` 默认移动至带时间戳的可恢复回收站（优先生效系统 XDG Trash `~/.local/share/Trash`，回退至 `~/.paseo-try-trash/YYYY-MM-DD/`），且当检测到未提交 Git 改动（`git status --porcelain` 非空）时显式提示二次确认。
4. **转正原子性与失败回滚（Transactional Graduate）**：
   - `Graduate` 执行顺序固定为：① 校验目标 `codeRoot/<name>` 不存在且无运行中 Agent → ② 先归档/注销旧路径 Paseo Workspace → ③ 执行目录迁移（若 `.git` 为文件即 Git Worktree，调用 `git worktree move` 保持主仓库 `.git/worktrees` 元数据完好；否则同盘 `fs.rename`，跨分区回退 `cp -a + rename`）→ ④ 在 `triesRoot` 创建指向新路径的软链（若软链创建失败不回滚主目录但返回告警）→ ⑤ 在新路径打开 Paseo Workspace。
5. **并发幂等与防抖**：
   - 服务端对同一 `realPath` 的生命周期变更维护进程内异步互斥锁（`AsyncPathMutex`），防止双击回车或定时收纳器与用户手动打开撞车。

---

## 7. 阶段 1 工程落地切片与验收计划

确认本设计后，我们将按以下 3 个正交模块切片推进开发与验证，并在完成后直接安装进你本机 `~/.paseo` 实测：

| 切片编号 | 模块范围 | 交付物与自动化验收标准 |
| :--- | :--- | :--- |
| **Slice 1**<br>`try-core` 纯内核引擎 | `core/*` + `tests/scorer.test.ts`、`intent-parser.test.ts`、`lifecycle.test.ts`、`auto-stow.test.ts` | 零 `@getpaseo/*` 依赖；100% 覆盖 Fuzzy 词边界打分、高亮位置计算、当日重名递增、Git 初始化、Worktree 转正软链折叠、路径逃逸拦截与闲置收纳状态机测试 |
| **Slice 2**<br>插件共享契约与 Daemon 服务端 | `paseo-plugin.json`、`shared/*`、`server/*`、`index.server.ts` + `tests/plugin-contract.test.ts` | 完成 Zod RPC 契约、`NodeFsGitAdapter`、`PaseoDaemonHostAdapter`（含 `paseo project delete` 无损收纳桥接）与定时 `SweeperScheduler` |
| **Slice 3**<br>多端全键盘 UI 与本机实装验收 | `client/*`、`index.client.tsx` + `paseo plugin install` 实机联调 | 完成左侧栏置顶入口 + 速查浮层、全键盘 `TryScreen`（搜即建 / URL&PR Clone / Worktree / `^G` 转正 / `^R` 改名 / `^D` 批量回收站）、`Cmd+K` 与 `/try` 接入、中英双语设置页，并通过 `tsc --noEmit`、全量单测与本机 Paseo Daemon `reload` 实测 |
