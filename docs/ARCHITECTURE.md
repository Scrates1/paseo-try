# Paseo Try 技术架构与模块契约设计文档

> 版本：`v1.1` · 工作目录：`~/src/tries/2026-12-08-paseo_try` · 目标基线：`Paseo >= 0.15.2` · 自研内核位置：`shared/try-core/`

已完成 Paseo 底层协议核查（确认了 `project.remove.request` 与 `emptyProjects` 左侧栏残留机制），现进入独立自研内核与双外壳契约的完整架构定稿。

---

## 1. 设计目标、知识产权边界与商业化战略

### 1.1 要解决的核心问题

Paseo 现有的项目管理采用 **`Project → Workspace/Worktree → Agent` 三层静态注册树**，在高频实验与多项目切换场景下存在三大结构性摩擦：

1. **新建路径过重（4～5 步弹窗向导）**：新建实验必须经过 `Add project → 选 Host/方式 → 选父目录 → 填目录名 → 再建 Workspace/Agent`。
2. **检索割裂且强依赖预先注册**：原生左侧栏只能展示已写入 `~/.paseo/projects/projects.json` 的项目，无法直接发现磁盘上（如 `~/src/tries` 或 `~/documents/code`）未注册的目录，也缺乏时间衰减与词边界模糊排序。
3. **临时实验污染左侧栏（`emptyProjects` 墓地效应）**：经核查 Paseo `0.15.2` 协议层（`$PASEO_RUNTIME_APP/node_modules/@getpaseo/protocol/dist/messages.js`），单纯调用 `workspaces.archive` 归档工作区后，父级项目仍会作为 `emptyProjects` 常驻左侧栏，导致临时实验越积越多。

### 1.2 知识产权（IP）与商业化合规边界

结合未来商业化售卖（独立插件套件或自有品牌定制发行版）的诉求，系统采用 **Clean-Room 内核隔离架构**：

| 组件层 | 代码归属与依赖约束 | 协议与商业化策略 |
| :--- | :--- | :--- |
| **`shared/try-core/`**<br>（自研核心引擎） | **100% 原创 TypeScript 实现**；零 `@getpaseo/*`、零 React、零 Node 内置模块（含 `node:*` 与裸 `fs`/`path`/`os`、`require`、`/// <reference>`）耦合，由 `tests/core-purity.test.ts` 自动守护；零 `tobi/try` Ruby 代码拷贝（仅在交互理念与目录命名习惯上保持终端互通） | **完全自有版权（可闭源专有 / 双协议授权）**；可独立移植至 Paseo 插件、自有品牌 Fork 版客户端、CLI 或 VS Code 扩展 |
| **仓库根插件壳**<br>（阶段 1：`index.*` + `server/` + `client/` + `shared/*.ts`） | 仅依赖 `@getpaseo/plugin` 公共契约与 `zod`，把 `try-core` 桥接到 Paseo Daemon 与多端 UI（Web / Desktop / iOS / Android） | 自有协议发布；通过 Paseo Daemon 动态分发 `clientBundle`，即装即用且天然兼容 `paseo-fleet` 多机同步 |
| **`Shell B`（预留）**<br>（阶段 2：自有品牌发行版） | 基于 `getpaseo/paseo` 改签 **Apache-2.0** 后的主线提交，仅在 `packages/app` 左侧栏做薄组件替换接入 `try-core` | 遵守 Apache-2.0 第 4/6 条：更换自有品牌名与 Logo、保留上游版权声明与修改标注、发版前扫描剔除 GPL/非商用第三方子依赖 |

> [!IMPORTANT]
> **终端 `try` 100% 双向互通约定**：`try-core` 默认读写与终端 `try`（`try-cli` gem 的 `try.rb`）完全一致的 `~/src/tries`（实验区）与 `~/documents/code`（正式项目区），并在每次打开目录时通过 `utimes` 刷新目录 `mtime`，使终端 `try` 与 Paseo 内的时间衰减排序实时同步。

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

    subgraph PluginBridge["阶段 1 插件桥接层 (index.server.ts / server / shared)"]
        RpcContracts["Zod 强类型 RPC 契约 (shared/contracts.ts)"]
        ServerEntry["PluginServerContext 控制器 (index.server.ts)"]
        PaseoAdapter["PaseoDaemonHostAdapter (实现 WorkspaceHostPort)"]
    end

    subgraph CleanCore["100% 独立自研内核 (shared/try-core)"]
        OmniParser["单框意图解析器 (OmniIntentParser)"]
        CatalogEngine["双层目录合并与状态融合器 (CatalogScanner)"]
        FuzzyRanker["时间衰减 x 词边界模糊评分器 (TryScorer)"]
        LifecycleSvc["生命周期服务 (Create / Clone / Worktree / Graduate / Cleanup)"]
        AutoStow["闲置候选只读探测 + 显式两阶段收纳 (AutoStowService)"]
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

在当前工作区 `~/src/tries/2026-12-08-paseo_try`（转正后可迁入 `~/documents/code/paseo-try`）采用单仓库清晰分层，`paseo-plugin.json` 位于根目录以便 `paseo plugin install .` 一键安装。由于 Paseo `0.15.2` 的 `compileDirectoryPlugin` 只接受 `index.client.tsx`、`index.server.ts`、`client/**`、`server/**`、`shared/**`，**自研内核必须位于 `shared/try-core/`**（而非顶层 `core/`），并且禁止任何 Node 内置模块与 React 导入：

