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
  "ERR_SHARED_PROJECT": "Other workspaces share this project.",
  "ERR_SYMLINK_MUTATION_FORBIDDEN": "Only the alias itself can be removed.",
  "ERR_TARGET_EXISTS": "A directory entry already uses that name.",
  "ERR_UNKNOWN": "Operation failed.",
  "ERR_UNSUPPORTED_GIT_LAYOUT": "This Git layout cannot be moved or removed safely."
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
  "ERR_SHARED_PROJECT": "其他工作区共享该项目。",
  "ERR_SYMLINK_MUTATION_FORBIDDEN": "仅可移除软链别名本身。",
  "ERR_TARGET_EXISTS": "目标名称已被占用。",
  "ERR_UNKNOWN": "操作失败。",
  "ERR_UNSUPPORTED_GIT_LAYOUT": "无法安全移动或删除此 Git 布局。"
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
