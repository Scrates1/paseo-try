import { defineTranslations, useTranslation, type PluginClientContext, type PluginText } from "@getpaseo/plugin/client";

const en = {
  "title": "Paseo Try",
  "search": "Search or create an experiment",
  "quick": "Quick search",
  "all": "All",
  "try": "Experiments",
  "code": "Projects",
  "active": "Active experiments",
  "open": "Open",
  "go": "Go",
  "agentMode": "Start with Agent",
  "agent": "+ Agent",
  "graduate": "🎓 Graduate",
  "rename": "✏️ Rename",
  "cleanup": "Clean up",
  "mark": "Select",
  "selected": "Selected",
  "clearSelection": "Clear selection",
  "batch": "Clean up selected",
  "sweep": "🧹 Stow idle experiments",
  "stowHint": "Removes idle sidebar records and keeps files on disk. Concurrent activity in other tabs is checked on a best-effort basis.",
  "create": "＋ 📂 Create experiment",
  "clone": "📥 Clone repository",
  "checkout_pr": "🔀 Check out PR",
  "cut_worktree": "🌿 Create worktree",
  "createAgent": "Create and start Agent",
  "noNav": "Workspace opened. Select it from the sidebar on this host.",
  "settings": "Try settings",
  "triesRoot": "Experiments directory",
  "codeRoot": "Projects directory",
  "extraCodeRoots": "Additional project directories (JSON array)",
  "trashRoot": "Trash directory (blank for default)",
  "autoGitInit": "Initialize Git for new experiments",
  "leaveSymlinkOnGraduate": "Keep an alias after graduation",
  "shiftEnterAgentProfile": "Agent profile for Shift+Enter",
  "autoArchiveEnabled": "Discover idle experiments in the background",
  "autoArchiveIdleHours": "Idle threshold in hours (1–720)",
  "cleanupDefaultMode": "Default cleanup action",
  "save": "Save",
  "saved": "Settings saved",
  "preview": "Preview idle candidates",
  "stowed": "Stowed",
  "skipped": "Skipped",
  "loading": "Loading…",
  "stow": "Stow and keep files",
  "trash": "Move to recoverable trash",
  "hard_delete": "Permanently delete files",
  "unlink_alias": "Remove alias only and keep project files",
  "confirmDelete": "I confirm permanent deletion",
  "forceTrash": "Confirm moving uncommitted changes to trash",
  "forceDelete": "Confirm permanently deleting uncommitted changes",
  "apply": "Apply",
  "cancel": "Cancel",
  "targetName": "Target project name",
  "empty": "No matching entries",
  "score": "Score",
  "idle": "Idle",
  "running": "Running",
  "attention": "Needs attention",
  "needs_input": "Needs input",
  "archiving": "Archiving",
  "unregistered": "On disk",
  "ERR_ACTIVE_SESSION": "Finish active sessions first.",
  "ERR_ATTENTION_REQUIRED": "An agent needs attention before auto-graduating.",
  "ERR_BROKEN_SYMLINK": "This alias no longer resolves.",
  "ERR_CONCURRENT_HOST_CHANGE": "Workspace activity changed. Refresh and retry.",
  "ERR_CROSS_DEVICE_UNSUPPORTED": "Choose a destination on the same filesystem.",
  "ERR_DAEMON_IDENTITY_MISMATCH": "The daemon identity could not be verified.",
  "ERR_DIRTY_WORKTREE": "Git has uncommitted changes or its status could not be verified.",
  "ERR_INVALID_INPUT": "Check the input and try again.",
  "ERR_INVALID_NAME": "Enter a valid directory name.",
  "ERR_LOCK_ABORTED": "The operation was canceled.",
  "ERR_LOCK_TIMEOUT": "Another operation is busy. Try again.",
  "ERR_MANAGED_WORKTREE": "Paseo manages this worktree.",
  "ERR_MOVE_FAILED": "Could not move the directory.",
  "ERR_NAME_EXHAUSTED": "Choose another name.",
  "ERR_NOT_A_DIRECTORY": "Choose a directory.",
  "ERR_NOT_A_GIT_REPO": "Choose a Git repository.",
  "ERR_NOT_A_SYMLINK": "This entry is no longer an alias.",
  "ERR_NOT_FOUND": "Directory no longer exists.",
  "ERR_OBSERVATION_INCOMPLETE": "Host activity could not be verified.",
  "ERR_PATH_OUTSIDE_SANDBOX": "Choose a project directly inside a configured root.",
  "ERR_RESTART_INTERRUPTED": "Plugin restarted while graduating. Verify the workspace and retry.",
  "ERR_SHARED_PROJECT": "Other workspaces share this project.",
  "ERR_SOURCE_REPLACED": "The experiment directory was replaced on disk.",
  "ERR_STOWED": "The experiment was stowed before auto-graduating.",
  "ERR_SYMLINK_MUTATION_FORBIDDEN": "Only the alias itself can be removed.",
  "ERR_TARGET_EXISTS": "A directory entry already uses that name.",
  "ERR_UNKNOWN": "Operation failed.",
  "ERR_UNSUPPORTED_GIT_LAYOUT": "This Git layout cannot be moved or removed safely.",
  "ERR_MANUAL_CLEANUP_INCOMPLETE": "Cleanup was interrupted before finishing. Verify files on disk before resuming.",
  "defaultTargetHostId": "Default target device ID (blank for current device)",
  "targetDevice": "Target",
  "defaultBadge": "Default",
  "setDefault": "Set default",
  "offline": "Offline",
  "connecting": "Connecting",
  "otherDevices": "Other devices (explicit open only)",
  "remoteScopeHint": "Showing registered projects & workspaces on this device only (not a full disk scan).",
  "remoteWorktreeHint": "Remote worktree uses a registered Git repository on the selected target device.",
  "remoteManagementHint": "Local disk management actions are disabled on remote devices.",
  "remoteUnsupported": "Target device does not support remote Try creation. Install paseo-try and upgrade Paseo to >= 0.20.2 on that device.",
  "remoteOffline": "Selected target device is offline or unavailable.",
  "remoteUnknown": "Selected target device is offline or no longer in the known device list. Choose an available device to continue.",
  "remoteConnecting": "Selected target device is connecting. Wait until it comes online or choose another device.",
  "targetSettingsLoading": "Loading device…",
  "targetSettingsUnavailable": "Target unavailable",
  "settingsTargetLoadingHint": "Waiting for target device settings to load. Submissions are paused until ready or until you explicitly choose a device.",
  "settingsTargetErrorHint": "Target device settings are invalid or failed to load. Explicitly choose an available device to continue.",
  "useDevice": "Use",
  "remotePendingConfirmation": "Workspace was created on the target device after the screen context changed and is marked pending confirmation. No deletion, retry, or navigation occurred.",
  "ERR_REMOTE_PROTOCOL_INVALID": "Remote Try request failed protocol validation.",
  "ERR_REMOTE_TARGET_MISMATCH": "Remote device identity did not match the selected target.",
  "ERR_REMOTE_NONCE_CONFLICT": "Remote create request conflicted with an existing nonce.",
  "ERR_REMOTE_CREATE_IN_FLIGHT": "A remote creation with this nonce is already in progress.",
  "ERR_REMOTE_ACK_INVALID": "Remote workspace creation could not be verified. No navigation or agent was started, and files on the target device were kept intact.",
  "ERR_REMOTE_TRY_UNSUPPORTED": "Target device does not support remote Try creation. Install paseo-try and upgrade Paseo to >= 0.20.2.",
  "ERR_REMOTE_HOST_OFFLINE": "Selected target device is offline.",
  "ERR_REMOTE_WORKTREE_UNSUPPORTED": "Worktree creation requires a registered Git repository on the selected device.",
  "ERR_REMOTE_TIMEOUT": "Remote creation timed out or was interrupted. No automatic retry or deletion occurred; check the target device to confirm.",
  "ERR_REMOTE_AGENT_FORBIDDEN": "Remote creation must verify the workspace before starting an agent.",
  "scheduleGraduate": "⏳ Graduate when idle",
  "cancelSchedule": "Cancel schedule",
  "deferredScheduled": "Scheduled auto-graduate when idle.",
  "deferredCanceled": "Canceled scheduled auto-graduate.",
  "deferred_armed": "Scheduled (waiting for idle)",
  "deferred_settling": "Settling before graduate",
  "deferred_claiming": "Preparing auto-graduate",
  "deferred_archiving": "Archiving sessions",
  "deferred_moving": "Moving directory",
  "deferred_opening": "Opening graduated project",
  "deferred_paused": "Auto-graduate paused",
  "deferred_graduated": "Auto-graduated",
  "deferred_canceled": "Schedule canceled"
};
const zh = {
  "title": "Paseo Try",
  "search": "搜索或新建实验",
  "quick": "速查",
  "all": "全部",
  "try": "实验",
  "code": "正式",
  "active": "活跃实验",
  "open": "打开",
  "go": "前往",
  "agentMode": "同时启动 Agent",
  "agent": "+ Agent",
  "graduate": "🎓 转正",
  "rename": "✏️ 改名",
  "cleanup": "收纳 / 清理",
  "mark": "勾选",
  "selected": "已勾选",
  "clearSelection": "取消勾选",
  "batch": "批量处理已勾选项",
  "sweep": "🧹 一键收纳闲置实验",
  "stowHint": "仅无损注销闲置侧栏记录，保留磁盘文件。其他标签页同时打开项目或终端时，会尽力复核活动。",
  "create": "＋ 📂 新建实验",
  "clone": "📥 克隆仓库",
  "checkout_pr": "🔀 检出 PR",
  "cut_worktree": "🌿 切独立 Worktree",
  "createAgent": "创建并启动 Agent",
  "noNav": "工作区已打开，请在此宿主的侧栏中选择。",
  "settings": "Try 设置",
  "triesRoot": "实验根目录",
  "codeRoot": "正式项目根目录",
  "extraCodeRoots": "额外正式项目目录（JSON 数组）",
  "trashRoot": "回收站目录（留空使用默认值）",
  "autoGitInit": "为新实验初始化 Git",
  "leaveSymlinkOnGraduate": "转正后保留软链",
  "shiftEnterAgentProfile": "Shift+Enter 的 Agent 配置",
  "autoArchiveEnabled": "后台发现闲置实验",
  "autoArchiveIdleHours": "闲置时长（1–720 小时）",
  "cleanupDefaultMode": "默认清理方式",
  "save": "保存",
  "saved": "设置已保存",
  "preview": "预览闲置实验候选",
  "stowed": "已收纳",
  "skipped": "已跳过",
  "loading": "正在加载…",
  "stow": "无损收纳",
  "trash": "移入可恢复回收站",
  "hard_delete": "永久删除文件",
  "unlink_alias": "仅移除软链别名，保留正式项目",
  "confirmDelete": "我确认永久删除",
  "forceTrash": "确认将未提交改动强制移入回收站",
  "forceDelete": "确认强制永久删除未提交改动",
  "apply": "执行",
  "cancel": "取消",
  "targetName": "目标项目名",
  "empty": "没有匹配项",
  "score": "分数",
  "idle": "空闲",
  "running": "运行中",
  "attention": "待关注",
  "needs_input": "等待输入",
  "archiving": "归档中",
  "unregistered": "未挂载",
  "ERR_ACTIVE_SESSION": "请先结束活跃会话。",
  "ERR_ATTENTION_REQUIRED": "有 Agent 等待处理，自动转正已暂停。",
  "ERR_BROKEN_SYMLINK": "软链目标已失效。",
  "ERR_CONCURRENT_HOST_CHANGE": "工作区活动已变化，请刷新重试。",
  "ERR_CROSS_DEVICE_UNSUPPORTED": "请选择同一文件系统中的目标目录。",
  "ERR_DAEMON_IDENTITY_MISMATCH": "无法验证守护进程身份。",
  "ERR_DIRTY_WORKTREE": "Git 有未提交改动或无法验证状态。",
  "ERR_INVALID_INPUT": "请检查输入后重试。",
  "ERR_INVALID_NAME": "请输入有效目录名。",
  "ERR_LOCK_ABORTED": "操作已取消。",
  "ERR_LOCK_TIMEOUT": "其他操作进行中，请稍后重试。",
  "ERR_MANAGED_WORKTREE": "该 Worktree 由 Paseo 托管。",
  "ERR_MOVE_FAILED": "目录移动失败。",
  "ERR_NAME_EXHAUSTED": "请换一个目录名。",
  "ERR_NOT_A_DIRECTORY": "请选择目录。",
  "ERR_NOT_A_GIT_REPO": "请选择 Git 仓库。",
  "ERR_NOT_A_SYMLINK": "该条目已不再是软链。",
  "ERR_NOT_FOUND": "目录已不存在。",
  "ERR_OBSERVATION_INCOMPLETE": "无法完整核实宿主活动。",
  "ERR_PATH_OUTSIDE_SANDBOX": "请选择配置根目录下的直属项目。",
  "ERR_RESTART_INTERRUPTED": "插件重启中断了自动转正，请检查工作区后重试。",
  "ERR_SHARED_PROJECT": "其他工作区共享该项目。",
  "ERR_SOURCE_REPLACED": "磁盘上的实验目录已被替换。",
  "ERR_STOWED": "实验已在自动转正前被收纳。",
  "ERR_SYMLINK_MUTATION_FORBIDDEN": "仅可移除软链别名本身。",
  "ERR_TARGET_EXISTS": "目标名称已被占用。",
  "ERR_UNKNOWN": "操作失败。",
  "ERR_UNSUPPORTED_GIT_LAYOUT": "无法安全移动或删除此 Git 布局。",
  "ERR_MANUAL_CLEANUP_INCOMPLETE": "清理操作未完整结束，请核对磁盘文件后再重试。",
  "defaultTargetHostId": "默认目标设备 ID（留空使用当前设备）",
  "targetDevice": "目标设备",
  "defaultBadge": "默认",
  "setDefault": "设为默认",
  "offline": "离线",
  "connecting": "连接中",
  "otherDevices": "其他设备（仅显式打开）",
  "remoteScopeHint": "仅显示该设备上已注册的项目与工作区（非完整磁盘扫描）。",
  "remoteWorktreeHint": "远端 Worktree 仅支持所选目标设备上已注册的 Git 仓库。",
  "remoteManagementHint": "远端设备已禁用本机磁盘管理动作。",
  "remoteUnsupported": "目标设备暂不支持远端 Try 新建。请在该设备安装 paseo-try 并将 Paseo 升级至 >= 0.20.2。",
  "remoteOffline": "所选目标设备当前离线或不可用。",
  "remoteUnknown": "所选目标设备当前离线或不在已知设备列表中，请手动选择其他可用设备以继续。",
  "remoteConnecting": "所选目标设备正在连接，请等待上线或手动切换其他可用设备。",
  "targetSettingsLoading": "正在加载设备…",
  "targetSettingsUnavailable": "目标设备不可用",
  "settingsTargetLoadingHint": "正在加载目标设备设置，就绪或手动选择设备前不会提交或排队操作。",
  "settingsTargetErrorHint": "目标设备设置无效或加载失败，请手动选择一个可用设备以继续。",
  "useDevice": "改用",
  "remotePendingConfirmation": "目标设备已建立工作区，但回包已过期，已标记为待确认；未自动删除、重试或跳转。",
  "ERR_REMOTE_PROTOCOL_INVALID": "远端 Try 请求未通过协议校验。",
  "ERR_REMOTE_TARGET_MISMATCH": "远端设备身份与所选目标不一致。",
  "ERR_REMOTE_NONCE_CONFLICT": "远端创建请求与已有 nonce 冲突。",
  "ERR_REMOTE_CREATE_IN_FLIGHT": "同 nonce 的远端创建正在进行中。",
  "ERR_REMOTE_ACK_INVALID": "无法认证远端新建确认回执，已阻止跳转与启动 Agent，目标机文件保持原样。",
  "ERR_REMOTE_TRY_UNSUPPORTED": "目标设备不支持远端 Try 新建，请安装 paseo-try 并升级 Paseo 至 >= 0.20.2。",
  "ERR_REMOTE_HOST_OFFLINE": "所选目标设备离线。",
  "ERR_REMOTE_WORKTREE_UNSUPPORTED": "远端切 Worktree 需要目标设备上已注册的 Git 仓库。",
  "ERR_REMOTE_TIMEOUT": "远端创建超时或中断，未自动重试也未删除任何文件；请在目标设备核对目录与工作区。",
  "ERR_REMOTE_AGENT_FORBIDDEN": "远端创建必须先完成工作区回执认证，再单独启动 Agent。",
  "scheduleGraduate": "⏳ 预约空闲后自动转正",
  "cancelSchedule": "取消预约",
  "deferredScheduled": "已预约空闲后自动转正。",
  "deferredCanceled": "已取消预约自动转正。",
  "deferred_armed": "已预约（等待空闲）",
  "deferred_settling": "静置确认中",
  "deferred_claiming": "准备自动转正",
  "deferred_archiving": "正在归档会话",
  "deferred_moving": "正在移动目录",
  "deferred_opening": "正在打开转正项目",
  "deferred_paused": "自动转正已暂停",
  "deferred_graduated": "已自动转正",
  "deferred_canceled": "已取消预约"
} satisfies typeof en;