```text
paseo-try/
├── paseo-plugin.json              # Paseo 插件清单 (id: "paseo-try", paseo: ">=0.15.2")          [Slice 2]
├── package.json                   # type: module；test: node --experimental-strip-types --test tests/*.test.ts
├── tsconfig.json                  # strict + noEmit + allowImportingTsExtensions + Bundler 解析
├── .gitignore                     # node_modules/、dist/、*.tsbuildinfo、coverage/、.DS_Store、*.log
├── index.client.tsx               # Paseo 插件客户端入口（极薄挂载壳）                              [Slice 3]
├── index.server.ts                # Paseo 插件服务端入口（RPC 绑定 + 只读候选探测调度）            [Slice 2]
├── docs/
│   └── ARCHITECTURE.md            # 本文档
├── shared/
│   ├── try-core/                  # 【100% 独立自研内核：零 node:* / 零裸内置模块 / 零 @getpaseo/* / 零 react*】
│   │   ├── index.ts               # 内核统一导出门面
│   │   ├── types.ts               # 领域模型与抽象端口 (FilesystemPort / GitPort / WorkspaceHostPort)
│   │   ├── posix-path.ts          # 纯字符串 POSIX 路径归一化/拼接/isStrictSubpath 沙箱校验
│   │   ├── guards.ts              # TryCoreError、AsyncLockRegistry、STOW_FENCE_KEY、路径沙箱、末级软链拦截、活跃会话保护
│   │   ├── session-graph.ts       # raw + realpath 双键归一、整 projectId 会话传递闭包、项目成员分组
│   │   ├── naming.ts              # YYYY-MM-DD 前缀、重名递增 (-2 / 尾号+1)、slug 清洗
│   │   ├── scorer.ts              # 时间衰减 × 词边界紧密度 Fuzzy 打分与精确高亮位置
│   │   ├── intent-parser.ts       # 单框输入意图识别（搜索/新建/Git URL/PR/Worktree）
│   │   ├── catalog-service.ts     # tries + code + extraCodeRoots 扫描、坏软链隔离、软链折叠、别名状态融合
│   │   ├── lifecycle-service.ts   # 新建(+git init)、Clone/PR、切 Worktree、Graduate、改名、四模式清理
│   │   └── auto-stow.ts           # 整 projectId 闲置评估 + 只读候选探测 + 显式两阶段收纳执行器
│   ├── settings.ts                # defineSettings 配置项定义与校验                                  [Slice 2]
│   └── contracts.ts               # defineRpc 强类型前后端通信契约                                   [Slice 2]
├── server/                        # Paseo 宿主适配层                                                 [Slice 2]
│   ├── node-fs-git-adapter.ts     # FilesystemPort & GitPort 的 Node.js 安全实现（lstat 优先，不穿透父仓库）
│   ├── paseo-host-adapter.ts      # WorkspaceHostPort 的 PaseoApi + CLI 桥接实现
│   └── sweeper-scheduler.ts       # 后台只读 dryRun 候选探测 + 显式收纳 stowFenceLocks 围栏
├── client/                        # Paseo 多端 UI 层 (Web / Electron / iOS / Android)                [Slice 3]
│   ├── try-screen.tsx             # 全键盘 Search-is-Create 主面板 + 瞬时跳转跳板
│   ├── sidebar-header.tsx         # 左侧栏置顶入口 + QuickPopover 速查浮层 + 闲置候选角标
│   ├── graduate-modal.tsx         # Ctrl+G 转正预览与目标名编辑弹窗（展示 symlinkWarning）
│   ├── cleanup-modal.tsx          # Ctrl+D 批量收纳 / 解除软链 / 回收站确认
│   ├── settings-screen.tsx        # 插件可视化配置页
│   └── i18n.ts                    # 中英双语文案字典
└── tests/                         # 全链路自动化测试（纯内存 Fake Port，零宿主污染）
    ├── fakes.ts                   # MemoryFs / FakeGit / FakeHost 纯内存端口替身
    ├── node-shims.d.ts            # 无 node_modules 时供 tsc 使用的最小 Node 内置模块声明
    ├── core-purity.test.ts        # 内核纯净度（builtinModules / node:* / @getpaseo / react / require / reference）+ 全仓零个人绝对路径
    ├── guards.test.ts             # POSIX 沙箱、末级软链、会话融合、多键锁超时/取消
    ├── scorer.test.ts             # 模糊评分、排序稳定性、高亮坐标与转正别名回退
    ├── intent-parser.test.ts      # 普通词、日期碰撞、GitHub URL/PR、wt 语法与命名递增
    ├── lifecycle.test.ts          # 扫描隔离、Open/Create/Clone/Worktree、Graduate 预检反例、四模式清理
    ├── auto-stow.test.ts          # 整 projectId 阻断矩阵、C6 磁盘探测、两阶段收纳与围栏
    └── plugin-contract.test.ts    # RPC 契约集成测试与真实临时目录红队反例                         [Slice 2]
```

---

## 3. 核心领域模型与算法契约（`shared/try-core/`）

`shared/try-core/` 模块是整个产品的核心资产，**严禁导入 `@getpaseo/*`、React 或任何 Node 内置模块**（`node:*`、`fs`、`path`、`os`、`require(...)`、`/// <reference>` 全部禁止，由 `tests/core-purity.test.ts` 基于 `module.builtinModules` / `module.isBuiltin` 自动守护），所有外部副作用通过显式注入的 Port 完成；路径运算由纯字符串的 `posix-path.ts` 承担。

### 3.1 领域实体契约（`shared/try-core/types.ts`）

以下为关键字段摘要，完整权威定义以 `shared/try-core/types.ts` 为准（Slice 2 / Slice 3 直接复用）：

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
  readonly cwd: string;
  readonly kind: "directory" | "local_checkout" | "checkout" | "worktree";
  readonly status: "needs_input" | "failed" | "running" | "attention" | "done"; // Paseo 0.15.2 原始状态桶
  readonly state: Exclude<LiveWorkspaceState, "unregistered">;
  readonly pinnedAt: number | null;          // workspace.pinnedAt
  readonly archivingAt: number | null;       // workspace.archivingAt
  readonly hasRunningScripts: boolean;       // scripts.some(s => s.lifecycle !== "stopped")
  readonly activeTerminalCount: number;      // terminals.list({ workspaceId })
  readonly isBackground: boolean;            // includeBackground: true 才可见
  readonly isPaseoManagedWorktree: boolean;  // Paseo 托管 worktree，永不收纳/转正
  readonly activityAtMs: number | null;      // max(activityAt, lastUserMessageAt, statusEnteredAt, createdAt)
  // ...title / branch / activeAgentCount / runningAgentCount / diffStat
}

export interface LiveAgentSummary {
  readonly agentId: string;
  readonly workspaceId: string | null;
  readonly cwd: string;
  readonly status: "initializing" | "idle" | "running" | "error" | "closed";
  readonly requiresAttention: boolean;       // 与 status 独立判定：idle 也可能需要关注！
  readonly pendingPermissionCount: number;
  readonly isBackground: boolean;
  readonly activityAtMs: number | null;      // max(lastActivityAt, updatedAt, createdAt)
}

export interface RawDirEntry {
  readonly name: string;
  readonly entryPath: string;
  readonly realPath: string | null;          // 坏软链 / 循环软链 / 无权限 => null
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
  readonly brokenSymlink: boolean;           // ENOENT / ELOOP / EACCES 隔离，不让扫描崩溃
  readonly deviceId: number | null;          // stat.dev，用于 Graduate 同分区预检
  readonly shallowActivityMs: number | null; // C6 浅层磁盘活动
  readonly diskProbeComplete: boolean;       // 探测失败 => false => 收纳 fail-closed
  // ...mtimeMs / ctimeMs / gitKind
}

export interface TryCatalogItem {
  readonly id: string;                       // `tier:realPath`
  readonly tier: ProjectTier;
  readonly basename: string;                 // 例如 "2026-12-08-paseo_try" 或 "paseo-fleet"
  readonly displayName: string;              // 剥离 YYYY-MM-DD- 后的语义短名
  readonly datePrefix: string | null;
  readonly realPath: string;                 // 物理真实路径：打开现有目录永远走它
  readonly entryPath: string;                // 扫描入口（转正项为 tries 下的原软链路径）
  readonly aliasPaths: readonly string[];    // 全部别名（软链路径 + 真实路径），宿主状态跨别名合并
  readonly isSymlink: boolean;
  readonly graduatedFromTryName: string | null;
  readonly diskActivityMs: number;
  readonly effectiveActivityMs: number;      // C6：max(磁盘探测, 宿主工作区/Agent 时间戳)
  readonly workspaces: readonly LiveWorkspaceSummary[];
  readonly agents: readonly LiveAgentSummary[];
  readonly aggregateState: LiveWorkspaceState;
  // ...isGitRepo / isGitWorktree / deviceId / mtimeMs / ctimeMs / diskProbeComplete / projectIds
}

export interface ScoredCatalogItem {
  readonly item: TryCatalogItem;
  readonly score: number;
  readonly highlightPositions: readonly number[];   // 针对 matchedField 的匹配字符索引
  readonly matchedField: "basename" | "graduatedFromTryName" | null;
}
```

### 3.2 软链去重融合规则（`tries ↔ code` 双层合并）

当一个实验通过 `Graduate` 从 `~/src/tries/2026-12-08-foo` 迁移到 `~/documents/code/foo` 并在原处留下软链 `🔗` 时，多根扫描器（`triesRoot` + `codeRoot` + `extraCodeRoots`）会扫到指向同一 `realPath` 的两条记录。`CatalogService` 执行**确定性折叠去重**：
- 以 canonical `realPath` 为归并键合并为**单条** `tier: "code"` 记录，`entryPath` 保留 tries 原软链路径，`aliasPaths` 同时包含软链路径与真实路径；
- 将 `graduatedFromTryName: "2026-12-08-foo"` 挂在该记录上作为检索别名（用户输入旧日期或旧实验名如 `12-08 foo` 依然能搜到它！），彻底避免列表出现重复双影；
- 宿主工作区 / Agent / 项目按**全部 `aliasPaths`**（含子目录）匹配后取并集，旧软链路径上的活跃 Agent 同样会进入安全判定；
- 坏软链 / 循环软链（`ENOENT`、`ELOOP`、`EACCES`）进入 `quarantined` 隔离列表，绝不让扫描崩溃，并被排除在 open / graduate / rename / auto-stow 之外；某个根目录无法列举时记入 `rootErrors`，其他根继续扫描。

### 3.3 时间衰减 × 词边界模糊打分公式（`shared/try-core/scorer.ts`）

在兼容 `tobi/try` 经典体感的基础上，加入**宿主实时活跃态加权**：

1. **基础时间衰减分（`baseScore`）**：
   $$\Delta h = \frac{\max(0, \text{nowMs} - \text{effectiveActivityMs})}{3600 \times 1000}$$
   $$\text{recencyScore} = \frac{3.0}{\sqrt{\Delta h + 1.0}}$$
   - 日期前缀加分：`datePrefix !== null` 时 `+2.0`（鼓励近期实验自然浮出）；
   - 宿主活跃加分（确保正在干活的工作区不掉队）：
     - `needs_input`：`+4.0`
     - `running`：`+3.0`
     - `attention`：`+1.5`
     - `idle`（已打开但空闲）：`+0.6`

2. **空查询（`query === ""`）**：
   - 直接按 `baseScore` 降序返回全部条目（并列时按活跃时间、basename 稳定排序）。

3. **非空模糊查询（`query !== ""`）**：
   - 查询转小写并去除空白后，对目标串 $T = \text{basename}$ 做**有序子序列动态规划**求最优落点（而非贪心最左匹配；若 `basename` 未命中且存在 `graduatedFromTryName`，回退匹配历史别名）：
     - 每个命中字符基础分：`+1.0`
     - **词边界奖励**（$p_i = 0$ 或 $T[p_i - 1]$ 为非字母数字如 `-`、`_`、`.`）：`+1.0`
     - **连续紧密度奖励**（对 $i > 0$，间隔 $g = p_i - p_{i-1} - 1$）：$+\frac{2.0}{\sqrt{g + 1}}$
   - **跨度密度乘子**与**短名紧凑乘子**：
     $$\text{finalScore} = \left(\text{baseScore} + \text{matchPoints}\right) \times \frac{k}{p_{k-1} + 1} \times \frac{10.0}{|T| + 10.0}$$
   - 返回精确的 `highlightPositions`（原始字符串索引，严格递增）。

### 3.4 单框意图解析语法（`shared/try-core/intent-parser.ts`）

用户无需切换任何下拉框，同一个输入框自动识别 5 类确定性意图：

| 输入模式示例 | 识别出的 `OmniIntent` 类型 | 列表底部/顶部合成的动作行 (`SynthesizedAction`) | `Enter` / `Shift+Enter` 行为 |
| :--- | :--- | :--- | :--- |
| `""`（空输入） | `browse` | 底部附带：`+ 新建今日空白实验 (2026-12-08-untitled)` | 浏览按活跃度+时间衰减排序的列表 |
| `kv cache` 或 `s5m2_speed` | `search_or_create` | 模糊过滤已有项 + 底部常驻：<br>`+ 📂 新建实验: 2026-12-08-kv-cache`（若当日已存在则自动算好 `2026-12-08-kv-cache-2`；若以数字结尾如 `demo1` 已存在则递增为 `demo2`；撞名检测基于 `lexists`，悬空软链同样视为占用） | 选中已有项回车 → 秒开跳转；<br>选中新建行（或随时按 `Ctrl+T`）→ 建目录 + 自动 `git init` + 打开 Workspace（`Shift+Enter` 同步拉起新 Agent） |
| `https://github.com/owner/repo`<br>`git@github.com:owner/repo.git`<br>`ssh://git@host/owner/repo.git`<br>`gh:owner/repo [custom-slug]` | `clone_repo` | 顶部高亮主动作：<br>`📥 克隆仓库到实验区: 2026-12-08-owner-repo` | 在 `triesRoot` 创建带日期目录 → 执行 `git clone` → 打开 Paseo Workspace 并跳转（以 `-` 开头的 URL 一律拒绝，杜绝参数注入） |
| `https://github.com/owner/repo/pull/123` | `checkout_pr` | 顶部高亮主动作：<br>`🔀 检出 PR #123 到实验区: 2026-12-08-repo-pr-123` | 克隆仓库 → `git fetch origin pull/123/head:pr-123` → `git checkout pr-123` → 打开 Workspace 并跳转 |
| `wt <repo模糊词> [topic]`<br>例：`wt fleet fix-lease` | `cut_worktree` | 自动匹配 `code` 区的 `paseo-fleet`，顶部生成：<br>`🌿 从 paseo-fleet 切独立 Worktree: 2026-12-08-paseo-fleet-fix-lease` | 从目标 Git 仓库切出新分支 `try/2026-12-08-fix-lease` 到 `triesRoot` 对应目录 → 打开 Workspace 并跳转 |