export type MessageKey = keyof typeof en;
type ClientI18n = PluginClientContext["i18n"];
type SdkMessages = ReturnType<typeof defineTranslations<MessageKey>>;

const hasKey = (key: string): key is MessageKey => Object.prototype.hasOwnProperty.call(en, key);
const isChinese = (locale: string) => /^zh(?:[-_]|$)/i.test(locale);
function translate(key: MessageKey, locale: string): string {
  return isChinese(locale) ? zh[key] : en[key];
}

// The SDK validates every locale with Intl.getCanonicalLocales. Hermes builds may lack Intl or ship a
// partial one, so an SDK failure selects a plain-string fallback instead of touching any global.
let sdkMessages: SdkMessages | null;
try {
  sdkMessages = defineTranslations({ resources: { en, "zh-CN": zh } });
} catch {
  sdkMessages = null;
}

const fallbackMessages: SdkMessages = {
  resources: { en },
  message(key: MessageKey): PluginText {
    if (!hasKey(key)) throw new Error("Unknown translation key: " + String(key));
    return en[key];
  },
};
export const messages: SdkMessages = sdkMessages ?? fallbackMessages;

let localeSource: (() => string) | null = null;
/** Lets fallback mode follow the host locale. Returns the unbind function used by contribute's cleanup. */
export function bindClientLocale(i18n: ClientI18n | null | undefined) {
  const read = () => {
    const locale = i18n?.locale;
    return typeof locale === "string" && locale ? locale : "en";
  };
  localeSource = read;
  return () => { if (localeSource === read) localeSource = null; };
}