### 3.5 项目全生命周期与“闲置收纳”底层机制

```mermaid
stateDiagram-v2
    [*] --> DiskOnlyTry: "+ 新建实验 (mkdir + git init)"
    DiskOnlyTry --> ActiveTryWorkspace: "打开 / Shift+Enter 启动 Agent"
    ActiveTryWorkspace --> ActiveTryWorkspace: "Agent 运行中 / 交互中 (刷新 mtime)"
    ActiveTryWorkspace --> StowCandidate: "后台只读探测：闲置超 N 小时 (dryRun，零变更)"
    StowCandidate --> DiskOnlyTry: "用户一键显式收纳 (归档工作区 → 确认空项目 → project.remove，磁盘保留!)"
    StowCandidate --> ActiveTryWorkspace: "任何活动 / Agent / 终端出现即退出候选"
    DiskOnlyTry --> ActiveTryWorkspace: "随时在 Try 搜索框回车秒唤醒"
    ActiveTryWorkspace --> GraduatedCodeProject: "Ctrl+G 一键转正 (同分区迁移至 code + tries 留软链)"
    DiskOnlyTry --> GraduatedCodeProject: "Ctrl+G 一键转正"
    DiskOnlyTry --> Trashed: "Ctrl+D 移入可恢复回收站"
    ActiveTryWorkspace --> Trashed: "Ctrl+D 归档并移入回收站 (无活跃会话时)"
```

#### 关键设计发现：为什么 `tries` 收纳必须调 `project.remove` 而不是仅 `workspace.archive`？

通过对 Paseo `0.15.2` 服务端 `@getpaseo/server/dist/server/server/session.js` 与 `workspace-registry.js`（位于 `$PASEO_RUNTIME_APP/node_modules/` 下）的源码级核查：
1. 若仅调用 `paseo.workspaces.archive(workspaceId)`：工作区虽被归档，但 `projects.json` 中的 `Project` 记录仍在，Paseo 协议会将其放入 `emptyProjects` 下发给所有客户端，**原生左侧栏依然会挂着一排排空项目壳**。
2. 而调用 `project.remove.request`（对应 CLI `paseo project delete <projectId>`）：
   - 服务端会先安全归档该项目下的活跃工作区与终端，再从 `~/.paseo/projects/projects.json` 移除注册记录，并向所有客户端实时广播 `removedProjectId`；
   - **`FileBackedProjectRegistry.remove` 绝对不会触碰或删除磁盘上的任何真实文件！**

#### Stage 1（Paseo `0.15.2`）：后台 100% 只读候选探测 + 用户一键显式收纳

> [!IMPORTANT]
> Paseo `0.15.2` **没有宿主侧原子 CAS 边界**：`workspaces.archive` 与 `project.remove` 不支持守护进程侧前置条件校验，且 `open_project_request` / `create_terminal` 不经过 `waits: true` 插件 Hook。因此 Stage 1 **禁止后台定时器无人值守地执行任何变更型收纳**。Stage 2（自有品牌发行版）将在 Daemon 侧补齐宿主 CAS 后再开放无人值守收纳。

1. **后台 `SweeperScheduler` 100% 只读（`dryRun: true`）**：定时调用 `AutoStowService.computeCandidates()`，只计算 `idleStowCandidates` 并在 `SidebarHeader` 显示候选角标、在 `TryScreen` / `SettingsScreen` 显示 `[🧹 一键收纳 N 个闲置实验]` 横幅，**不归档任何工作区、不关闭任何终端、不注销任何项目**。
2. **变更型收纳仅在用户显式操作时执行**（`trySweepNowRpc({ dryRun: false })` 与 `tryCleanupRpc({ mode: "stow" })`）：
   - 持有专用 **`stowFenceLocks`**（与 `LifecycleService` 的写锁严格分离，`Shift+Enter` 在 `agent.create.before` 内调用 `paseo.agents.create` 不会自锁；Hook 等待者遵守 `context.signal` 的 `AbortSignal`）；
   - 收纳期间 `workspace.create.before`、`agent.create.before`、`agent.open.before` 等 `waits: true` Hook 在围栏上等待；
   - **无损两阶段计划**：阶段 1 仅归档空闲、非 Paseo 托管的目录工作区；阶段 2 重新观测宿主 + 重新探测磁盘 + 重新评估，确认项目已空且依旧满足全部闲置条件后才 `unregisterProjectKeepFiles(projectId)`；任何一步不满足即跳过且不注销；
   - 契约与 UI 均明确声明：在 Stage 2 补齐宿主 CAS 之前，显式收纳对“外部标签页同时原生 `open_project` / `create_terminal`”仅为 best-effort。

#### 整 `projectId` 粒度的阻断矩阵（`shared/try-core/auto-stow.ts`）

以**整个 `projectId`**（项目记录 + 全部成员工作区 + 绑定 Agent，含 `includeBackground: true` 后台项）为评估单位，以下任一条件成立即阻断（各条件独立判定、全部收集）：

| 条件 | 阻断原因 |
| :--- | :--- |
| `observationComplete === false`（任一分页 / 调用失败） | `observation_incomplete`（fail-closed） |
| 任一成员路径 `diskProbeComplete === false` 或缺少探测 | `disk_probe_incomplete`（fail-closed） |
| 项目根或任一成员工作区不严格位于 `triesRoot` 内（含解析后指向 `codeRoot` 的旧软链路径） | `outside_tries_root` |
| 任一成员为 Paseo 托管 worktree | `managed_worktree` |
| `pinnedAt != null` / `archivingAt != null` | `pinned` / `archiving` |
| 工作区 `status` 为 `running` / `needs_input` / `attention` / `failed` | `workspace_busy` |
| `hasRunningScripts` / `activeTerminalCount > 0` | `running_scripts` / `active_terminals` |
| Agent `running` / `initializing`（含后台工作区中的 Agent） | `agent_running` |
| Agent `requiresAttention === true`（**任何状态，含 `status === "idle"`**） / `pendingPermissionCount > 0` | `agent_requires_attention` / `agent_pending_permission` |
| C6 统一活动时间距今未超过阈值 | `recently_active` |

**C6 磁盘 + 宿主统一活动时间**：`effectiveActivityMs = max(` 目录根 `mtimeMs`、`.git/index` / `.git/HEAD` / `.git/FETCH_HEAD` 的 `mtimeMs`、有界浅层扫描（最多 64 项直接子项 / 一级子目录 `lstat`）、宿主工作区时间戳（`activityAt`、`lastUserMessageAt`、`statusEnteredAt`、`createdAt`）与 Agent 时间戳（`lastActivityAt`、`updatedAt`、`createdAt`）`)`。浅层扫描出错即 `diskProbeComplete = false`，直接跳过收纳。

- **针对 `codeRoot`（`~/documents/code/*`）下的正式项目**：永不进入收纳候选（保留你为正式仓库配置的 Worktree Setup 脚本与自定义图标），确保正式项目资产稳固。

### 3.6 六边形端口契约（`shared/try-core/types.ts`）