const translators = new Map<string, (key: MessageKey) => string>();
function translator(locale: string) {
  let t = translators.get(locale);
  if (!t) translators.set(locale, t = key => translate(key, locale));
  return t;
}

export function useText(): { locale: string; t(key: MessageKey): string } {
  // sdkMessages is fixed at module load, so the hook order never changes between renders.
  if (sdkMessages) return useTranslation(sdkMessages);
  const locale = localeSource?.() ?? "en";
  return { locale, t: translator(locale) };
}

/** Resolves a message outside React, e.g. in command handlers. */
export function resolveMessage(i18n: ClientI18n | null | undefined, key: MessageKey): string {
  if (sdkMessages && i18n) return i18n.t(sdkMessages, key);
  const locale = i18n?.locale;
  return translate(key, typeof locale === "string" && locale ? locale : "en");
}

function coerceMessageValue(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "";
  if (typeof v === "function") return "[Function]";
  if (typeof v === "object") return "[object Object]";
  return String(v);
}

export function decodeWireError(error: unknown): { readonly code: string | null; readonly message: string } {
  if (typeof error === "string") {
    return /^ERR_[A-Z0-9_]+$/.test(error) && hasKey(error) ? { code: error, message: error } : { code: null, message: error };
  }
  const obj = (typeof error === "object" || typeof error === "function") && error !== null
    ? (error as { readonly code?: unknown; readonly message?: unknown; readonly requestType?: unknown })
    : null;
  const codeVal = obj ? obj.code : undefined;
  const rawCode = typeof codeVal === "string" ? codeVal : "";
  const hasMsg = obj !== null && "message" in obj;
  const rawMessage = hasMsg ? coerceMessageValue(obj.message) : String(error);
  if (/^ERR_[A-Z0-9_]+$/.test(rawCode)) {
    const prefix = `[paseo-try:${rawCode}] `;
    return rawMessage.startsWith(prefix)
      ? { code: rawCode, message: rawMessage.slice(prefix.length) }
      : { code: rawCode, message: rawMessage };
  }
  if (rawCode === "handler_error") {
    const reqType = obj ? obj.requestType : undefined;
    if (reqType === undefined || reqType === "plugin.rpc.invoke.request") {
      const match = rawMessage.match(/^Request failed: \[paseo-try:(RAW|ERR_[A-Z0-9_]+)\] /);
      if (match?.[1] === "RAW") {
        return { code: null, message: rawMessage.replace(/^Request failed: \[paseo-try:RAW\] /, "Request failed: ") };
      }
      if (match?.[1] && match[1] !== "RAW") {
        return { code: match[1], message: rawMessage.replace(/^Request failed: \[paseo-try:ERR_[A-Z0-9_]+\] /, "Request failed: ") };
      }
    }
  }
  return { code: null, message: rawMessage };
}

export function errorText(error: unknown, t: (key: MessageKey) => string): string {
  const decoded = decodeWireError(error);
  if (decoded.code !== null && hasKey(decoded.code)) return t(decoded.code);
  if (decoded.code !== null) {
    return decoded.message.replace(/^(Request failed: )?/, `$1[${decoded.code}] `);
  }
  return decoded.message;
}