```typescript
export interface FilesystemPort {
  exists(targetPath: string): Promise<boolean>;            // stat：跟随软链，悬空软链 => false
  lexists(targetPath: string): Promise<boolean>;           // lstat：悬空软链 => true（撞名/占用检测专用）
  lstatEntry(targetPath: string): Promise<LstatInfo | null>;
  listEntries(rootPath: string): Promise<readonly RawDirEntry[]>;  // 每个子项独立 try/catch
  probeShallowActivity(dirPath: string): Promise<ShallowActivityProbe>; // C6 有界浅层探测
  mkdir(targetPath: string): Promise<void>;
  touch(targetPath: string, timeMs?: number): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  symlink(targetPath: string, linkPath: string): Promise<void>;
  unlink(targetPath: string): Promise<void>;               // 仅用于删除软链别名
  moveToTrash(targetPath: string, trashRoot: string): Promise<{ trashedTo: string }>;
  removeRecursive(targetPath: string): Promise<void>;
  realpath(targetPath: string): Promise<string>;
}

export interface GitPort {
  /** 必须先 lstat(<dir>/.git)；不存在即 non_git，绝不让 git 向上穿透到祖先仓库 */
  inspectLayout(dirPath: string): Promise<GitLayoutInspection>; // non_git | standalone_repo | linked_worktree | repo_with_linked_worktrees | submodule_or_unsupported (+ isDirty)
  initRepository(dirPath: string): Promise<void>;
  cloneRepository(input: { remoteUrl: string; targetDir: string; prNumber?: number }): Promise<{ branch: string | null }>;
  addWorktree(input: { repoDir: string; targetDir: string; branchName: string }): Promise<void>;
  /** git -C <mainRepoRoot> worktree move <old> <new>，绝无 cp 回退 */
  moveWorktree(input: { mainRepoRoot: string; oldWorktreeDir: string; newWorktreeDir: string }): Promise<void>;
}

export interface WorkspaceHostPort {
  /** includeBackground: true + 游标分页；任何错误 => observationComplete: false */
  observe(): Promise<HostSnapshot>;
  /** 仅用 canonical realPath 打开现有目录（workspaces.open），从不 create 现有目录 */
  openDirectoryWorkspace(input: {
    cwd: string;
    title?: string;
    spawnAgent?: { providerModel: string; modeId?: string; thinkingOptionId?: string; initialPrompt?: string };
  }): Promise<{ workspaceId: string; projectId: string; agentId: string | null }>;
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
| `leaveSymlinkOnGraduate` | `boolean` (默认 `true`) | `Ctrl+G` 转正迁入 `codeRoot` 后，在 `triesRoot` 原位置保留 `🔗` 软链不断旧路径（失败时返回 `symlinkWarning`） |
| `shiftEnterAgentProfile` | `string` (默认 `"auto"`) | `Shift+Enter` 直接拉起新 Agent 时使用的 `provider/model` 或 `~/.paseo/config.json` 中的 Profile ID |
| `autoArchiveEnabled` | `boolean` (默认 `true`) | 开启 `triesRoot` 闲置实验**后台只读候选探测**（Stage 1 仅提示，收纳需用户一键确认） |
| `autoArchiveIdleHours` | `number` (默认 `12`，范围 `1..720`) | 无活跃会话且无 C6 磁盘/宿主活动超过该小时数后进入收纳候选 |
| `cleanupDefaultMode` | `"stow" \| "trash"` (默认 `"trash"`) | `Ctrl+D` 清理时的默认安全级别（移入可恢复回收站 vs 仅从左侧栏收纳；彻底物理删除需二次勾选确认） |

### 4.2 前后端 Zod RPC 契约（`shared/contracts.ts`）

所有 Client ↔ Server 交互均通过 `defineRpc` 强类型校验：

1. **`tryCatalogQueryRpc` (`try.catalog.query`)**
   - **Input**: `{ query: string; limit?: number; tierFilter?: "all" | "try" | "code" }`
   - **Output**:
     - `intent`: 解析出的当前单框意图（含预览目标路径与冲突消解后的最终目录名）
     - `entries`: `ScoredCatalogItem[]`（带 `highlightPositions`、目录层级标签、实时 Agent 状态与 `diffStat`）
     - `synthesizedAction`: 合成的 `+ 新建` / `📥 Clone` / `🔀 Checkout PR` / `🌿 Cut Worktree` 动作描述
     - `stats`: `{ totalTries: number; totalCode: number; activeTryWorkspaces: number; idleStowCandidateCount: number }`
2. **`tryExecuteIntentRpc` (`try.intent.execute`)**
   - **Input**: `{ action: "open" | "create" | "clone" | "checkout_pr" | "cut_worktree"; targetPath?: string; query?: string; remoteUrl?: string; prNumber?: number; sourceRepoPath?: string; topic?: string; spawnAgent: boolean }`
   - **Output**: `{ workspaceId: string; projectId: string; agentId: string | null; cwd: string; createdNew: boolean }`
3. **`tryGraduateRpc` (`try.lifecycle.graduate`)**
   - **Input**: `{ sourceTryPath: string; targetName: string }`
   - **Output**: `{ newPath: string; symlinkPath: string | null; symlinkWarning: string | null; workspaceId: string | null; projectId: string | null }`
4. **`tryRenameRpc` (`try.lifecycle.rename`)**
   - **Input**: `{ targetPath: string; newBasename: string }`
   - **Output**: `{ newPath: string; workspaceId: string | null }`
5. **`tryCleanupRpc` (`try.lifecycle.cleanup`)**
   - **Input**: `{ targetPaths: string[]; mode: "stow" | "unlink_alias" | "trash" | "hard_delete"; forceDirty?: boolean }`
   - **Output**: `{ processed: Array<{ path: string; outcome: "stowed" | "unlinked" | "trashed" | "deleted"; trashedTo?: string }>; blocked: Array<{ path: string; code: string; reason: string }> }`
6. **`trySweepNowRpc` (`try.sweeper.run`)**
   - **Input**: `{ dryRun?: boolean }`（后台定时器永远 `dryRun: true`；`dryRun: false` 仅由用户显式点击触发）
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
    Server->>Server: mkdir + git init (若新建) / utimes 刷 mtime / workspaces.open(realPath)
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

当后续准备打包自有品牌商业版（或自编译桌面/Web 极客版）时，`shared/try-core/` 无需改动一行代码：

1. **Fork 基线要求**：从 `getpaseo/paseo` 改签 `Apache-2.0` 后的最新稳定 Tag 切出分支。
2. **最小侵入挂点（仅 2 处薄接合，确保上游 `git rebase` 零泥潭）**：
   - **服务端挂点**：在 `packages/server` 内置插件目录（`builtin-plugins/`）直接内置 `paseo-try` 服务端模块，并在 Daemon 侧为 `workspaces.archive` / `project.remove` 补齐**原子 CAS 前置条件**（无活跃 Agent / 终端 / 脚本 / 关注 / Pin 且活动时间未变），届时方可开放无人值守自动收纳；
   - **客户端挂点**：在 `packages/app` 左侧边栏头部挂载常驻 `<TryOmniSidebarBox />`，并在侧边栏视图模式中增加 `"try-stream"`（与原有的 `groupByProject` / `groupByStatus` 并列），直接消费同一套 `tryCatalogQueryRpc` 与 `tryExecuteIntentRpc`，同时绑定宿主全局快捷键 `Cmd/Ctrl + J` 一键聚焦左侧栏单框。
3. **商业发布合规自动化门禁**：
   - 品牌配置抽离（替换产品名、Bundle ID、图标与配色主题，移除 Paseo 商标素材）；
   - 根目录保留 `NOTICE` 与 `THIRD-PARTY-LICENSES.txt`（包含 Mohamed Boudra 的 Apache-2.0 版权声明及 Tobi Lutke 的 MIT 参考致谢）；
   - CI 增加许可证白名单检查（仅允许 `MIT / Apache-2.0 / BSD / ISC / 0BSD`，拦截任何 GPL/AGPL 依赖混入分发产物）。

---

## 6. 安全红线与并发不变量（Safety & Invariants）

在文件系统变更（移动、改名、软链、回收站）与多 Agent 并发运行共存的环境下，`shared/try-core/guards.ts` 与 `lifecycle-service.ts` 强制执行以下硬约束：

1. **目录边界沙箱（Path Containment Invariant）**：
   - 所有写操作（`create` / `rename` / `graduate` / `trash` / `hard_delete` / `unlink_alias` / `stow`）必须先经纯字符串 `isStrictSubpath` 校验入口路径，并对 `realpath` 解析结果再次校验，确保严格位于 `triesRoot` / `codeRoot` / `extraCodeRoots`（含其 canonical 真实路径）子树内部；
   - **直接一级子项约束**：`graduate` / `rename` / `trash` / `hard_delete` / `stow` 只接受允许根的直接一级项目目录——`realpath(dirname(target))` 必须等于某个已解析 realpath 的允许根（`unlink_alias` 必须等于 `realpath(triesRoot)`），变更始终作用于 `realParent/basename`，从而阻断中间父级软链逃逸（如 `tries/jump -> /etc`）以及经转正软链误操作仓库子目录（如 `tries/2026-11-01-foo/packages`）；允许根自身为软链时先解析其 realpath 再做包含判定；
   - 严禁操作根目录本身、`/`，严禁路径包含 `..` 段、空字节或控制字符，严禁目录名包含 `/`、`\` 或以 `.` 开头。
2. **末级软链变更拦截（Leaf-Symlink Mutation Guard）**：
   - 变更前立即重新 `lstat`：若为软链，**硬拒绝** `graduate`、`rename`、`trash`、`hard_delete`；
   - 软链只允许打开其 `realPath`，或使用专属 **`unlink_alias`** 清理模式：校验 `lstat(entryPath).isSymbolicLink()` 后仅 `unlink(entryPath)` 删除软链本身，**绝不触碰 `codeRoot` 中的目标目录**；仅当按原始软链路径直接使用它的会话全部空闲时才执行，且旧项目记录只有在其整 `projectId` 闭包下 0 个工作区、0 个活跃/待关注 Agent（重新观测确认）时才作为空壳注销，否则只删软链、绝不注销仍挂有工作区的 `projectId`。
3. **活跃会话物理互斥（Active-Session Mutation Guard）**：
   - 宿主观测不完整时一律 fail-closed（`ERR_OBSERVATION_INCOMPLETE`）；
   - **整 `projectId` 会话闭包**（`shared/try-core/session-graph.ts`）：对全部 `project.rootPath`、`workspace.cwd`、`agent.cwd` 做原始路径 + best-effort `realpath` 双键归一，计算「路径 ↔ 已匹配 projectId ↔ 这些 projectId 下的全部兄弟工作区 ↔ 按 workspaceId 或 canonical cwd 绑定的全部 Agent」的传递闭包，Catalog / Lifecycle / AutoStow 共用；
   - 闭包内存在 Paseo 托管 worktree（`ERR_MANAGED_WORKTREE`）或 cwd 不在目标目录内的兄弟工作区（`ERR_SHARED_PROJECT`，如外部 `~/.paseo/worktrees/*` 或 `codeRoot` 工作区）时，`graduate` / `rename` / `trash` / `hard_delete` 一律在任何宿主变更前硬拒绝；归档后再次观测，若出现新工作区或活跃 Agent 则中止（`ERR_CONCURRENT_HOST_CHANGE`）且绝不注销项目，只注销根目录位于目标内的项目；
   - 跨全部 `aliasPaths`（含 tries 旧软链路径与子目录）合并宿主工作区与 Agent：存在运行中/初始化中 Agent、`requiresAttention`（含 idle）、待批权限、非 `done` 工作区、运行中脚本、活跃终端或归档中工作区时，**硬性拒绝** `Graduate`、`Rename`、`Trash/Delete` 与 `Stow`；Paseo 托管 worktree 一律拒绝（`ERR_MANAGED_WORKTREE`）。
4. **非破坏性默认清理（Recoverable-First Cleanup）**：
   - 收纳器在代码层面**不持有**任何 `removeRecursive` 或 `moveToTrash` 调用（磁盘只读，仅调用 `archiveWorkspace` 与 `unregisterProjectKeepFiles`），从架构上杜绝“后台自动删代码”的可能；
   - 手动 `Ctrl+D` 默认移动至可恢复回收站（优先系统 XDG Trash `~/.local/share/Trash`，回退至 `~/.paseo-try-trash/YYYY-MM-DD/`）；检测到未提交 Git 改动（或改动状态未知）时默认拦截，除非显式 `forceDirty`；拥有外部 linked worktree 的主仓库拒绝删除。
5. **转正预检与失败语义（Safe Graduate）**：
   - 执行顺序固定为：① 预检全部完成（源非软链且为目录 → `lexists` 检查目标 `codeRoot/<name>` 未被占用，悬空软链同样拦截 → 宿主观测完整且无活跃会话 / 非托管 worktree → Git 拓扑检查：拒绝 `repo_with_linked_worktrees` 与 `submodule_or_unsupported` → **同分区预检**：`sourceDev !== codeDev` 直接 `ERR_CROSS_DEVICE_UNSUPPORTED`）→ ② 变更前再次 `lstat` / `lexists` → ③ 归档/注销旧路径 Paseo Workspace 与 Project → ④ 迁移目录（`linked_worktree` 调用 `git -C <mainRepoRoot> worktree move`，其余同盘 `rename`；**不存在任何 `cp -a` 跨盘回退**）→ ⑤ 在 `triesRoot` 创建指向新路径的软链（失败时不回滚主目录，返回 `symlinkWarning`，绝不掩盖已成功的新路径）→ ⑥ 在新路径打开 Paseo Workspace；
   - 所有预检失败都发生在**注销任何宿主工作区之前**；迁移失败时尽力在原路径重新打开工作区并返回 `ERR_MOVE_FAILED`。
6. **并发幂等与锁隔离**：
   - `AsyncLockRegistry` 对同一路径的生命周期变更维护进程内 FIFO 互斥锁，多键按字典序排序加锁避免死锁，并支持可选 `AbortSignal` 取消与超时；
   - 显式收纳（`AutoStowService.stowProjects` 与 `cleanupEntries({ mode: "stow" })` 手动收纳、`unlink_alias`）使用**独立的 `stowFenceLocks` 注册表**（`STOW_FENCE_KEY`），与生命周期写锁严格分离，避免 Hook 内自锁；手动收纳与后台候选共享同一套整 `projectId` 阻断矩阵（不含闲置时长阈值）与两阶段执行器 `runTwoPhaseStow`：任一项目不合格则零变更，阶段 B 重新观测发现新工作区即中止注销。

---

## 7. 阶段 1 工程落地切片与验收计划

三个切片严格串行（每个切片基于上一切片合入后的 `main` HEAD 切出），并在完成 `verify-integration` 后由协调者安装进本机 `~/.paseo` 实测：

| 切片编号 | 模块范围 | 交付物与自动化验收标准 |
| :--- | :--- | :--- |
| **Slice 1**<br>`try-core` 纯内核引擎 | `.gitignore`、`package.json`、`tsconfig.json`、`shared/try-core/*` + `tests/core-purity.test.ts`、`guards.test.ts`、`scorer.test.ts`、`intent-parser.test.ts`、`lifecycle.test.ts`、`auto-stow.test.ts` | 零 Node 内置模块 / `@getpaseo/*` / React 依赖且全仓零个人绝对路径；覆盖 Fuzzy 词边界打分与高亮、当日重名递增、坏软链隔离、软链折叠与别名状态合并、`unlink_alias` vs 拦截 `trash`/`graduate`、悬空软链目标占用、跨盘预检、`repo_with_linked_worktrees` 拒绝、`linked_worktree` 走 `moveWorktree`、整 `projectId` 收纳阻断矩阵与 C6 磁盘探测 fail-closed；`npm test` + `tsc --noEmit` 全绿 |
| **Slice 2**<br>插件共享契约与 Daemon 服务端 | `paseo-plugin.json`、`shared/settings.ts`、`shared/contracts.ts`、`server/*`、`index.server.ts` + `tests/plugin-contract.test.ts` | 完成 Zod RPC 契约、`NodeFsGitAdapter`、`PaseoDaemonHostAdapter`（含 `paseo project delete` 无损收纳桥接与 `hosts.list().self.serverId` 身份校验）与只读 `SweeperScheduler` + 显式收纳围栏 |
| **Slice 3**<br>多端全键盘 UI 与本机实装验收 | `client/*`、`index.client.tsx`、`README.md` + 真实 `0.15.2` 编译门禁 | 完成左侧栏置顶入口 + 速查浮层、全键盘 `TryScreen`（搜即建 / URL&PR Clone / Worktree / `^G` 转正 / `^R` 改名 / `^D` 批量清理）、`Cmd+K` 与 `/try` 接入、中英双语设置页，并通过 `tsc --noEmit`、全量单测与真实 `compileDirectoryPlugin` 编译测试 |

---

## 8. Multi-Device Target Selection & Verified Remote Create Protocol (v1)

### 8.1 Multi-Host Discovery, Target Selection & Scoped Search

- **Public SDK discovery**: Client surfaces (`TryScreen`, `TryQuickPopover`) use `@getpaseo/plugin/client`'s `useHosts()` and `getPaseoClient(serverId)` with graceful single-host fallback on legacy Paseo `0.15.2` runtimes.
- **Pinned default vs temporary switch**: `trySettings.defaultTargetHostId` persists an optional pinned default device (`""` = local host); users can switch devices temporarily in the picker, pin a default explicitly, or follow a workspace's host via `/try`. Switching devices preserves `query`, cancels pending submits, clears marked selection, and increments request generation so out-of-order `A -> B -> A` replies are discarded.
- **Honest registered-only remote search & zero keystroke fan-out**: Remote hosts are queried strictly via public `projects.list` and `workspaces.list` (never shell commands), cached per `(hostId, revision)`, and fuzzy-ranked in memory as the user types. Non-target online devices render in an independent "Other devices (explicit open only)" section that never participates in cursor focus or steals `Enter`. Non-local disk management actions (`Graduate`, `Rename`, `Cleanup`, `Mark`, `Sweep`, `Alt+G/R/D`) are disabled on remote devices.

### 8.2 Verified Remote Create Protocol (`workspace.create.before` + Ack + Separate Agent Spawn)

1. **Sentinel + bound nonce/idempotency**: Explicit remote `create` / `clone` / `checkout_pr` requests invoke `targetApi.workspaces.create` with a reserved non-existent sentinel path (`/__paseo_try_remote_create__/v1/<nonce>`), bound `idempotencyKey` (`paseo-try:v1:<nonce>`), and version-1 envelope in `metadata["paseo-try.remoteCreate"]` — **never** attaching `agent` (Revision B).
2. **Target-side exclusive claim & shared lock (Revision A)**: On Paseo `>= 0.20.2` with `paseo-try` installed, `workspace.create.before` holds the existing stow fence (`STOW_FENCE_KEY`), validates protocol version/nonce/idempotencyKey/sentinel/targetServerId/no-agent, atomically claims the nonce in `RemoteCreateLedger`, and prepares the directory under the same `AsyncLockRegistry` lock (`create:<triesRoot>`) shared with local lifecycle operations (using atomic `mkdirExclusive` and bounded clone timeouts without re-entering `workspace.open`).
3. **Zero side effects on unsupported / legacy targets**: On Paseo `0.15.2` (no `metadata` field) or hosts without `paseo-try`, the sentinel path is never rewritten and fails `isDirectory` with zero directories or workspaces created.
4. **Strict ack authentication & no silent fallback/retry/delete**: The client verifies `ack.phase === "ack"`, `version`, `nonce`, `idempotencyKey`, `targetServerId`, `action`, and `workspace.directory === ack.targetPath` while checking request generation is still current. Only after strict verification passes does the client spawn an agent separately (`handle.agents.create`) and navigate (`serverId: targetHostId`). Tampered/missing acks or timeouts trigger zero retries, zero auto-navigation, zero agent spawn, and zero file deletion (with read-only nonce reconciliation and target-side pending/orphan tracking).
5. **Remote native worktrees**: Remote `wt` intents match registered Git projects on the target host and call native `workspaces.create({ source: { kind: "worktree", ... } })` (again without inline `agent`).
6. **Formal verification (`specs/RemoteTryProtocol.tla`)**: Safety invariants (`SingleDirPerNonce`, `VerifiedAckBeforeNavAndAgent`, `CurrentGenBeforeNavAndAgent`, `FilesPreservedOnFailure`), temporal liveness (`InFlightAlwaysTerminates`, `TerminalCreateAlwaysSettles`), three exact-property broken mutations, and 100%-action-covered production trace conformance (`tests/remote-spec-trace.test.ts`) are verified via `formal-spec-guard`.
