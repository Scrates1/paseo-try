#!/usr/bin/env python3
"""Config-driven polyglot architecture, complexity, anti-bypass & ratchet engine (stdlib only, Python 3.8+).

Subcommands:
- `inspect`: Detects repository languages, file counts, suggested layerRules & fileLineExemptGlobs, and hotspots.
- `init`: Generates `code-health.json` (with optional `--write-ratchet` watermarks for legacy debt above budgets).
- `verify`: Evaluates architectural layer boundaries, file/function complexity budgets, forbidden patterns, and
  anti-bypass ratchets with LLM-actionable remediation messages (and optional `--update-ratchet-down` tightening).
"""

from __future__ import annotations

import argparse
import ast
import bisect
import io
import json
import os
import posixpath
import re
import subprocess
import sys
import tempfile
import tokenize
from pathlib import Path
from typing import Any, NamedTuple, Pattern

DEFAULT_IGNORE_GLOBS = [
    "**/.git/**",
    "**/node_modules/**",
    "**/dist/**",
    "**/build/**",
    "**/target/**",
    "**/__pycache__/**",
    "**/.venv/**",
    "**/venv/**",
    "**/.next/**",
    "**/.nuxt/**",
    "**/.turbo/**",
    "**/coverage/**",
    "**/out/**",
]

BASE_FILE_LINE_EXEMPT_GLOBS = [
    "tests/**",
    "**/tests/**",
    "**/*.test.*",
    "**/*.spec.*",
    "*i18n*",
    "**/*i18n*",
    "**/*i18n*/**",
    "*embedded*",
    "**/*embedded*",
    "**/*embedded*/**",
]

DEFAULT_BUDGETS = {
    "maxFileLines": 900,
    "maxFunctionLines": 140,
    "maxComponentLines": 220,
    "maxPositionalParams": 5,
    "maxNestingDepth": 5,
    "maxBranches": 30,
}

DEFAULT_ANTI_BYPASS = {
    "forbidDisableComments": True,
    "forbidEmptyCatch": True,
    "trackExplicitAny": True,
    "forbidRustUnwrap": False,
}

REMEDIATIONS = {
    "layer_violation": (
        "Respect architectural layer boundaries: move shared contracts into a lower shared layer "
        "or communicate across layers through typed interfaces/RPC."
    ),
    "forbidden_pattern": (
        "Replace the forbidden API/pattern with the repository's approved abstraction instead of muting this rule."
    ),
    "max_file_lines": (
        "Split cohesive responsibilities into a focused sibling module in the same architectural layer. "
        "NEVER compress statements onto single lines, delete docstrings/comments, or add disable directives."
    ),
    "max_function_complexity": (
        "Flatten nested control flow with early-return guard clauses or extract pure typed helper functions. "
        "NEVER pass untyped 'any'/dict context bags, cram multiple statements onto one line, or mute the check."
    ),
    "max_positional_params": (
        "Group cohesive arguments into a typed Options interface/dataclass/struct, or use keyword-only parameters "
        "('*' in Python). NEVER pack arguments into 'any' or untyped '**kwargs'."
    ),
    "explicit_any_ratchet": (
        "Type external/RPC inputs as 'unknown' and narrow with Zod schemas or type guards instead of 'any'. "
        "Do NOT use '@ts-ignore' to bypass."
    ),
    "suppression_ratchet": (
        "Suppression comments (@ts-ignore, eslint-disable, # noqa, #[allow]) are locked by ratchet. "
        "Fix the underlying type or structural defect rather than disabling the sensor."
    ),
    "empty_catch": (
        "Never silently swallow broad exceptions. Narrow the caught exception type, handle/propagate "
        "the error explicitly, or use explicit narrow cleanup."
    ),
    "rust_unwrap": (
        "Replace '.unwrap()' in production Rust code with '?' error propagation, explicit pattern matching, "
        "or '.expect(\"invariant reason\")' when provably unreachable."
    ),
    "syntax_error": (
        "Fix the syntax error so the AST analyzer can parse and verify all architectural and complexity invariants."
    ),
}

LANG_BY_EXT = {
    ".py": "python",
    ".ts": "typescript",
    ".tsx": "typescript",
    ".js": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".jsx": "javascript",
    ".go": "go",
    ".rs": "rust",
}

LANGUAGE_ORDER = ("python", "typescript", "javascript", "go", "rust")
WALK_PRUNE_DIRS = {
    ".git", "node_modules", "dist", "build", "target", "__pycache__", ".venv", "venv",
    ".next", ".nuxt", ".turbo", "coverage", "out",
}
ALLOWED_TOP_CONFIG_KEYS = {
    "version",
    "ignoreGlobs",
    "fileLineExemptGlobs",
    "budgets",
    "layerRules",
    "forbiddenPatterns",
    "antiBypass",
    "ratchet",
}
ALLOWED_RATCHET_KEYS = {"fileLines", "explicitAnyByFile", "suppressionsByFile", "functions"}
ALLOWED_FN_METRIC_KEYS = {"lines", "params", "depth", "branches"}
ALLOWED_LAYER_RULE_KEYS = {"name", "from", "forbid", "remediation"}
ALLOWED_FORBIDDEN_PATTERN_KEYS = {"id", "regex", "globs", "excludeGlobs", "scanStrippedCode", "remediation"}

PY_SUPPRESS_RE = re.compile(
    r"(?:^|#)\s*(?:"
    r"(?:(?:ruff|flake8):\s*)?noqa\b|"
    r"type:\s*ignore\b|"
    r"pyright:\s*ignore\b|"
    r"mypy:\s*(?:ignore-errors|disable-error-code)\b|"
    r"pylint:\s*disable\b"
    r")",
    re.IGNORECASE,
)
SUPPRESS_DIRECTIVES_PAT = (
    r"(?:"
    r"@ts-(?:ignore|expect-error|nocheck)\b|"
    r"(?:eslint|oxlint)-disable(?:-next-line|-line)?\b|"
    r"biome-ignore\b|"
    r"nolint\b|"
    r"lint:ignore\b"
    r")"
)
COMMENT_SUPPRESS_RE = re.compile(r"^\s*//+\s*" + SUPPRESS_DIRECTIVES_PAT, re.MULTILINE)
BLOCK_COMMENT_SUPPRESS_RE = re.compile(
    r"^[ \t]*(?:/\*+|\*+)?[ \t]*" + SUPPRESS_DIRECTIVES_PAT, re.MULTILINE
)
RUST_ALLOW_RE = re.compile(r"#\s*(?:!\s*)?\[\s*(?:allow\s*\(|cfg_attr\s*\([^]]*\ballow\s*\()")
RUST_CFG_TEST_RE = re.compile(r"#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]")
RUST_UNWRAP_RE = re.compile(r"\.\s*unwrap\s*\(\s*\)")
TS_EXPLICIT_ANY_RE = re.compile(
    r":\s*(?:readonly\s+)?any\b|"
    r"\bas\s+any\b|"
    r"[<,|&\[]\s*(?:readonly\s+)?any\b|"
    r"\btype\s+[A-Za-z_$][A-Za-z0-9_$]*(?:\s*<[^>;=]*>)?\s*=\s*any\b"
)

TS_IMPORT_FROM_RE = re.compile(r"\bimport\b(?:\s+type\b)?\s*(?:[\w$*\s,]|{[^{};]*})+?\bfrom\s*([\"'])")
TS_EXPORT_FROM_RE = re.compile(
    r"\bexport\b(?:\s+type\b)?\s*(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?\s*|\{[^{};]*\}\s*)from\s*([\"'])"
)
TS_SIDE_IMPORT_RE = re.compile(r"(?:^|[;\n])\s*import\s*([\"'])")
TS_DYN_IMPORT_RE = re.compile(r"\b(?:import|require)\s*\(\s*([\"'`])")
GO_IMPORT_BLOCK_RE = re.compile(r"\bimport\s*\(([^)]*)\)")
GO_IMPORT_SINGLE_RE = re.compile(r"\bimport(?:\s+|\s*[A-Za-z_.]\w*\s*)([\"`])")
GO_BLOCK_SPEC_RE = re.compile(r"([\"`])")
RUST_USE_RE = re.compile(r"\buse\s+([^;]+);")
JS_CATCH_RE = re.compile(r"\bcatch\b")

JS_FUNC_DECL_RE = re.compile(r"\bfunction\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*")
JS_VAR_DECL_RE = re.compile(r"\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b")
JS_EXPORT_DEFAULT_RE = re.compile(r"\bexport\s+default\b")
JS_HOC_WRAPPER_RE = re.compile(r"(?:React\.)?(?:memo|forwardRef|observer)\b")
JS_CLASS_KW_RE = re.compile(r"\bclass\b(?:\s+([A-Za-z_$][A-Za-z0-9_$]*))?")
JS_METHOD_RE = re.compile(
    r"(?:^|[;{}\n,])\s*(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*"
    r"(?:\*\s*)?(#?[A-Za-z_$][A-Za-z0-9_$]*)\s*"
)
GO_FUNC_RE = re.compile(r"\bfunc\b")
RUST_IMPL_RE = re.compile(r"\bimpl\b")
RUST_FN_RE = re.compile(r"\bfn\s+((?:r#)?[A-Za-z_][A-Za-z0-9_]*)\s*")
RUST_SELF_PARAM_RE = re.compile(r"^(?:&\s*(?:'[A-Za-z0-9_]+\s+)?(?:mut\s+)?|mut\s+)?self(?:\b|\s*:)")
TS_THIS_PARAM_RE = re.compile(r"^this\s*:")
BODY_TOKEN_RE = re.compile(
    r"\n|[A-Za-z_$][A-Za-z0-9_$]*|&&|\|\||\?\.|\?\?|\?:|=>|->|::|[=!<>]=|[{}()\[\];?:,.]"
)

JS_REGEX_PRE_KEYWORDS = {
    "return", "throw", "case", "typeof", "void", "delete",
    "await", "yield", "in", "instanceof", "else", "do",
}
JS_NON_VALUE_KEYWORDS = JS_REGEX_PRE_KEYWORDS | {
    "if", "while", "for", "with", "switch", "try", "catch", "finally",
    "function", "class", "const", "let", "var", "export", "import", "async", "new",
}
JS_REGEX_PRE_PUNCT = {
    "(", "{", "}", "[", "=", ":", ",", ";", "!", "?", "&", "|", "^", "~", "+", "-", "*", "%",
    "=>", "...", ")_ctrl", "??", "&&", "||", "==", "!=", "<=", ">=",
    "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>",
}
JS_OBJ_LITERAL_PRE_TOKENS = {
    "=", ":", ",", "(", "[", "?", "return", "||", "&&", "??", "default",
}
JSX_OPEN_PRE_TOKENS = {
    "", "(", "[", "{", "}", "=", ":", ",", ";", "?", "=>", "return", "default",
    "&&", "||", "??", "!", ")_ctrl", "else", "yield", "await", "throw", "case",
}
JSX_TAG_NAME_RE = re.compile(r"[A-Za-z_$][A-Za-z0-9_$.:-]*")
JSX_TEXT_RUN_RE = re.compile(r"[^<{\n]+")
JS_CONTINUATION_PRE_TOKENS = {
    "?", ":", "&&", "||", "??", "+", "-", "*", "/", "%", "=", "=>", ".", "?.",
    "|", "&", "^", "==", "!=", "===", "!==", "<=", ">=", "<<", ">>", ">>>",
    "!", "~", "typeof", "void", "delete", "await", "yield", "in", "instanceof",
}
JS_NON_METHOD_NAMES = {
    "if", "for", "while", "switch", "catch", "with", "function", "return", "throw",
    "typeof", "delete", "void", "await", "yield", "new", "super", "import", "require",
    "else", "try", "do", "case", "default",
}

_GLOB_CACHE: dict[str, Pattern[str]] = {}


class FuncMetric(NamedTuple):
    symbol: str
    line: int
    lines: int
    params: int
    depth: int
    branches: int
    is_component: bool


class ImportRef(NamedTuple):
    line: int
    raw_spec: str
    resolved_targets: list[str]


class FileAnalysis(NamedTuple):
    rel_path: str
    language: str
    ext: str
    lines: int
    raw_text: str
    stripped_code: str
    explicit_any_lines: list[int]
    suppression_lines: list[int]
    empty_catch_lines: list[int]
    rust_unwrap_lines: list[int]
    imports: list[ImportRef]
    functions: list[FuncMetric]
    syntax_error: tuple[int, str] | None = None


# ---------------------------------------------------------------------------
# Configuration Defaults, Schema Validation, Containment & Atomic File I/O
# ---------------------------------------------------------------------------

def _norm_rel_path(path_str: str) -> str:
    norm = path_str.strip().replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    return norm


def _as_str_list(val: Any, field_name: str, *, allow_none: bool = True) -> list[str]:
    if val is None and allow_none:
        return []
    if isinstance(val, str):
        return [val]
    if isinstance(val, list) and all(isinstance(item, str) for item in val):
        return list(val)
    raise ValueError(f"Config field '{field_name}' must be a string or list of strings.")


def _is_strict_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool)


def _empty_ratchet() -> dict[str, dict[str, Any]]:
    return {
        "fileLines": {},
        "explicitAnyByFile": {},
        "suppressionsByFile": {},
        "functions": {},
    }


def default_config() -> dict[str, Any]:
    return {
        "version": 1,
        "ignoreGlobs": list(DEFAULT_IGNORE_GLOBS),
        "fileLineExemptGlobs": list(BASE_FILE_LINE_EXEMPT_GLOBS),
        "budgets": dict(DEFAULT_BUDGETS),
        "layerRules": [],
        "forbiddenPatterns": [],
        "antiBypass": dict(DEFAULT_ANTI_BYPASS),
        "ratchet": _empty_ratchet(),
    }


def _validate_budgets(raw_budgets: Any) -> dict[str, int]:
    if not isinstance(raw_budgets, dict):
        raise ValueError("Config 'budgets' must be a JSON object.")
    unknown = set(raw_budgets.keys()) - set(DEFAULT_BUDGETS.keys())
    if unknown:
        raise ValueError(f"Unknown budget key(s): {sorted(unknown)}")
    merged = dict(DEFAULT_BUDGETS)
    for k, v in raw_budgets.items():
        if not _is_strict_int(v) or v <= 0:
            raise ValueError(f"Budget '{k}' must be a positive integer, got {v!r}.")
        merged[k] = v
    return merged


def _validate_anti_bypass(raw_anti: Any) -> dict[str, bool]:
    if not isinstance(raw_anti, dict):
        raise ValueError("Config 'antiBypass' must be a JSON object.")
    unknown = set(raw_anti.keys()) - set(DEFAULT_ANTI_BYPASS.keys())
    if unknown:
        raise ValueError(f"Unknown antiBypass key(s): {sorted(unknown)}")
    merged = dict(DEFAULT_ANTI_BYPASS)
    for k, v in raw_anti.items():
        if not isinstance(v, bool):
            raise ValueError(f"antiBypass.{k} must be a boolean, got {v!r}.")
        merged[k] = v
    return merged


def _validate_ratchet_int_map(raw_map: Any, field_name: str) -> dict[str, int]:
    if not isinstance(raw_map, dict):
        raise ValueError(f"Config '{field_name}' must be a JSON object.")
    out: dict[str, int] = {}
    for k, v in raw_map.items():
        if not isinstance(k, str) or not _is_strict_int(v) or v < 0:
            raise ValueError(f"Invalid entry in '{field_name}' for {k!r}: {v!r} (expected non-negative integer).")
        out[_norm_rel_path(k)] = v
    return out


def _validate_ratchet_functions(raw_fns: Any) -> dict[str, dict[str, int]]:
    if not isinstance(raw_fns, dict):
        raise ValueError("Config 'ratchet.functions' must be a JSON object.")
    out: dict[str, dict[str, int]] = {}
    for fn_key, metrics in raw_fns.items():
        if not isinstance(fn_key, str) or "::" not in fn_key or not isinstance(metrics, dict):
            raise ValueError(f"Invalid ratchet.functions entry for {fn_key!r}.")
        rel_part, sym_part = fn_key.split("::", 1)
        norm_key = f"{_norm_rel_path(rel_part)}::{sym_part}"
        unknown = set(metrics.keys()) - ALLOWED_FN_METRIC_KEYS
        if unknown:
            raise ValueError(f"Unknown metric key(s) in ratchet.functions[{fn_key!r}]: {sorted(unknown)}")
        clean_m: dict[str, int] = {}
        for m_key, m_val in metrics.items():
            if not _is_strict_int(m_val) or m_val < 0:
                raise ValueError(f"Invalid metric value in ratchet.functions[{fn_key!r}].{m_key}: {m_val!r}")
            clean_m[m_key] = m_val
        out[norm_key] = clean_m
    return out


def _validate_ratchet(raw_ratchet: Any) -> dict[str, dict[str, Any]]:
    if not isinstance(raw_ratchet, dict):
        raise ValueError("Config 'ratchet' must be a JSON object.")
    unknown = set(raw_ratchet.keys()) - ALLOWED_RATCHET_KEYS
    if unknown:
        raise ValueError(f"Unknown ratchet key(s): {sorted(unknown)}")
    ratchet = _empty_ratchet()
    for map_key in ("fileLines", "explicitAnyByFile", "suppressionsByFile"):
        if map_key in raw_ratchet:
            ratchet[map_key] = _validate_ratchet_int_map(raw_ratchet[map_key], f"ratchet.{map_key}")
    if "functions" in raw_ratchet:
        ratchet["functions"] = _validate_ratchet_functions(raw_ratchet["functions"])
    return ratchet


def _validate_layer_rules(raw_rules: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_rules, list):
        raise ValueError("Config 'layerRules' must be a list of rule objects.")
    normalized: list[dict[str, Any]] = []
    for idx, entry in enumerate(raw_rules):
        if not isinstance(entry, dict):
            raise ValueError(f"layerRules[{idx}] must be a JSON object.")
        unknown = set(entry.keys()) - ALLOWED_LAYER_RULE_KEYS
        if unknown:
            raise ValueError(f"Unknown key(s) in layerRules[{idx}]: {sorted(unknown)}")
        for str_key in ("name", "remediation"):
            if str_key in entry and not isinstance(entry[str_key], str):
                raise ValueError(f"layerRules[{idx}].{str_key} must be a string.")
        rule = dict(entry)
        rule["from"] = _as_str_list(entry.get("from"), f"layerRules[{idx}].from", allow_none=False)
        rule["forbid"] = _as_str_list(entry.get("forbid"), f"layerRules[{idx}].forbid", allow_none=False)
        normalized.append(rule)
    return normalized


def _validate_forbidden_patterns(raw_patterns: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_patterns, list):
        raise ValueError("Config 'forbiddenPatterns' must be a list of pattern objects.")
    normalized: list[dict[str, Any]] = []
    for idx, entry in enumerate(raw_patterns):
        if not isinstance(entry, dict):
            raise ValueError(f"forbiddenPatterns[{idx}] must be a JSON object.")
        unknown = set(entry.keys()) - ALLOWED_FORBIDDEN_PATTERN_KEYS
        if unknown:
            raise ValueError(f"Unknown key(s) in forbiddenPatterns[{idx}]: {sorted(unknown)}")
        for str_key in ("id", "remediation"):
            if str_key in entry and not isinstance(entry[str_key], str):
                raise ValueError(f"forbiddenPatterns[{idx}].{str_key} must be a string.")
        if "scanStrippedCode" in entry and not isinstance(entry["scanStrippedCode"], bool):
            raise ValueError(f"forbiddenPatterns[{idx}].scanStrippedCode must be a boolean.")
        pid = str(entry.get("id") or f"pattern-{idx}")
        raw_rx = entry.get("regex")
        if not isinstance(raw_rx, str) or not raw_rx:
            raise ValueError(f"forbiddenPatterns[{pid!r}] requires a non-empty string 'regex'.")
        try:
            re.compile(raw_rx, re.MULTILINE)
        except re.error as exc:
            raise ValueError(f"Invalid regex in forbiddenPatterns[{pid!r}]: {exc}") from exc
        pat = dict(entry)
        pat["globs"] = (
            _as_str_list(entry["globs"], f"forbiddenPatterns[{pid!r}].globs", allow_none=False)
            if "globs" in entry
            else ["**"]
        )
        pat["excludeGlobs"] = _as_str_list(entry.get("excludeGlobs"), f"forbiddenPatterns[{pid!r}].excludeGlobs")
        normalized.append(pat)
    return normalized


def _merge_config(raw: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError("code-health.json root must be a JSON object.")
    unknown_top = set(raw.keys()) - ALLOWED_TOP_CONFIG_KEYS
    if unknown_top:
        raise ValueError(f"Unknown top-level config key(s): {sorted(unknown_top)}")

    cfg = default_config()
    if "version" in raw:
        ver = raw["version"]
        if not _is_strict_int(ver) or ver != 1:
            raise ValueError(f"Unsupported code-health.json version: {ver!r} (expected 1).")
        cfg["version"] = 1
    if "ignoreGlobs" in raw:
        cfg["ignoreGlobs"] = _as_str_list(raw["ignoreGlobs"], "ignoreGlobs", allow_none=False)
    if "fileLineExemptGlobs" in raw:
        cfg["fileLineExemptGlobs"] = _as_str_list(raw["fileLineExemptGlobs"], "fileLineExemptGlobs", allow_none=False)
    if "budgets" in raw:
        cfg["budgets"] = _validate_budgets(raw["budgets"])
    if "antiBypass" in raw:
        cfg["antiBypass"] = _validate_anti_bypass(raw["antiBypass"])
    if "ratchet" in raw:
        cfg["ratchet"] = _validate_ratchet(raw["ratchet"])
    if "layerRules" in raw:
        cfg["layerRules"] = _validate_layer_rules(raw["layerRules"])
    if "forbiddenPatterns" in raw:
        cfg["forbiddenPatterns"] = _validate_forbidden_patterns(raw["forbiddenPatterns"])
    return cfg


def _default_file_mode() -> int:
    cur_umask = os.umask(0)
    os.umask(cur_umask)
    return 0o666 & ~cur_umask


def _assert_safe_path(target: Path, *, repo_root: Path | None = None) -> None:
    if target.is_symlink():
        raise ValueError(f"Refusing symlinked path: {target}")
    root_real = Path(os.path.realpath(str(repo_root))) if repo_root is not None else None
    cur = Path(os.path.abspath(str(target))).parent
    while True:
        if sys.platform == "darwin" and str(cur) in ("/var", "/tmp", "/etc"):
            break
        if cur.is_symlink():
            raise ValueError(f"Refusing path inside symlinked directory: {cur}")
        if root_real is not None and cur.exists() and Path(os.path.realpath(str(cur))) == root_real:
            break
        parent = cur.parent
        if parent == cur:
            break
        cur = parent


def _resolve_config_path(resolved_root: Path, config_path: Path | None) -> Path:
    if config_path is None:
        return resolved_root / "code-health.json"
    return config_path if config_path.is_absolute() else (resolved_root / config_path)


def _assert_contained_in_repo(target: Path, repo_root: Path) -> None:
    resolved_root = Path(os.path.realpath(str(repo_root)))
    abs_target = Path(os.path.abspath(str(target)))
    if abs_target == resolved_root:
        raise ValueError(f"Config path '{target}' must be a file within repository root '{resolved_root}'.")
    _assert_safe_path(target, repo_root=repo_root)
    resolved_parent = Path(os.path.realpath(str(abs_target.parent)))
    resolved_target = resolved_parent / abs_target.name
    if resolved_root not in resolved_target.parents:
        raise ValueError(f"Config path '{target}' must reside within repository root '{resolved_root}'.")
    if resolved_target.exists() and resolved_target.is_dir():
        raise ValueError(f"Config path '{target}' must be a file, not a directory.")


def write_json_atomic(target: Path, payload: dict[str, Any], *, repo_root: Path | None = None) -> None:
    if repo_root is not None:
        _assert_contained_in_repo(target, repo_root)
    else:
        _assert_safe_path(target)
    target.parent.mkdir(parents=True, exist_ok=True)
    data = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    desired_mode: int | None = None
    if os.name != "nt":
        try:
            desired_mode = target.stat().st_mode & 0o777
        except OSError:
            desired_mode = _default_file_mode()

    fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", dir=str(target.parent))
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        if desired_mode is not None and os.name != "nt":
            os.chmod(tmp_name, desired_mode)
        os.replace(tmp_name, str(target))
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _load_config_file(config_path: Path, *, repo_root: Path) -> dict[str, Any]:
    _assert_contained_in_repo(config_path, repo_root)
    raw_text = config_path.read_text(encoding="utf-8-sig")
    parsed = json.loads(raw_text)
    if not isinstance(parsed, dict):
        raise ValueError("code-health.json root must be a JSON object.")
    return parsed


def _is_contained_regular_file(path: Path, resolved_root: Path) -> bool:
    try:
        if path.is_symlink() or not path.is_file():
            return False
        cur = path.parent
        while cur != resolved_root and cur.parent != cur:
            if cur.is_symlink():
                return False
            cur = cur.parent
        resolved_file = path.resolve()
        return resolved_root in resolved_file.parents
    except OSError:
        return False


# ---------------------------------------------------------------------------
# Custom Glob Compiler (`**/`, `/**`, `*`, `?`, `{a,b,c}`)
# ---------------------------------------------------------------------------

def _parse_brace_group_at(pattern: str, start: int) -> tuple[int, list[str]] | None:
    depth = 0
    parts: list[str] = []
    seg_start = start + 1
    for idx in range(start, len(pattern)):
        ch = pattern[idx]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                parts.append(pattern[seg_start:idx])
                return (idx, parts) if len(parts) > 1 else None
        elif ch == "," and depth == 1:
            parts.append(pattern[seg_start:idx])
            seg_start = idx + 1
    return None


def _find_brace_span(pattern: str) -> tuple[int, int, list[str]] | None:
    for start, ch in enumerate(pattern):
        if ch != "{":
            continue
        parsed = _parse_brace_group_at(pattern, start)
        if parsed is not None:
            return start, parsed[0], parsed[1]
    return None


def _expand_braces(pattern: str) -> list[str]:
    span = _find_brace_span(pattern)
    if span is None:
        return [pattern]
    start, end, parts = span
    prefix = pattern[:start]
    suffix = pattern[end + 1 :]
    expanded: list[str] = []
    for part in parts:
        expanded.extend(_expand_braces(prefix + part + suffix))
    return expanded


def _single_glob_to_regex(raw_pat: str) -> str:
    pat = raw_pat.strip().replace("\\", "/")
    while pat.startswith("./"):
        pat = pat[2:]
    out: list[str] = ["^"]
    i = 0
    n = len(pat)
    while i < n:
        if i == 0 and pat.startswith("**/"):
            while pat[i : i + 3] == "**/":
                i += 3
            out.append("(?:.+/)?")
        elif pat[i : i + 4] == "/**/":
            i += 4
            while pat[i : i + 3] == "**/":
                i += 3
            out.append("(?:/|/.+/)")
        elif pat[i : i + 3] == "/**" and i + 3 == n:
            out.append("/.*")
            i += 3
        elif pat[i : i + 2] == "**":
            out.append(".*")
            i += 2
        elif pat[i] == "*":
            out.append("[^/]*")
            i += 1
        elif pat[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(pat[i]))
            i += 1
    out.append("$")
    return "".join(out)


def compile_glob(pattern: str) -> Pattern[str]:
    cached = _GLOB_CACHE.get(pattern)
    if cached is not None:
        return cached
    regex_parts = [_single_glob_to_regex(item) for item in _expand_braces(pattern)]
    compiled = re.compile("|".join(regex_parts))
    _GLOB_CACHE[pattern] = compiled
    return compiled


def glob_match(path: str, pattern: str) -> bool:
    norm = path.replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    return compile_glob(pattern).match(norm) is not None


def matches_any_glob(path: str, patterns: list[str] | str) -> bool:
    pat_list = [patterns] if isinstance(patterns, str) else patterns
    return any(glob_match(path, pat) for pat in pat_list)


def list_repo_files(repo_root: Path, ignore_globs: list[str]) -> list[str]:
    resolved_root = repo_root.resolve()
    candidates: list[str] | None = None
    cmd = ["git", "-C", str(resolved_root), "ls-files", "-z", "--cached", "--others", "--exclude-standard"]
    try:
        res = subprocess.run(
            cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", check=False
        )
        if res.returncode == 0:
            candidates = [item.replace("\\", "/") for item in res.stdout.split("\0") if item]
    except OSError:
        candidates = None

    if candidates is None:
        candidates = []
        for cur_dir, dirnames, filenames in os.walk(str(resolved_root), followlinks=False):
            cur_path = Path(cur_dir)
            dirnames[:] = sorted(
                d for d in dirnames if d not in WALK_PRUNE_DIRS and not (cur_path / d).is_symlink()
            )
            for fname in sorted(filenames):
                fpath = cur_path / fname
                rel = fpath.relative_to(resolved_root).as_posix()
                candidates.append(rel)

    seen: set[str] = set()
    kept: list[str] = []
    for rel in candidates:
        if rel in seen or matches_any_glob(rel, ignore_globs):
            continue
        seen.add(rel)
        if _is_contained_regular_file(resolved_root / rel, resolved_root):
            kept.append(rel)
    return sorted(kept)


# ---------------------------------------------------------------------------
# Line Lookup & Python (`ast` + `tokenize`) Analyzer
# ---------------------------------------------------------------------------

def _build_newline_offsets(text: str) -> list[int]:
    return [m.start() for m in re.finditer("\n", text)]


def _offset_to_line(newlines: list[int], offset: int) -> int:
    return bisect.bisect_right(newlines, offset) + 1


def _mask_span_preserve_newlines(chars: list[str], start: int, end: int) -> None:
    for idx in range(start, min(end, len(chars))):
        if chars[idx] not in ("\n", "\r"):
            chars[idx] = " "


def _tokenize_python(text: str) -> tuple[str, list[int]]:
    line_starts = [0]
    for idx, ch in enumerate(text):
        if ch == "\n":
            line_starts.append(idx + 1)

    chars = list(text)
    suppression_lines: list[int] = []
    fstring_mid = getattr(tokenize, "FSTRING_MIDDLE", -1)
    try:
        tokens = tokenize.generate_tokens(io.StringIO(text).readline)
        for tok in tokens:
            if tok.type not in (tokenize.COMMENT, tokenize.STRING, fstring_mid):
                continue
            s_row, s_col = tok.start
            e_row, e_col = tok.end
            s_idx = line_starts[s_row - 1] + s_col
            e_idx = line_starts[e_row - 1] + e_col
            if tok.type == tokenize.COMMENT:
                for _ in PY_SUPPRESS_RE.finditer(tok.string):
                    suppression_lines.append(s_row)
                _mask_span_preserve_newlines(chars, s_idx, e_idx)
            elif tok.type == fstring_mid:
                _mask_span_preserve_newlines(chars, s_idx, e_idx)
            else:
                _mask_span_preserve_newlines(chars, s_idx + 1, max(s_idx + 1, e_idx - 1))
    except (tokenize.TokenError, IndentationError):
        pass
    return "".join(chars), suppression_lines


def _count_py_positional_params(
    node: ast.FunctionDef | ast.AsyncFunctionDef, *, in_class: bool
) -> int:
    pos_args = list(getattr(node.args, "posonlyargs", [])) + list(node.args.args)
    total = len(pos_args)
    if not in_class or total == 0:
        return total
    is_static = any(
        (isinstance(dec, ast.Name) and dec.id == "staticmethod")
        or (isinstance(dec, ast.Attribute) and dec.attr == "staticmethod")
        for dec in node.decorator_list
    )
    if not is_static and pos_args[0].arg in ("self", "cls"):
        return total - 1
    return total


def _extract_py_exc_names(type_node: ast.AST | None) -> set[str]:
    if type_node is None:
        return set()
    if isinstance(type_node, ast.Name):
        return {type_node.id}
    if isinstance(type_node, ast.Attribute):
        return {type_node.attr}
    if isinstance(type_node, ast.Tuple):
        names: set[str] = set()
        for elt in type_node.elts:
            names.update(_extract_py_exc_names(elt))
        return names
    return set()


def _is_py_empty_handler_body(stmts: list[ast.stmt]) -> bool:
    if not stmts:
        return False
    for stmt in stmts:
        if isinstance(stmt, ast.Pass):
            continue
        if isinstance(stmt, ast.Expr):
            val = stmt.value
            if (isinstance(val, ast.Constant) and val.value is Ellipsis) or val.__class__.__name__ == "Ellipsis":
                continue
        return False
    return True


def _is_py_broad_empty_except(handler: ast.ExceptHandler) -> bool:
    if not _is_py_empty_handler_body(handler.body):
        return False
    if handler.type is None:
        return True
    return bool(_extract_py_exc_names(handler.type) & {"Exception", "BaseException"})


def _count_py_expr_branches(node: ast.AST | None) -> int:
    if node is None or isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        return 0
    extra = 0
    if isinstance(node, ast.IfExp):
        extra = 1
    elif isinstance(node, ast.BoolOp):
        extra = max(0, len(node.values) - 1)
    return extra + sum(_count_py_expr_branches(child) for child in ast.iter_child_nodes(node))


def _is_genuine_py_elif(parent: ast.If, src_lines: list[str]) -> bool:
    if len(parent.orelse) != 1 or not isinstance(parent.orelse[0], ast.If):
        return False
    sub = parent.orelse[0]
    if 1 <= sub.lineno <= len(src_lines):
        raw_line = src_lines[sub.lineno - 1].encode("utf-8")
        return raw_line[sub.col_offset : sub.col_offset + 4] == b"elif"
    return sub.col_offset == parent.col_offset


def _measure_py_if(node: ast.If, base_depth: int, src_lines: list[str]) -> tuple[int, int, list[int]]:
    if_depth = base_depth + 1
    branches = 1 + _count_py_expr_branches(node.test)
    b_depth, b_branches, b_catches = _walk_py_stmts(node.body, if_depth, src_lines)
    max_depth = max(if_depth, b_depth)
    branches += b_branches

    if _is_genuine_py_elif(node, src_lines):
        sub_if = node.orelse[0]
        assert isinstance(sub_if, ast.If)
        e_depth, e_branches, e_catches = _measure_py_if(sub_if, base_depth, src_lines)
    else:
        e_depth, e_branches, e_catches = _walk_py_stmts(node.orelse, if_depth, src_lines)
    return max(max_depth, e_depth), branches + e_branches, b_catches + e_catches


def _measure_py_stmt(stmt: ast.stmt, cur_depth: int, src_lines: list[str]) -> tuple[int, int, list[int]]:
    if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        return cur_depth, 0, []
    if isinstance(stmt, ast.If):
        return _measure_py_if(stmt, cur_depth, src_lines)
    if isinstance(stmt, (ast.For, ast.AsyncFor, ast.While)):
        hdr = _count_py_expr_branches(stmt.test if isinstance(stmt, ast.While) else stmt.iter)
        d1, b1, c1 = _walk_py_stmts(stmt.body, cur_depth + 1, src_lines)
        d2, b2, c2 = _walk_py_stmts(stmt.orelse, cur_depth + 1, src_lines)
        return max(cur_depth + 1, d1, d2), 1 + hdr + b1 + b2, c1 + c2
    if isinstance(stmt, (ast.With, ast.AsyncWith)):
        hdr = sum(_count_py_expr_branches(item.context_expr) for item in stmt.items)
        d1, b1, c1 = _walk_py_stmts(stmt.body, cur_depth + 1, src_lines)
        return max(cur_depth + 1, d1), hdr + b1, c1
    if stmt.__class__.__name__ in ("Try", "TryStar"):
        return _measure_py_try(stmt, cur_depth, src_lines)
    if stmt.__class__.__name__ == "Match":
        return _measure_py_match(stmt, cur_depth, src_lines)
    return cur_depth, _count_py_expr_branches(stmt), []


def _measure_py_try(stmt: ast.stmt, cur_depth: int, src_lines: list[str]) -> tuple[int, int, list[int]]:
    next_d = cur_depth + 1
    max_d = next_d
    branches = 0
    catches: list[int] = []
    for block_name in ("body", "orelse", "finalbody"):
        d_sub, b_sub, c_sub = _walk_py_stmts(getattr(stmt, block_name, []), next_d, src_lines)
        max_d = max(max_d, d_sub)
        branches += b_sub
        catches.extend(c_sub)
    for handler in getattr(stmt, "handlers", []):
        branches += 1
        if _is_py_broad_empty_except(handler):
            catches.append(handler.lineno)
        d_h, b_h, c_h = _walk_py_stmts(handler.body, next_d, src_lines)
        max_d = max(max_d, d_h)
        branches += b_h
        catches.extend(c_h)
    return max_d, branches, catches


def _measure_py_match(stmt: ast.stmt, cur_depth: int, src_lines: list[str]) -> tuple[int, int, list[int]]:
    next_d = cur_depth + 1
    max_d = next_d
    branches = _count_py_expr_branches(getattr(stmt, "subject", None))
    catches: list[int] = []
    for case in getattr(stmt, "cases", []):
        branches += 1 + _count_py_expr_branches(getattr(case, "guard", None))
        d_c, b_c, c_c = _walk_py_stmts(getattr(case, "body", []), next_d, src_lines)
        max_d = max(max_d, d_c)
        branches += b_c
        catches.extend(c_c)
    return max_d, branches, catches


def _walk_py_stmts(
    stmts: list[ast.stmt], cur_depth: int, src_lines: list[str]
) -> tuple[int, int, list[int]]:
    max_d = cur_depth
    branches = 0
    catches: list[int] = []
    for stmt in stmts:
        d_s, b_s, c_s = _measure_py_stmt(stmt, cur_depth, src_lines)
        max_d = max(max_d, d_s)
        branches += b_s
        catches.extend(c_s)
    return max_d, branches, catches


def _py_node_end_line(node: ast.AST, fallback: int) -> int:
    end = getattr(node, "end_lineno", None)
    if isinstance(end, int):
        return end
    return max((getattr(sub, "lineno", fallback) for sub in ast.walk(node)), default=fallback)


def _iter_py_compound_blocks(stmt: ast.stmt) -> list[list[ast.stmt]]:
    if isinstance(stmt, (ast.If, ast.For, ast.AsyncFor, ast.While)):
        return [stmt.body, stmt.orelse]
    if isinstance(stmt, (ast.With, ast.AsyncWith)):
        return [stmt.body]
    if stmt.__class__.__name__ in ("Try", "TryStar"):
        blocks = [getattr(stmt, "body", [])]
        blocks.extend(h.body for h in getattr(stmt, "handlers", []))
        blocks.append(getattr(stmt, "orelse", []))
        blocks.append(getattr(stmt, "finalbody", []))
        return blocks
    if stmt.__class__.__name__ == "Match":
        return [getattr(c, "body", []) for c in getattr(stmt, "cases", [])]
    return []


def _collect_py_functions(
    stmts: list[ast.stmt],
    scope: tuple[str, ...],
    src_lines: list[str],
    *,
    in_class: bool,
) -> tuple[list[FuncMetric], list[int]]:
    funcs: list[FuncMetric] = []
    catches: list[int] = []
    for stmt in stmts:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            qual = ".".join((*scope, stmt.name))
            end_line = _py_node_end_line(stmt, stmt.lineno)
            params = _count_py_positional_params(stmt, in_class=in_class)
            depth, branches, fn_catches = _walk_py_stmts(stmt.body, 0, src_lines)
            catches.extend(fn_catches)
            funcs.append(
                FuncMetric(qual, stmt.lineno, end_line - stmt.lineno + 1, params, depth, branches, False)
            )
            sub_funcs, sub_catches = _collect_py_functions(
                stmt.body, (*scope, stmt.name), src_lines, in_class=False
            )
            funcs.extend(sub_funcs)
            catches.extend(sub_catches)
        elif isinstance(stmt, ast.ClassDef):
            _, _, cls_catches = _walk_py_stmts(stmt.body, 0, src_lines)
            catches.extend(cls_catches)
            sub_funcs, sub_catches = _collect_py_functions(
                stmt.body, (*scope, stmt.name), src_lines, in_class=True
            )
            funcs.extend(sub_funcs)
            catches.extend(sub_catches)
        else:
            for block in _iter_py_compound_blocks(stmt):
                sub_funcs, sub_catches = _collect_py_functions(
                    block, scope, src_lines, in_class=in_class
                )
                funcs.extend(sub_funcs)
                catches.extend(sub_catches)
    return funcs, catches


def _with_py_src_variants(targets: list[str], *, add_src: bool) -> list[str]:
    if not add_src:
        return targets
    out = list(targets)
    for item in targets:
        if item and not item.startswith("src/"):
            out.append(f"src/{item}")
    return out


def _resolve_py_imports(tree: ast.AST, rel_path: str, *, has_src_dir: bool = False) -> list[ImportRef]:
    parent_posix = posixpath.dirname(rel_path)
    dir_parts = [p for p in parent_posix.split("/") if p] if parent_posix else []
    imports: list[ImportRef] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                slash = alias.name.replace(".", "/")
                targets = _with_py_src_variants([slash, f"{slash}.py"], add_src=has_src_dir)
                imports.append(ImportRef(node.lineno, alias.name, targets))
        elif isinstance(node, ast.ImportFrom):
            imports.extend(_resolve_py_import_from(node, dir_parts, has_src_dir=has_src_dir))
    return imports


def _resolve_py_import_from(
    node: ast.ImportFrom, dir_parts: list[str], *, has_src_dir: bool = False
) -> list[ImportRef]:
    if node.level > 0:
        up = node.level - 1
        if up > len(dir_parts):
            prefix = [".."] * (up - len(dir_parts))
            base_parts = prefix + (node.module.split(".") if node.module else [])
        else:
            base_parts = dir_parts[: len(dir_parts) - up] + (node.module.split(".") if node.module else [])
    else:
        base_parts = node.module.split(".") if node.module else []

    results: list[ImportRef] = []
    for alias in node.names:
        full_parts = base_parts + ([] if alias.name == "*" else [alias.name])
        clean_parts = [p for p in full_parts if p not in ("", ".")]
        raw_mod = ".".join(p for p in clean_parts if p != "..") or (node.module or "")
        targets: list[str] = []
        if base_parts:
            b_slash = "/".join(base_parts)
            targets.extend([b_slash, f"{b_slash}.py"])
        if clean_parts:
            f_slash = "/".join(clean_parts)
            targets.extend([f_slash, f"{f_slash}.py"])
        targets = _with_py_src_variants(targets, add_src=(has_src_dir and node.level == 0))
        results.append(ImportRef(node.lineno, raw_mod, targets))
    return results


def _analyze_python_file(rel_path: str, text: str, *, has_src_dir: bool = False) -> FileAnalysis:
    text = text.lstrip("\ufeff")
    stripped, suppression_lines = _tokenize_python(text)
    src_lines = re.split(r"\r\n|\r|\n", text) if text else []
    if src_lines and src_lines[-1] == "":
        line_count = len(src_lines) - 1
    else:
        line_count = len(src_lines)
    try:
        tree = ast.parse(text, filename=rel_path)
    except SyntaxError as exc:
        err_line = int(exc.lineno or 1)
        return FileAnalysis(
            rel_path,
            "python",
            ".py",
            line_count,
            text,
            stripped,
            [],
            suppression_lines,
            [],
            [],
            [],
            [],
            (err_line, exc.msg or "invalid syntax"),
        )
    _, _, top_catches = _walk_py_stmts(tree.body, 0, src_lines)
    functions, nested_catches = _collect_py_functions(tree.body, (), src_lines, in_class=False)
    all_catches = sorted(set(top_catches + nested_catches))
    imports = _resolve_py_imports(tree, rel_path, has_src_dir=has_src_dir)
    return FileAnalysis(
        rel_path, "python", ".py", line_count, text, stripped, [], suppression_lines, all_catches, [], imports, functions
    )


# ---------------------------------------------------------------------------
# Single-Pass Polyglot Lexer (TS/TSX/JS, Go, Rust)
# ---------------------------------------------------------------------------

def _scan_line_comment(text: str, start: int, out: list[str]) -> tuple[int, str]:
    n = len(text)
    i = start
    while i < n and text[i] != "\n":
        out.append(" ")
        i += 1
    return i, text[start:i]


def _scan_block_comment(
    text: str, start: int, out: list[str], *, allow_nested: bool = False
) -> tuple[int, str, bool]:
    n = len(text)
    out.extend([" ", " "])
    i = start + 2
    depth = 1
    while i < n:
        two = text[i : i + 2]
        if allow_nested and two == "/*":
            depth += 1
            out.extend([" ", " "])
            i += 2
            continue
        if two == "*/":
            depth -= 1
            out.extend([" ", " "])
            i += 2
            if depth == 0:
                return i, text[start:i], True
            continue
        out.append("\n" if text[i] == "\n" else " ")
        i += 1
    return i, text[start:i], False


def _scan_string_escape(text: str, slash_idx: int, out: list[str], val_chars: list[str]) -> int:
    n = len(text)
    out.append(" ")
    i = slash_idx + 1
    if i >= n:
        return i
    if text[i] == "\r" and i + 1 < n and text[i + 1] == "\n":
        out.extend([" ", "\n"])
        return i + 2
    if text[i] == "\n":
        out.append("\n")
        return i + 1
    out.append(" ")
    val_chars.append(text[i])
    return i + 1


def _scan_quoted_string(
    text: str, start: int, out: list[str], *, stop_at_newline: bool
) -> tuple[int, str, bool]:
    quote = text[start]
    n = len(text)
    out.append(quote)
    i = start + 1
    val_chars: list[str] = []
    while i < n:
        ch = text[i]
        if ch == "\\":
            i = _scan_string_escape(text, i, out, val_chars)
            continue
        if ch == quote:
            out.append(quote)
            return i + 1, "".join(val_chars), True
        if stop_at_newline and ch in ("\n", "\r"):
            return i, "".join(val_chars), False
        out.append("\n" if ch == "\n" else " ")
        val_chars.append(ch)
        i += 1
    return i, "".join(val_chars), False


def _scan_go_raw_string(text: str, start: int, out: list[str]) -> tuple[int, str, bool]:
    n = len(text)
    out.append("`")
    i = start + 1
    while i < n:
        if text[i] == "`":
            out.append("`")
            return i + 1, text[start + 1 : i], True
        out.append("\n" if text[i] == "\n" else " ")
        i += 1
    return i, text[start + 1 : i], False


def _scan_js_template_segment(
    text: str,
    start: int,
    out: list[str],
    *,
    is_open: bool,
    brace_modes: list[str],
    strings: dict[int, str],
) -> tuple[int, bool]:
    n = len(text)
    q_pos = start
    out.append("`" if is_open else ")")
    i = start + 1
    val_chars: list[str] = []
    while i < n:
        ch = text[i]
        if ch == "\\":
            i = _scan_string_escape(text, i, out, val_chars)
            continue
        if ch == "`":
            out.append("`")
            if is_open:
                strings[q_pos] = "".join(val_chars)
            return i + 1, True
        if ch == "$" and i + 1 < n and text[i + 1] == "{":
            out.extend(["(", " "])
            brace_modes.append("tpl_expr")
            return i + 2, True
        out.append("\n" if ch == "\n" else " ")
        val_chars.append(ch)
        i += 1
    return i, False


def _rust_escaped_char_end(text: str, start: int) -> int:
    n = len(text)
    if start + 3 >= n or text[start + 2] in ("\n", "\r"):
        return -1
    esc = text[start + 2]
    if esc == "x":
        close_idx = start + 5
        if close_idx < n and "\n" not in text[start + 2 : close_idx] and text[close_idx] == "'":
            return close_idx
        return -1
    if esc == "u" and text[start + 3] == "{":
        brace_end = text.find("}", start + 4, min(n, start + 14))
        if brace_end != -1 and "\n" not in text[start + 4 : brace_end] and brace_end + 1 < n and text[brace_end + 1] == "'":
            return brace_end + 1
        return -1
    return (start + 3) if text[start + 3] == "'" else -1


def _scan_rust_tick(text: str, start: int, out: list[str]) -> int:
    n = len(text)
    if start + 2 < n and text[start + 1] not in ("\\", "'", "\n", "\r") and text[start + 2] == "'":
        out.extend(["'", " ", "'"])
        return start + 3
    if start + 1 < n and text[start + 1] == "\\":
        close_idx = _rust_escaped_char_end(text, start)
        if close_idx != -1:
            out.append("'")
            out.extend([" "] * (close_idx - start - 1))
            out.append("'")
            return close_idx + 1
    out.append("'")
    return start + 1


def _try_scan_rust_raw_string(
    text: str, start: int, out: list[str], strings: dict[int, str]
) -> tuple[int, bool] | None:
    if start > 0 and (text[start - 1].isalnum() or text[start - 1] == "_"):
        return None
    n = len(text)
    two = text[start : start + 2]
    if two in ('b"', 'c"'):
        out.append(" ")
        q_pos = start + 1
        nxt, val, closed = _scan_quoted_string(text, start + 1, out, stop_at_newline=False)
        strings[q_pos] = val
        return nxt, closed
    if two == "b'":
        out.append(" ")
        return _scan_rust_tick(text, start + 1, out), True
    if two in ("br", "cr"):
        idx = start + 2
    elif text[start] == "r":
        idx = start + 1
    else:
        return None

    hashes = 0
    while idx < n and text[idx] == "#":
        hashes += 1
        idx += 1
    if idx >= n or text[idx] != '"':
        return None
    out.append(" " * (idx - start))
    quote_pos = idx
    out.append('"')
    closer = '"' + ("#" * hashes)
    end_pos = text.find(closer, idx + 1)
    limit = n if end_pos == -1 else end_pos
    for k in range(idx + 1, limit):
        out.append("\n" if text[k] == "\n" else " ")
    strings[quote_pos] = text[idx + 1 : limit]
    if end_pos == -1:
        return n, False
    out.append('"' + (" " * hashes))
    return end_pos + len(closer), True


def _try_scan_rust_special(
    text: str, start: int, out: list[str], strings: dict[int, str]
) -> tuple[int, bool] | None:
    if text[start] == "'":
        return _scan_rust_tick(text, start, out), True
    return _try_scan_rust_raw_string(text, start, out, strings)


def _is_js_value_token(prev_tok: str) -> bool:
    if not prev_tok:
        return False
    if len(prev_tok) > 1 and prev_tok[0] == "." and prev_tok[1] != ".":
        return True
    if prev_tok in ("lit", "num", ")", "]", "post_bang", "++", "--"):
        return True
    first = prev_tok[0]
    if first.isalpha() or first in ("_", "$"):
        return prev_tok not in JS_NON_VALUE_KEYWORDS
    return False


def _can_start_js_regex(prev_tok: str) -> bool:
    if not prev_tok:
        return True
    return prev_tok in JS_REGEX_PRE_PUNCT or prev_tok in JS_REGEX_PRE_KEYWORDS


def _try_scan_js_regex(text: str, start: int, out: list[str], prev_tok: str) -> int | None:
    if not _can_start_js_regex(prev_tok):
        return None
    n = len(text)
    i = start + 1
    in_class = False
    while i < n and text[i] not in ("\n", "\r"):
        ch = text[i]
        if ch == "\\":
            if i + 1 >= n or text[i + 1] in ("\n", "\r"):
                return None
            i += 2
            continue
        if ch == "[":
            in_class = True
        elif ch == "]":
            in_class = False
        elif ch == "/" and not in_class:
            end = i + 1
            while end < n and text[end].isalpha():
                end += 1
            out.append(" " * (end - start))
            return end
        i += 1
    return None


def _skip_head_lit_or_comment(text: str, idx: int) -> tuple[int, bool]:
    n = len(text)
    two = text[idx : idx + 2]
    if two == "//":
        nl = text.find("\n", idx + 2)
        return (n if nl == -1 else nl + 1), False
    if two == "/*":
        end = text.find("*/", idx + 2)
        return (n if end == -1 else end + 2), False
    ch = text[idx]
    if ch not in ('"', "'", "`"):
        return idx, False
    i = idx + 1
    while i < n:
        if text[i] == "\\":
            i += 2
            continue
        if text[i] == ch:
            return i + 1, True
        if ch != "`" and text[i] == "\n":
            return i, True
        i += 1
    return n, True


def _scan_jsx_open_head(text: str, pos: int) -> tuple[int, bool, bool]:
    n = len(text)
    i = pos
    angle = 0
    groups = 0
    last_non_ws = ""
    while i < n:
        jumped, was_quote = _skip_head_lit_or_comment(text, i)
        if jumped > i:
            if was_quote:
                last_non_ws = "q"
            i = jumped
            continue
        ch = text[i]
        if groups == 0 and text[i : i + 2] == "=>":
            last_non_ws = ">"
            i += 2
            continue
        if ch in ("{", "(", "["):
            groups += 1
        elif ch in ("}", ")", "]"):
            if groups == 0:
                return -1, False, True
            groups -= 1
        elif groups == 0:
            if ch == "<":
                angle += 1
            elif ch == ">":
                if angle == 0:
                    return i, (last_non_ws == "/"), False
                angle -= 1
            elif angle == 0 and ch in (",", ";"):
                return -1, False, True
        if not ch.isspace():
            last_non_ws = ch
        i += 1
    return -1, False, True


def _has_jsx_closing_tag(text: str, tag_name: str, after_idx: int) -> bool:
    needle = f"</{tag_name}"
    pos = text.find(needle, after_idx)
    while pos != -1:
        end = pos + len(needle)
        if end < len(text) and (text[end] == ">" or text[end].isspace()):
            return True
        pos = text.find(needle, pos + 1)
    if "</" not in text[after_idx:]:
        return False
    pat = re.compile(r"</\s*" + re.escape(tag_name) + r"(?=[\s>])")
    return pat.search(text, after_idx) is not None


def _is_bare_ts_generic_arrow(text: str, after_gt: int) -> bool:
    p_open = _skip_ws(text, after_gt)
    if p_open >= len(text) or text[p_open] != "(":
        return False
    p_close = _find_matching_delim(text, p_open, "(", ")")
    if p_close == -1:
        return False
    nxt = _skip_ws(text, p_close + 1)
    if text[nxt : nxt + 2] == "=>":
        return True
    if nxt < len(text) and text[nxt] == ":":
        after_ret = _skip_ts_return_type(text, nxt + 1, expect_arrow=True)
        return after_ret is not None and text[after_ret : after_ret + 2] == "=>"
    return False


def _looks_like_jsx_open_tag(text: str, lt_idx: int, prev_tok: str) -> bool:
    if prev_tok not in JSX_OPEN_PRE_TOKENS:
        return False
    n = len(text)
    if lt_idx + 1 >= n:
        return False
    if text[lt_idx + 1] == ">":
        return True
    m_tag = JSX_TAG_NAME_RE.match(text, lt_idx + 1)
    if not m_tag:
        return False
    tag_name = m_tag.group(0)
    pos = m_tag.end()
    if pos >= n or (not text[pos].isspace() and text[pos] not in (">", "/", "<")):
        return False
    ws_after = _skip_ws(text, pos)
    if text[ws_after : ws_after + 1] == "=" and text[ws_after : ws_after + 2] != "=>":
        return False
    if text.startswith("extends", ws_after) and (
        ws_after + 7 < n and (text[ws_after + 7].isspace() or text[ws_after + 7] in ("<", "{", "(", "["))
    ):
        return False
    gt_idx, is_self_closing, invalid = _scan_jsx_open_head(text, pos)
    if invalid or gt_idx == -1:
        return False
    if is_self_closing:
        return True
    if not text[pos:gt_idx].strip() and _is_bare_ts_generic_arrow(text, gt_idx + 1):
        return False
    return _has_jsx_closing_tag(text, tag_name, gt_idx + 1)


def _step_jsx_children(
    text: str,
    idx: int,
    out: list[str],
    jsx_stack: list[list[Any]],
    brace_modes: list[str],
) -> tuple[int, str]:
    ch = text[idx]
    if ch == "{":
        out.append("{")
        jsx_stack.append(["jsx_expr"])
        brace_modes.append("jsx_expr")
        return idx + 1, "{"
    if ch == "<" and idx + 1 < len(text):
        nxt_ch = text[idx + 1]
        if nxt_ch == "/":
            out.extend(["<", "/"])
            jsx_stack.append(["tag_close"])
            return idx + 2, "</"
        if nxt_ch == ">" or nxt_ch.isalpha() or nxt_ch in ("_", "$"):
            out.append("<")
            jsx_stack.append(["tag_open", 0])
            return idx + 1, "<"
    if ch == "\n":
        out.append("\n")
        return idx + 1, ""
    m_txt = JSX_TEXT_RUN_RE.match(text, idx)
    end = m_txt.end() if m_txt else idx + 1
    out.append(" " * (end - idx))
    return end, ""


def _step_jsx_tag_head(
    text: str,
    idx: int,
    out: list[str],
    prev_tok: str,
    jsx_stack: list[list[Any]],
    *,
    brace_modes: list[str],
) -> tuple[int, str] | None:
    ch = text[idx]
    mode = jsx_stack[-1][0]
    if mode == "tag_close":
        if ch == ">":
            out.append(">")
            jsx_stack.pop()
            if jsx_stack and jsx_stack[-1][0] == "children":
                jsx_stack.pop()
            return idx + 1, "lit"
        return None
    if text[idx : idx + 2] == "=>":
        out.append("=>")
        return idx + 2, "=>"
    if ch == "{":
        out.append("{")
        jsx_stack.append(["jsx_expr"])
        brace_modes.append("jsx_expr")
        return idx + 1, "{"
    if ch == "<":
        jsx_stack[-1][1] += 1
        out.append("<")
        return idx + 1, "<"
    if ch == "/":
        out.append("/")
        return idx + 1, "/"
    if ch == ">":
        out.append(">")
        if jsx_stack[-1][1] > 0:
            jsx_stack[-1][1] -= 1
            return idx + 1, ">"
        if prev_tok == "/":
            jsx_stack.pop()
        else:
            jsx_stack[-1] = ["children"]
        return idx + 1, "lit"
    return None


JS_TWO_CHAR_TOKENS = {
    "=>", "++", "--", "?.", "??", "&&", "||", "==", "!=", "<=", ">=",
    "+=", "-=", "*=", "%=", "&=", "|=", "^=", "<<", ">>",
}
LEX_WS_RUN_RE = re.compile(r"[ \t\r\n]+")
LEX_IDENT_RUN_RE = re.compile(r"[A-Za-z_$][A-Za-z0-9_$]*")
LEX_NUM_RUN_RE = re.compile(r"[0-9][A-Za-z0-9._]*")


def _step_js_punct_or_num(
    text: str, idx: int, out: list[str], prev_tok: str, ctrl_parens: list[bool]
) -> tuple[int, str] | None:
    ch = text[idx]
    if ch.isdigit():
        m_num = LEX_NUM_RUN_RE.match(text, idx)
        end = m_num.end() if m_num else idx + 1
        out.append(text[idx:end])
        return end, "num"
    if text[idx : idx + 3] == "...":
        out.append("...")
        return idx + 3, "..."
    two = text[idx : idx + 2]
    if two in JS_TWO_CHAR_TOKENS:
        out.append(two)
        return idx + 2, two
    if ch == "(":
        ctrl_parens.append(prev_tok in ("if", "while", "for", "with"))
        out.append("(")
        return idx + 1, "("
    if ch == ")":
        is_ctrl = ctrl_parens.pop() if ctrl_parens else False
        out.append(")")
        return idx + 1, (")_ctrl" if is_ctrl else ")")
    if ch == "!":
        out.append("!")
        return idx + 1, ("post_bang" if _is_js_value_token(prev_tok) else "!")
    return None


class _JsLexState:
    def __init__(
        self,
        out: list[str],
        strings: dict[int, str],
        newlines: list[int],
        *,
        is_jsx: bool,
    ) -> None:
        self.out = out
        self.strings = strings
        self.newlines = newlines
        self.is_jsx = is_jsx
        self.brace_modes: list[str] = []
        self.jsx_stack: list[list[Any]] = []
        self.ctrl_parens: list[bool] = []
        self.lex_err: tuple[int, str] | None = None

    def record_err(self, offset: int) -> None:
        if self.lex_err is None:
            self.lex_err = (_offset_to_line(self.newlines, offset), "Unbalanced braces or unclosed literal")

    def step_brace_or_template(self, text: str, idx: int) -> tuple[int, str] | None:
        ch = text[idx]
        if ch == "`":
            nxt, ok = _scan_js_template_segment(
                text, idx, self.out, is_open=True, brace_modes=self.brace_modes, strings=self.strings
            )
            if not ok:
                self.record_err(idx)
            return nxt, "lit"
        if ch == "{":
            self.brace_modes.append("js_brace")
            self.out.append("{")
            return idx + 1, "{"
        if ch == "}":
            if not self.brace_modes:
                self.record_err(idx)
                self.out.append("}")
                return idx + 1, "}"
            mode = self.brace_modes.pop()
            if mode == "tpl_expr":
                nxt, ok = _scan_js_template_segment(
                    text, idx, self.out, is_open=False, brace_modes=self.brace_modes, strings=self.strings
                )
                if not ok:
                    self.record_err(idx)
                return nxt, "lit"
            if mode == "jsx_expr" and self.jsx_stack and self.jsx_stack[-1][0] == "jsx_expr":
                self.jsx_stack.pop()
            self.out.append("}")
            return idx + 1, "}"
        return None

    def step_js(self, text: str, idx: int, prev_tok: str) -> tuple[int, str] | None:
        if self.jsx_stack and self.jsx_stack[-1][0] in ("tag_open", "tag_close"):
            head_step = _step_jsx_tag_head(
                text, idx, self.out, prev_tok, self.jsx_stack, brace_modes=self.brace_modes
            )
            if head_step is not None:
                return head_step
        else:
            ch = text[idx]
            if self.is_jsx and ch == "<" and _looks_like_jsx_open_tag(text, idx, prev_tok):
                self.out.append("<")
                self.jsx_stack.append(["tag_open", 0])
                return idx + 1, "<"
            bt = self.step_brace_or_template(text, idx)
            if bt is not None:
                return bt
            if ch == "/":
                rx_next = _try_scan_js_regex(text, idx, self.out, prev_tok)
                if rx_next is not None:
                    return rx_next, "lit"
                if text[idx : idx + 2] == "/=":
                    self.out.append("/=")
                    return idx + 2, "/="
        return _step_js_punct_or_num(text, idx, self.out, prev_tok, self.ctrl_parens)


def _try_scan_c_comment(
    text: str,
    idx: int,
    out: list[str],
    newlines: list[int],
    comments: list[tuple[int, str]],
    *,
    allow_nested: bool,
) -> tuple[int, bool] | None:
    two = text[idx : idx + 2]
    if two == "//":
        line_no = _offset_to_line(newlines, idx)
        nxt, c_txt = _scan_line_comment(text, idx, out)
        comments.append((line_no, c_txt))
        return nxt, True
    if two == "/*":
        line_no = _offset_to_line(newlines, idx)
        nxt, c_txt, closed = _scan_block_comment(text, idx, out, allow_nested=allow_nested)
        comments.append((line_no, c_txt))
        return nxt, closed
    return None


def _lex_c_family_full(
    text: str, lang: str, ext: str
) -> tuple[str, list[tuple[int, str]], dict[int, str], tuple[int, str] | None]:
    out: list[str] = []
    comments: list[tuple[int, str]] = []
    strings: dict[int, str] = {}
    newlines = _build_newline_offsets(text)
    is_js = lang in ("typescript", "javascript")
    js_state = _JsLexState(out, strings, newlines, is_jsx=(ext in (".tsx", ".jsx")))
    prev_tok = ""
    i = 0
    n = len(text)

    while i < n:
        if is_js and js_state.jsx_stack and js_state.jsx_stack[-1][0] == "children":
            i, nxt_tok = _step_jsx_children(text, i, out, js_state.jsx_stack, js_state.brace_modes)
            if nxt_tok:
                prev_tok = nxt_tok
            continue
        m_ws = LEX_WS_RUN_RE.match(text, i)
        if m_ws:
            out.append(m_ws.group(0))
            i = m_ws.end()
            continue
        c_step = _try_scan_c_comment(text, i, out, newlines, comments, allow_nested=(lang == "rust"))
        if c_step is not None:
            if not c_step[1]:
                js_state.record_err(i)
            i = c_step[0]
            continue
        if lang == "rust":
            rs_step = _try_scan_rust_special(text, i, out, strings)
            if rs_step is not None:
                if not rs_step[1]:
                    js_state.record_err(i)
                i, prev_tok = rs_step[0], "lit"
                continue
        ch = text[i]
        if ch in ('"', "'"):
            q_pos = i
            i, val, closed = _scan_quoted_string(text, i, out, stop_at_newline=is_js)
            if not closed:
                js_state.record_err(q_pos)
            strings[q_pos] = val
            prev_tok = "lit"
            continue
        if ch == "`" and lang == "go":
            q_pos = i
            i, val, closed = _scan_go_raw_string(text, i, out)
            if not closed:
                js_state.record_err(q_pos)
            strings[q_pos] = val
            prev_tok = "lit"
            continue
        if is_js:
            js_step = js_state.step_js(text, i, prev_tok)
            if js_step is not None:
                i, prev_tok = js_step
                continue
        if ch.isalpha() or ch in ("_", "$"):
            m_id = LEX_IDENT_RUN_RE.match(text, i)
            end = m_id.end() if m_id else i + 1
            ident = text[i:end]
            out.append(ident)
            prev_tok = f".{ident}" if (is_js and prev_tok in (".", "?.")) else ident
            i = end
            continue
        out.append(ch)
        prev_tok = ch
        i += 1

    if "tpl_expr" in js_state.brace_modes:
        js_state.record_err(max(0, n - 1))
    return "".join(out), comments, strings, js_state.lex_err


def lex_c_family(
    text: str, lang: str, ext: str
) -> tuple[str, list[tuple[int, str]], dict[int, str]]:
    stripped, comments, strings, _ = _lex_c_family_full(text, lang, ext)
    return stripped, comments, strings


# ---------------------------------------------------------------------------
# Polyglot Import, Anti-Bypass & Function Complexity Analyzers
# ---------------------------------------------------------------------------

def _find_matching_delim(code: str, open_idx: int, open_ch: str, close_ch: str) -> int:
    depth = 0
    for idx in range(open_idx, len(code)):
        ch = code[idx]
        if ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
            if depth == 0:
                return idx
    return -1


def _skip_angle_generics(code: str, idx: int) -> int:
    n = len(code)
    i = _skip_ws(code, idx)
    if i >= n or code[i] != "<":
        return idx
    angle = 0
    brace = 0
    paren = 0
    bracket = 0
    while i < n:
        if code[i : i + 2] in ("=>", "->"):
            i += 2
            continue
        ch = code[i]
        if ch == "{":
            brace += 1
        elif ch == "}":
            brace = max(0, brace - 1)
        elif ch == "(":
            paren += 1
        elif ch == ")":
            if paren == 0:
                return idx
            paren -= 1
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif ch == "<":
            angle += 1
        elif ch == ">":
            angle -= 1
            if angle == 0 and brace == 0 and paren == 0 and bracket == 0:
                return i + 1
        elif ch == ";" and brace == 0 and paren == 0 and bracket == 0:
            return idx
        i += 1
    return idx


def _with_extless_variants(norm_target: str) -> list[str]:
    clean = _norm_rel_path(norm_target)
    root_stripped, ext = posixpath.splitext(clean)
    if ext in LANG_BY_EXT:
        return [clean, root_stripped]
    return [clean]


def _resolve_js_spec(
    rel_path: str, spec: str, alias_map: list[tuple[str, list[str]]]
) -> list[str]:
    if spec.startswith(("./", "../")):
        base_dir = posixpath.dirname(rel_path)
        joined = posixpath.normpath(posixpath.join(base_dir, spec)) if base_dir else posixpath.normpath(spec)
        return _with_extless_variants(joined)

    resolved: list[str] = []
    for prefix, target_templates in alias_map:
        if prefix.endswith("*") and spec.startswith(prefix[:-1]):
            wildcard_rest = spec[len(prefix) - 1 :]
            for tmpl in target_templates:
                mapped = tmpl[:-1] + wildcard_rest if tmpl.endswith("*") else tmpl
                resolved.extend(_with_extless_variants(posixpath.normpath(mapped)))
        elif spec == prefix:
            for tmpl in target_templates:
                resolved.extend(_with_extless_variants(posixpath.normpath(tmpl)))

    if not resolved and spec.startswith("@/"):
        rest = spec[2:]
        resolved.extend(_with_extless_variants(f"src/{rest}"))
        resolved.extend(_with_extless_variants(rest))
    return resolved


def _extract_ts_imports(
    rel_path: str,
    stripped: str,
    strings: dict[int, str],
    newlines: list[int],
    *,
    alias_map: list[tuple[str, list[str]]] | None = None,
) -> list[ImportRef]:
    aliases = alias_map or []
    seen_offsets: set[int] = set()
    imports: list[ImportRef] = []
    for regex in (TS_IMPORT_FROM_RE, TS_EXPORT_FROM_RE, TS_SIDE_IMPORT_RE, TS_DYN_IMPORT_RE):
        for match in regex.finditer(stripped):
            q_off = match.start(1)
            if q_off in seen_offsets or q_off not in strings:
                continue
            seen_offsets.add(q_off)
            spec = strings[q_off]
            line_no = _offset_to_line(newlines, match.start())
            imports.append(ImportRef(line_no, spec, _resolve_js_spec(rel_path, spec, aliases)))
    return sorted(imports, key=lambda item: item.line)


def _extract_go_imports(
    stripped: str, strings: dict[int, str], newlines: list[int], go_module: str
) -> list[ImportRef]:
    seen_offsets: set[int] = set()
    imports: list[ImportRef] = []
    for block in GO_IMPORT_BLOCK_RE.finditer(stripped):
        b_start = block.start(1)
        for q_match in GO_BLOCK_SPEC_RE.finditer(block.group(1)):
            q_off = b_start + q_match.start(1)
            if q_off in strings and q_off not in seen_offsets:
                seen_offsets.add(q_off)
                spec = strings[q_off]
                imports.append(ImportRef(_offset_to_line(newlines, q_off), spec, _go_targets(spec, go_module)))
    for single in GO_IMPORT_SINGLE_RE.finditer(stripped):
        q_off = single.start(1)
        if q_off in strings and q_off not in seen_offsets:
            seen_offsets.add(q_off)
            spec = strings[q_off]
            imports.append(ImportRef(_offset_to_line(newlines, single.start()), spec, _go_targets(spec, go_module)))
    return sorted(imports, key=lambda item: item.line)


def _go_targets(spec: str, go_module: str) -> list[str]:
    if go_module and spec.startswith(go_module + "/"):
        sub = spec[len(go_module) + 1 :]
        return [sub, spec]
    return []


def _expand_rust_use_expr(expr: str) -> list[str]:
    cleaned = " ".join(expr.strip().split())
    brace_open = cleaned.find("{")
    if brace_open == -1:
        return [cleaned.split(" as ")[0].strip()]
    brace_close = _find_matching_delim(cleaned, brace_open, "{", "}")
    if brace_close == -1:
        return [cleaned.split(" as ")[0].strip()]
    prefix = cleaned[:brace_open].strip()
    inner = cleaned[brace_open + 1 : brace_close]
    items: list[str] = []
    depth = 0
    seg = 0
    for idx, ch in enumerate(inner):
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
        elif ch == "," and depth == 0:
            part = inner[seg:idx].strip()
            if part:
                items.extend(_expand_rust_use_expr(f"{prefix}{part}" if part != "self" else prefix.rstrip(":")))
            seg = idx + 1
    tail = inner[seg:].strip()
    if tail:
        items.extend(_expand_rust_use_expr(f"{prefix}{tail}" if tail != "self" else prefix.rstrip(":")))
    return items


def _extract_rust_imports(rel_path: str, stripped: str, newlines: list[int]) -> list[ImportRef]:
    parent_dir = posixpath.dirname(rel_path)
    imports: list[ImportRef] = []
    for match in RUST_USE_RE.finditer(stripped):
        line_no = _offset_to_line(newlines, match.start())
        for use_path in _expand_rust_use_expr(match.group(1)):
            raw = use_path.lstrip(":")
            targets: list[str] = []
            if raw.startswith("crate::"):
                rest = raw[len("crate::") :].replace("::", "/")
                targets.extend([f"src/{rest}", rest])
            elif raw.startswith("self::"):
                rest = raw[len("self::") :].replace("::", "/")
                joined = posixpath.normpath(posixpath.join(parent_dir, rest)) if parent_dir else rest
                targets.append(joined)
            elif raw.startswith("super::"):
                segs = raw.split("::")
                up = 0
                while up < len(segs) and segs[up] == "super":
                    up += 1
                rel_up = "/".join([".."] * up + segs[up:])
                joined = posixpath.normpath(posixpath.join(parent_dir, rel_up)) if parent_dir else rel_up
                targets.append(joined)
            imports.append(ImportRef(line_no, raw, targets))
    return imports


def _detect_empty_js_catches(raw_text: str, stripped: str, newlines: list[int]) -> list[int]:
    lines: list[int] = []
    n = len(stripped)
    for match in JS_CATCH_RE.finditer(stripped):
        idx = match.end()
        while idx < n and stripped[idx].isspace():
            idx += 1
        if idx < n and stripped[idx] == "(":
            close_p = _find_matching_delim(stripped, idx, "(", ")")
            if close_p == -1:
                continue
            idx = close_p + 1
            while idx < n and stripped[idx].isspace():
                idx += 1
        if idx >= n or stripped[idx] != "{":
            continue
        close_b = _find_matching_delim(stripped, idx, "{", "}")
        if close_b == -1:
            continue
        if stripped[idx + 1 : close_b].strip():
            continue
        raw_inner = raw_text[idx + 1 : close_b].strip()
        comment_letters = re.sub(r"[/\*\s]+", "", raw_inner)
        if not comment_letters:
            lines.append(_offset_to_line(newlines, match.start()))
    return lines


def _split_top_level_commas(params_src: str) -> list[str]:
    parts: list[str] = []
    paren = 0
    brace = 0
    bracket = 0
    angle = 0
    seg_start = 0
    i = 0
    n = len(params_src)
    while i < n:
        two = params_src[i : i + 2]
        if two in ("=>", "->", "<=", ">=", "<<", ">>"):
            i += 2
            continue
        ch = params_src[i]
        if ch == "(":
            paren += 1
        elif ch == ")":
            paren = max(0, paren - 1)
        elif ch == "{":
            brace += 1
        elif ch == "}":
            brace = max(0, brace - 1)
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif ch == "<":
            angle += 1
        elif ch == ">":
            angle = max(0, angle - 1)
        elif ch == "," and paren == 0 and brace == 0 and bracket == 0 and angle == 0:
            parts.append(params_src[seg_start:i].strip())
            seg_start = i + 1
        i += 1
    tail = params_src[seg_start:].strip()
    if tail:
        parts.append(tail)
    return [p for p in parts if p]


def _count_delimited_params(params_src: str, lang: str) -> int:
    items = _split_top_level_commas(params_src)
    if not items:
        return 0
    if lang == "rust" and RUST_SELF_PARAM_RE.match(items[0]):
        items = items[1:]
    elif lang == "typescript" and TS_THIS_PARAM_RE.match(items[0]):
        items = items[1:]
    return len(items)


def _skip_ws(code: str, idx: int) -> int:
    n = len(code)
    while idx < n and code[idx].isspace():
        idx += 1
    return idx


def _has_another_top_level_arrow(code: str, start: int) -> bool:
    n = len(code)
    i = start
    depths = {"<": 0, "(": 0, "[": 0, "{": 0}
    closers = {">": "<", ")": "(", "]": "[", "}": "{"}
    prev_ch = ""
    while i < n:
        if code[i : i + 2] == "=>":
            if all(v == 0 for v in depths.values()):
                return True
            i += 2
            continue
        ch = code[i]
        if ch in depths:
            if ch == "{" and all(v == 0 for v in depths.values()) and prev_ch not in (":", "|", "&", "?", "="):
                return False
            depths[ch] += 1
        elif ch in closers:
            k = closers[ch]
            if depths[k] == 0 and k != "<":
                return False
            depths[k] = max(0, depths[k] - 1)
        elif ch in (";", "\n") and all(v == 0 for v in depths.values()):
            return False
        if not ch.isspace():
            prev_ch = ch
        i += 1
    return False


def _skip_ts_return_type(code: str, after_colon: int, *, expect_arrow: bool) -> int | None:
    n = len(code)
    i = after_colon
    depths = {"<": 0, "(": 0, "[": 0}
    closers = {">": "<", ")": "(", "]": "["}
    prev_sig = ":"
    while i < n:
        at_zero = depths["<"] == 0 and depths["("] == 0 and depths["["] == 0
        if code[i : i + 2] == "=>":
            if expect_arrow and at_zero:
                if prev_sig == ")" and _has_another_top_level_arrow(code, i + 2):
                    prev_sig = ">"
                    i += 2
                    continue
                return i
            i += 2
            continue
        ch = code[i]
        if ch in depths:
            depths[ch] += 1
            prev_sig = ch
        elif ch in closers:
            open_k = closers[ch]
            if open_k == "(" and depths["("] == 0:
                return None
            depths[open_k] = max(0, depths[open_k] - 1)
            prev_sig = ch
        elif at_zero and ch == ";":
            return None
        elif at_zero and ch == "{":
            if prev_sig in (":", "|", "&", "?"):
                close_b = _find_matching_delim(code, i, "{", "}")
                if close_b == -1:
                    return None
                prev_sig = "}"
                i = close_b + 1
                continue
            return i
        elif not ch.isspace():
            prev_sig = ch
        i += 1
    return i


def _scan_jsx_tag_close(code: str, lt_idx: int) -> tuple[int, int]:
    n = len(code)
    is_closing = lt_idx + 1 < n and code[lt_idx + 1] == "/"
    i = lt_idx + (2 if is_closing else 1)
    brace = 0
    while i < n:
        ch = code[i]
        if ch == "{":
            brace += 1
        elif ch == "}":
            brace = max(0, brace - 1)
        elif ch == ">" and brace == 0:
            if is_closing:
                return i, -1
            prev_non_ws = i - 1
            while prev_non_ws > lt_idx and code[prev_non_ws].isspace():
                prev_non_ws -= 1
            return i, (0 if code[prev_non_ws] == "/" else 1)
        i += 1
    return -1, 0


def _find_matching_jsx_end(code: str, start_lt: int) -> int:
    n = len(code)
    if start_lt + 1 >= n or not (code[start_lt + 1].isalpha() or code[start_lt + 1] in (">", "_", "$")):
        return -1
    tag_depth = 0
    brace = 0
    i = start_lt
    while i < n:
        ch = code[i]
        if ch == "{":
            brace += 1
        elif ch == "}":
            brace = max(0, brace - 1)
        elif ch == "<" and brace == 0:
            gt_idx, delta = _scan_jsx_tag_close(code, i)
            if gt_idx == -1:
                return -1
            tag_depth += delta
            if tag_depth <= 0:
                return gt_idx
            i = gt_idx + 1
            continue
        i += 1
    return -1


_DELIM_DELTAS = {"(": (1, 0, 0), ")": (-1, 0, 0), "[": (0, 1, 0), "]": (0, -1, 0), "{": (0, 0, 1), "}": (0, 0, -1)}


def _is_concise_asi_continue(code: str, nl_idx: int, prev_tok: str) -> bool:
    if prev_tok in JS_CONTINUATION_PRE_TOKENS:
        return True
    nxt = _skip_ws(code, nl_idx + 1)
    if nxt >= len(code):
        return False
    if code[nxt : nxt + 2] in ("?.", "??", "&&", "||", "==", "!=", "<=", ">=", "<<", ">>", "=>"):
        return True
    if code[nxt] in (".", "?", ":", "|", "&", "^", "*", "%"):
        return True
    if code[nxt] in ("+", "-") and code[nxt : nxt + 2] not in ("++", "--"):
        return True
    return code.startswith(("instanceof ", "in ", "as ", "satisfies "), nxt)


def _step_concise_expr_token(code: str, idx: int) -> tuple[int, int, str, tuple[int, int, int]]:
    three = code[idx : idx + 3]
    if three in ("===", "!==", ">>>", "..."):
        return idx + 3, idx + 2, three, (0, 0, 0)
    two = code[idx : idx + 2]
    if two in JS_TWO_CHAR_TOKENS or two == "/=":
        return idx + 2, idx + 1, two, (0, 0, 0)
    ch = code[idx]
    if ch in _DELIM_DELTAS:
        return idx + 1, idx, ch, _DELIM_DELTAS[ch]
    if ch.isalpha() or ch in ("_", "$"):
        m_id = LEX_IDENT_RUN_RE.match(code, idx)
        end = m_id.end() if m_id else idx + 1
        return end, end - 1, code[idx:end], (0, 0, 0)
    return idx + 1, idx, ch, (0, 0, 0)


def _scan_js_concise_expr_end(code: str, expr_start: int) -> int:
    n = len(code)
    i = expr_start
    paren, bracket, brace = 0, 0, 0
    ternary_q = 0
    last_non_ws = -1
    prev_tok = "=>"

    while i < n:
        ch = code[i]
        at_top = paren == 0 and bracket == 0 and brace == 0
        if at_top and ch == "\n":
            if last_non_ws != -1 and ternary_q == 0 and not _is_concise_asi_continue(code, i, prev_tok):
                return last_non_ws
            i += 1
            continue
        if ch.isspace():
            i += 1
            continue
        if at_top and ch in (";", ",", ")", "]", "}"):
            return last_non_ws
        if at_top and ch == "<" and prev_tok in JSX_OPEN_PRE_TOKENS:
            jsx_end = _find_matching_jsx_end(code, i)
            if jsx_end != -1:
                last_non_ws, prev_tok, i = jsx_end, "lit", jsx_end + 1
                continue
        if at_top and ch == "?" and code[i : i + 2] not in ("?.", "??"):
            ternary_q += 1
        elif at_top and ch == ":" and ternary_q > 0:
            ternary_q -= 1
        nxt_i, last_non_ws, prev_tok, (dp, dbk, dbr) = _step_concise_expr_token(code, i)
        paren, bracket, brace = paren + dp, bracket + dbk, brace + dbr
        i = nxt_i
    return last_non_ws


def _scan_js_post_params_to_body(code: str, after_params: int, *, expect_arrow: bool) -> tuple[int, int] | None:
    n = len(code)
    i = _skip_ws(code, after_params)
    if i < n and code[i] == ":":
        after_ret = _skip_ts_return_type(code, i + 1, expect_arrow=expect_arrow)
        if after_ret is None:
            return None
        i = after_ret

    i = _skip_ws(code, i)
    if expect_arrow:
        if code[i : i + 2] != "=>":
            return None
        i = _skip_ws(code, i + 2)
        if i >= n:
            return None
        if code[i] == "{":
            close_b = _find_matching_delim(code, i, "{", "}")
            return (i, close_b) if close_b != -1 else None
        expr_end = _scan_js_concise_expr_end(code, i)
        return (i, expr_end) if expr_end >= i else None
    if i < n and code[i] == "{":
        close_b = _find_matching_delim(code, i, "{", "}")
        return (i, close_b) if close_b != -1 else None
    return None


def _parse_js_paren_fn(
    stripped: str, name: str, hdr_start: int, after_name: int, *, expect_arrow: bool
) -> tuple[str, int, int, int, int] | None:
    p_idx = _skip_angle_generics(stripped, after_name)
    if p_idx >= len(stripped) or stripped[p_idx] != "(":
        return None
    p_end = _find_matching_delim(stripped, p_idx, "(", ")")
    if p_end == -1:
        return None
    body = _scan_js_post_params_to_body(stripped, p_end + 1, expect_arrow=expect_arrow)
    if body is None:
        return None
    params = _count_delimited_params(stripped[p_idx + 1 : p_end], "typescript")
    return name, hdr_start, body[0], body[1], params


def _unwrap_js_hoc_calls(code: str, idx: int) -> int:
    n = len(code)
    i = _skip_ws(code, idx)
    while i < n:
        hoc = JS_HOC_WRAPPER_RE.match(code, i)
        if not hoc:
            break
        after_gen = _skip_ws(code, _skip_angle_generics(code, hoc.end()))
        if after_gen >= n or code[after_gen] != "(":
            break
        i = _skip_ws(code, after_gen + 1)
    return i


def _skip_type_annotation_to_eq(code: str, after_colon: int) -> int | None:
    n = len(code)
    i = after_colon
    angle, paren, bracket, brace = 0, 0, 0, 0
    while i < n:
        if code[i : i + 2] in ("=>", "==", "!=", "<=", ">="):
            i += 2
            continue
        ch = code[i]
        if ch == "<":
            angle += 1
        elif ch == ">":
            angle = max(0, angle - 1)
        elif ch in ("(", "[", "{"):
            paren += 1 if ch == "(" else 0
            bracket += 1 if ch == "[" else 0
            brace += 1 if ch == "{" else 0
        elif ch in (")", "]", "}"):
            if (ch == ")" and paren == 0) or (ch == "]" and bracket == 0) or (ch == "}" and brace == 0):
                return None
            paren -= 1 if ch == ")" else 0
            bracket -= 1 if ch == "]" else 0
            brace -= 1 if ch == "}" else 0
        elif angle == 0 and paren == 0 and bracket == 0 and brace == 0:
            if ch == "=":
                return i
            if ch == ";":
                return None
        i += 1
    return None


def _skip_var_type_to_assign_rhs(code: str, after_name: int) -> int | None:
    n = len(code)
    i = _skip_ws(code, after_name)
    if i < n and code[i] in ("!", "?"):
        i = _skip_ws(code, i + 1)
    if i < n and code[i] == ":":
        eq_idx = _skip_type_annotation_to_eq(code, i + 1)
        if eq_idx is None:
            return None
        i = eq_idx
    if i >= n or code[i] != "=" or code[i : i + 2] in ("=>", "=="):
        return None
    return _unwrap_js_hoc_calls(code, i + 1)


def _parse_js_rhs_fn_at(
    stripped: str, name: str, hdr_start: int, rhs_idx: int
) -> tuple[str, int, int, int, int] | None:
    n = len(stripped)
    cur = _unwrap_js_hoc_calls(stripped, rhs_idx)
    if stripped[cur : cur + 5] == "async" and (cur + 5 < n and stripped[cur + 5].isspace()):
        cur = _skip_ws(stripped, cur + 5)
    is_fn_kw = stripped[cur : cur + 8] == "function" and (
        cur + 8 < n and not (stripped[cur + 8].isalnum() or stripped[cur + 8] in ("_", "$"))
    )
    if is_fn_kw:
        cur += 8
        while cur < n and (stripped[cur].isspace() or stripped[cur] == "*"):
            cur += 1
        while cur < n and (stripped[cur].isalnum() or stripped[cur] in ("_", "$")):
            cur += 1
        return _parse_js_paren_fn(stripped, name, hdr_start, cur, expect_arrow=False)

    parsed = _parse_js_paren_fn(stripped, name, hdr_start, cur, expect_arrow=True)
    if parsed is not None:
        return parsed
    p_idx = _skip_angle_generics(stripped, cur)
    if p_idx >= n or not (stripped[p_idx].isalpha() or stripped[p_idx] in ("_", "$")):
        return None
    id_end = p_idx + 1
    while id_end < n and (stripped[id_end].isalnum() or stripped[id_end] in ("_", "$")):
        id_end += 1
    if stripped[p_idx:id_end] in JS_NON_METHOD_NAMES:
        return None
    body = _scan_js_post_params_to_body(stripped, id_end, expect_arrow=True)
    return (name, hdr_start, body[0], body[1], 1) if body is not None else None


def _parse_js_var_assigned_fn(stripped: str, match: Any) -> tuple[str, int, int, int, int] | None:
    rhs = _skip_var_type_to_assign_rhs(stripped, match.end())
    if rhs is None:
        return None
    return _parse_js_rhs_fn_at(stripped, match.group(1), match.start(), rhs)


def _find_js_class_body_open(stripped: str, after_class: int) -> int:
    n = len(stripped)
    i = after_class
    angle = 0
    paren = 0
    while i < n:
        if stripped[i : i + 2] == "=>":
            i += 2
            continue
        ch = stripped[i]
        if ch == "<":
            angle += 1
        elif ch == ">":
            if angle == 0 and paren == 0:
                return -1
            angle = max(0, angle - 1)
        elif ch == "(":
            paren += 1
        elif ch == ")":
            if paren == 0:
                return -1
            paren -= 1
        elif ch == "{" and angle > 0:
            close_b = _find_matching_delim(stripped, i, "{", "}")
            if close_b == -1:
                return -1
            i = close_b + 1
            continue
        elif angle == 0 and paren == 0:
            if ch == "{":
                return i
            if ch in (";", "="):
                return -1
        i += 1
    return -1


def _build_js_brace_containers(stripped: str) -> list[tuple[int, int, int, str]]:
    class_by_open: dict[int, str] = {}
    for cm in JS_CLASS_KW_RE.finditer(stripped):
        cls_open = _find_js_class_body_open(stripped, cm.end())
        if cls_open != -1:
            class_by_open[cls_open] = cm.group(1) or ""

    containers: list[tuple[int, int, int, str]] = []
    stack: list[tuple[int, str]] = []
    prev_tok = ""
    for tm in BODY_TOKEN_RE.finditer(stripped):
        tok = tm.group(0)
        if tok == "\n":
            continue
        pos = tm.start()
        if tok == "{":
            if pos in class_by_open:
                kind = f"class:{class_by_open[pos]}"
            elif prev_tok in JS_OBJ_LITERAL_PRE_TOKENS:
                kind = "obj"
            else:
                kind = "block"
            stack.append((pos, kind))
        elif tok == "}" and stack:
            open_pos, kind = stack.pop()
            containers.append((open_pos, pos, len(stack), kind))
        prev_tok = tok
    return containers


def _enclosing_js_container_kind(
    pos: int, containers: list[tuple[int, int, int, str]]
) -> str:
    best_depth = -1
    best_kind = ""
    for open_pos, close_pos, depth, kind in containers:
        if open_pos < pos < close_pos and depth > best_depth:
            best_depth = depth
            best_kind = kind
    return best_kind


def _parse_js_method_or_field_fn(
    stripped: str,
    match: Any,
    containers: list[tuple[int, int, int, str]],
    *,
    has_classes: bool,
) -> tuple[str, int, int, int, int] | None:
    name = match.group(1)
    after = match.end()
    if name in JS_NON_METHOD_NAMES or after >= len(stripped):
        return None
    nxt_ch = stripped[after]
    if nxt_ch in ("(", "<"):
        span = _parse_js_paren_fn(stripped, name, match.start(1), after, expect_arrow=False)
        if span is None:
            return None
        kind = _enclosing_js_container_kind(match.start(1), containers)
        if not kind or kind == "block":
            return None
    elif has_classes and nxt_ch in ("=", ":", "!", "?"):
        kind = _enclosing_js_container_kind(match.start(1), containers)
        if not kind.startswith("class:"):
            return None
        rhs = _skip_var_type_to_assign_rhs(stripped, after)
        span = _parse_js_rhs_fn_at(stripped, name, match.start(1), rhs) if rhs is not None else None
        if span is None:
            return None
    else:
        return None
    cls_prefix = kind[6:] if kind.startswith("class:") else ""
    qual_name = f"{cls_prefix}.{name}" if cls_prefix else name
    return qual_name, span[1], span[2], span[3], span[4]


def _collect_js_functions(stripped: str) -> list[tuple[str, int, int, int, int]]:
    raw_spans: dict[int, tuple[str, int, int, int, int]] = {}
    for match in JS_FUNC_DECL_RE.finditer(stripped):
        span = _parse_js_paren_fn(stripped, match.group(1), match.start(), match.end(), expect_arrow=False)
        if span is not None:
            raw_spans[span[2]] = span

    for match in JS_VAR_DECL_RE.finditer(stripped):
        span = _parse_js_var_assigned_fn(stripped, match)
        if span is not None:
            raw_spans.setdefault(span[2], span)

    for match in JS_EXPORT_DEFAULT_RE.finditer(stripped):
        span = _parse_js_rhs_fn_at(stripped, "default", match.start(), match.end())
        if span is not None:
            raw_spans.setdefault(span[2], span)

    containers = _build_js_brace_containers(stripped)
    has_classes = any(c[3].startswith("class:") for c in containers)
    if has_classes or any(c[3] == "obj" for c in containers):
        for match in JS_METHOD_RE.finditer(stripped):
            span = _parse_js_method_or_field_fn(stripped, match, containers, has_classes=has_classes)
            if span is not None and span[2] not in raw_spans:
                raw_spans[span[2]] = span

    return sorted(raw_spans.values(), key=lambda item: item[1])


def _extract_go_receiver_type(recv_src: str) -> str:
    no_generics = re.sub(r"\[[^]]*\]", "", recv_src)
    idents = re.findall(r"[A-Za-z_][A-Za-z0-9_]*", no_generics)
    return idents[-1] if idents else ""


def _parse_go_func_at(stripped: str, hdr_start: int, after_kw: int) -> tuple[str, int, int, int, int] | None:
    n = len(stripped)
    i = _skip_ws(stripped, after_kw)
    recv_type = ""
    if i < n and stripped[i] == "(":
        recv_end = _find_matching_delim(stripped, i, "(", ")")
        if recv_end == -1:
            return None
        recv_type = _extract_go_receiver_type(stripped[i + 1 : recv_end])
        i = _skip_ws(stripped, recv_end + 1)
    if i >= n or not (stripped[i].isalpha() or stripped[i] == "_"):
        return None
    name_end = i + 1
    while name_end < n and (stripped[name_end].isalnum() or stripped[name_end] == "_"):
        name_end += 1
    raw_name = stripped[i:name_end]
    name = f"{recv_type}.{raw_name}" if recv_type else raw_name
    i = _skip_ws(stripped, name_end)
    if i < n and stripped[i] == "[":
        tp_end = _find_matching_delim(stripped, i, "[", "]")
        if tp_end == -1:
            return None
        i = _skip_ws(stripped, tp_end + 1)
    if i >= n or stripped[i] != "(":
        return None
    p_end = _find_matching_delim(stripped, i, "(", ")")
    if p_end == -1:
        return None
    b_open = _find_go_or_rust_body_open(stripped, p_end + 1, lang="go")
    if b_open == -1:
        return None
    b_close = _find_matching_delim(stripped, b_open, "{", "}")
    if b_close == -1:
        return None
    return name, hdr_start, b_open, b_close, _count_delimited_params(stripped[i + 1 : p_end], "go")


def _collect_go_functions(stripped: str) -> list[tuple[str, int, int, int, int]]:
    spans: list[tuple[str, int, int, int, int]] = []
    for match in GO_FUNC_RE.finditer(stripped):
        parsed = _parse_go_func_at(stripped, match.start(), match.end())
        if parsed is not None:
            spans.append(parsed)
    return spans


def _skip_go_inline_composite_type(code: str, idx: int) -> int | None:
    if idx > 0 and (code[idx - 1].isalnum() or code[idx - 1] == "_"):
        return None
    kw_len = 0
    if code[idx : idx + 6] == "struct" and (idx + 6 == len(code) or not (code[idx + 6].isalnum() or code[idx + 6] == "_")):
        kw_len = 6
    elif code[idx : idx + 9] == "interface" and (idx + 9 == len(code) or not (code[idx + 9].isalnum() or code[idx + 9] == "_")):
        kw_len = 9
    if kw_len == 0:
        return None
    nxt = _skip_ws(code, idx + kw_len)
    if nxt >= len(code) or code[nxt] != "{":
        return None
    end_s = _find_matching_delim(code, nxt, "{", "}")
    return (end_s + 1) if end_s != -1 else -1


def _find_go_or_rust_body_open(code: str, start: int, *, lang: str) -> int:
    n = len(code)
    i = start
    paren = 0
    bracket = 0
    angle = 0
    while i < n:
        if code[i : i + 2] == "->":
            i += 2
            continue
        if lang == "go" and paren == 0 and bracket == 0:
            after_comp = _skip_go_inline_composite_type(code, i)
            if after_comp is not None:
                if after_comp == -1:
                    return -1
                i = after_comp
                continue
        ch = code[i]
        if ch == "(":
            paren += 1
        elif ch == ")":
            if paren == 0:
                return -1
            paren -= 1
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif lang == "rust" and ch in ("<", ">") and paren == 0 and bracket == 0:
            angle = angle + 1 if ch == "<" else max(0, angle - 1)
        elif paren == 0 and bracket == 0 and angle == 0:
            if ch == "{":
                return i
            if ch == ";" or (lang == "go" and ch == "\n"):
                return -1
        i += 1
    return -1


def _extract_rust_impl_target(header: str) -> str:
    where_split = re.split(r"\bwhere\b", header, maxsplit=1)[0]
    for_parts = re.split(r"\bfor\b", where_split)
    target_part = for_parts[-1]
    cleaned = re.sub(r"<[^<>]*>", "", target_part)
    while "<" in cleaned and ">" in cleaned:
        nxt = re.sub(r"<[^<>]*>", "", cleaned)
        if nxt == cleaned:
            break
        cleaned = nxt
    cleaned = re.sub(r"'[A-Za-z0-9_]+|\bmut\b|&", " ", cleaned)
    idents = re.findall(r"(?:r#)?[A-Za-z_][A-Za-z0-9_]*", cleaned)
    return idents[-1] if idents else ""


def _collect_rust_impl_scopes(stripped: str) -> list[tuple[int, int, str]]:
    scopes: list[tuple[int, int, str]] = []
    for match in RUST_IMPL_RE.finditer(stripped):
        after_gen = _skip_angle_generics(stripped, match.end())
        b_open = _find_go_or_rust_body_open(stripped, after_gen, lang="rust")
        if b_open == -1:
            continue
        b_close = _find_matching_delim(stripped, b_open, "{", "}")
        if b_close == -1:
            continue
        target = _extract_rust_impl_target(stripped[after_gen:b_open])
        if target:
            scopes.append((b_open, b_close, target))
    return scopes


def _enclosing_rust_impl_type(pos: int, scopes: list[tuple[int, int, str]]) -> str:
    best_span = -1
    best_type = ""
    for b_open, b_close, target in scopes:
        if b_open < pos < b_close:
            span_len = b_close - b_open
            if best_span == -1 or span_len < best_span:
                best_span = span_len
                best_type = target
    return best_type


def _collect_rust_functions(stripped: str) -> list[tuple[str, int, int, int, int]]:
    impl_scopes = _collect_rust_impl_scopes(stripped)
    spans: list[tuple[str, int, int, int, int]] = []
    n = len(stripped)
    for match in RUST_FN_RE.finditer(stripped):
        raw_name = match.group(1)
        p_idx = _skip_angle_generics(stripped, match.end())
        if p_idx >= n or stripped[p_idx] != "(":
            continue
        p_end = _find_matching_delim(stripped, p_idx, "(", ")")
        if p_end == -1:
            continue
        params = _count_delimited_params(stripped[p_idx + 1 : p_end], "rust")
        b_open = _find_go_or_rust_body_open(stripped, p_end + 1, lang="rust")
        if b_open == -1:
            continue
        b_close = _find_matching_delim(stripped, b_open, "{", "}")
        if b_close != -1:
            impl_type = _enclosing_rust_impl_type(match.start(), impl_scopes)
            qual = f"{impl_type}.{raw_name}" if impl_type else raw_name
            spans.append((qual, match.start(), b_open, b_close, params))
    return spans


def _is_branch_token(tok: str, *, is_js: bool) -> bool:
    if tok in ("if", "for", "while", "case", "catch", "&&", "||"):
        return True
    return is_js and tok == "?"


def _next_non_nl_token(tokens: list[str], after_idx: int) -> str:
    k = after_idx + 1
    while k < len(tokens) and tokens[k] == "\n":
        k += 1
    return tokens[k] if k < len(tokens) else ""


def _is_js_asi_statement_end(tokens: list[str], nl_idx: int) -> bool:
    nxt = _next_non_nl_token(tokens, nl_idx)
    if not nxt:
        return True
    return nxt not in (".", "?.", "&&", "||", "??", "?", ":", "else")


def _tag_member_body_tokens(raw_tokens: list[str]) -> list[str]:
    tagged: list[str] = []
    prev_non_nl = ""
    for tok in raw_tokens:
        if tok == "\n":
            tagged.append(tok)
            continue
        if prev_non_nl in (".", "?.") and (tok[0].isalpha() or tok[0] in ("_", "$")):
            tagged.append(f".{tok}")
        else:
            tagged.append(tok)
        prev_non_nl = tagged[-1]
    return tagged


def _find_matching_token_brace(tokens: list[str], open_idx: int) -> int:
    depth = 0
    for idx in range(open_idx, len(tokens)):
        if tokens[idx] == "{":
            depth += 1
        elif tokens[idx] == "}":
            depth -= 1
            if depth == 0:
                return idx
    return -1


def _has_ctrl_body_after_semi(tokens: list[str], after_semi: int) -> bool:
    grp = 0
    for k in range(after_semi, len(tokens)):
        tok = tokens[k]
        if tok in ("(", "["):
            grp += 1
        elif tok in (")", "]"):
            grp = max(0, grp - 1)
        elif grp == 0:
            if tok in ("\n", "}", "if", "for", "while", "switch", "match", "return"):
                return False
            if tok == "{":
                return True
    return False


def _is_ctrl_header_brace(tokens: list[str], open_idx: int) -> bool:
    close_idx = _find_matching_token_brace(tokens, open_idx)
    if close_idx == -1 or close_idx + 1 >= len(tokens):
        return False
    nxt = tokens[close_idx + 1]
    if nxt in ("{", ".", "==", "!=", "&&", "||", "["):
        return True
    if nxt == ";":
        return _has_ctrl_body_after_semi(tokens, close_idx + 2)
    return False


class _BraceDepthTracker:
    def __init__(self, *, lang: str) -> None:
        self.is_js = lang in ("typescript", "javascript")
        base_kws = {"if", "for", "while", "switch", "try", "catch", "finally"}
        self.ctrl_kws = base_kws | ({"match"} if lang == "rust" else set())
        self.cur_depth = 0
        self.inline_depth = 0
        self.saw_inline_tok = False
        self.expr_group = 0
        self.max_depth = 0
        self.brace_stack: list[int] = []
        self.pending_ctrl = False
        self.ctrl_paren = 0
        self.ctrl_bracket = 0
        self.hdr_brace_depth = 0

    def _at_ctrl_top(self) -> bool:
        return self.ctrl_paren == 0 and self.ctrl_bracket == 0 and self.hdr_brace_depth == 0

    def on_newline(self, tokens: list[str], idx: int) -> None:
        if not self.is_js or self.inline_depth == 0 or self.pending_ctrl:
            return
        if self.expr_group == 0 and self.saw_inline_tok and _is_js_asi_statement_end(tokens, idx):
            self.inline_depth = 0
            self.saw_inline_tok = False

    def _on_open_group(self, tok: str) -> None:
        if self.pending_ctrl and tok == "(":
            self.ctrl_paren += 1
            return
        if self.pending_ctrl and not self.is_js and tok == "[":
            self.ctrl_bracket += 1
        self.expr_group += 1
        if self.inline_depth > 0:
            self.saw_inline_tok = True

    def _on_close_group(self, tokens: list[str], idx: int, tok: str) -> None:
        if self.pending_ctrl and tok == ")" and self.ctrl_paren > 0:
            self.ctrl_paren -= 1
            if self.ctrl_paren == 0 and self.is_js and _next_non_nl_token(tokens, idx) != "{":
                self.inline_depth += 1
                self.saw_inline_tok = False
                self.max_depth = max(self.max_depth, self.cur_depth + self.inline_depth)
                self.pending_ctrl = False
            return
        if self.pending_ctrl and not self.is_js and tok == "]" and self.ctrl_bracket > 0:
            self.ctrl_bracket -= 1
        self.expr_group = max(0, self.expr_group - 1)

    def _on_open_brace(self, tokens: list[str], idx: int) -> None:
        if self.pending_ctrl and not self.is_js and self.ctrl_paren == 0 and self.ctrl_bracket == 0:
            if self.hdr_brace_depth > 0 or _is_ctrl_header_brace(tokens, idx):
                self.hdr_brace_depth += 1
                self.brace_stack.append(0)
                return
        delta = (1 + self.inline_depth) if (self.pending_ctrl and self._at_ctrl_top()) else 0
        if delta:
            self.inline_depth = 0
            self.saw_inline_tok = False
            self.pending_ctrl = False
            self.cur_depth += delta
            self.max_depth = max(self.max_depth, self.cur_depth)
        self.brace_stack.append(delta)

    def step(self, tokens: list[str], idx: int, tok: str) -> None:
        if tok in self.ctrl_kws and self._at_ctrl_top():
            self.pending_ctrl, self.ctrl_paren, self.ctrl_bracket = True, 0, 0
        elif tok == "else" and self._at_ctrl_top():
            if _next_non_nl_token(tokens, idx) != "if":
                self.pending_ctrl, self.ctrl_paren, self.ctrl_bracket = True, 0, 0
        elif tok == "{":
            self._on_open_brace(tokens, idx)
        elif tok == "}":
            if self.hdr_brace_depth > 0:
                self.hdr_brace_depth -= 1
            delta = self.brace_stack.pop() if self.brace_stack else 0
            self.cur_depth = max(0, self.cur_depth - delta)
        elif tok in ("(", "["):
            self._on_open_group(tok)
        elif tok in (")", "]"):
            self._on_close_group(tokens, idx, tok)
        elif tok == ";" and self.ctrl_paren == 0 and self.is_js:
            self.inline_depth, self.saw_inline_tok, self.pending_ctrl = 0, False, False
        elif self.inline_depth > 0 and not self.pending_ctrl:
            self.saw_inline_tok = True


def _measure_brace_body(body_src: str, lang: str) -> tuple[int, int]:
    tokens = _tag_member_body_tokens(BODY_TOKEN_RE.findall(body_src))
    is_js = lang in ("typescript", "javascript")
    branches = 0
    tracker = _BraceDepthTracker(lang=lang)
    for idx, tok in enumerate(tokens):
        if tok == "\n":
            tracker.on_newline(tokens, idx)
            continue
        if _is_branch_token(tok, is_js=is_js):
            branches += 1
        tracker.step(tokens, idx, tok)
    return tracker.max_depth, branches


def _build_polyglot_functions(
    lang: str, ext: str, stripped: str, newlines: list[int]
) -> list[FuncMetric]:
    if lang == "go":
        spans = _collect_go_functions(stripped)
    elif lang == "rust":
        spans = _collect_rust_functions(stripped)
    else:
        spans = _collect_js_functions(stripped)

    metrics: list[FuncMetric] = []
    for idx, (name, hdr_start, b_open, b_close, params) in enumerate(spans):
        start_line = _offset_to_line(newlines, hdr_start)
        end_line = _offset_to_line(newlines, b_close)
        is_brace = b_open < len(stripped) and stripped[b_open] == "{"
        inner_start = b_open + 1 if is_brace else b_open
        inner_end = b_close if is_brace else b_close + 1
        body_chars = list(stripped[inner_start:inner_end])
        for jdx, (_, sub_hdr, _, sub_close, _) in enumerate(spans):
            if jdx != idx and inner_start <= sub_hdr and sub_close <= b_close:
                _mask_span_preserve_newlines(body_chars, sub_hdr - inner_start, sub_close + 1 - inner_start)
        depth, branches = _measure_brace_body("".join(body_chars), lang)
        is_comp = ext in (".tsx", ".jsx") and "." not in name and bool(name) and "A" <= name[0] <= "Z"
        metrics.append(FuncMetric(name, start_line, end_line - start_line + 1, params, depth, branches, is_comp))
    return metrics


def _find_rust_annotated_item_end(stripped: str, start: int) -> int:
    n = len(stripped)
    i = start
    while i < n:
        i = _skip_ws(stripped, i)
        if i < n and stripped[i] == "#":
            after_hash = _skip_ws(stripped, i + 1)
            if after_hash < n and stripped[after_hash] == "[":
                end_attr = _find_matching_delim(stripped, after_hash, "[", "]")
                if end_attr == -1:
                    return n
                i = end_attr + 1
                continue
        break

    paren = 0
    bracket = 0
    saw_eq = False
    while i < n:
        ch = stripped[i]
        if ch == "(":
            paren += 1
        elif ch == ")":
            paren = max(0, paren - 1)
        elif ch == "[":
            bracket += 1
        elif ch == "]":
            bracket = max(0, bracket - 1)
        elif paren == 0 and bracket == 0:
            if ch == "=" and stripped[i : i + 2] != "==":
                saw_eq = True
            elif ch == ";":
                return i + 1
            elif ch == "{" and not saw_eq:
                close_b = _find_matching_delim(stripped, i, "{", "}")
                return (close_b + 1) if close_b != -1 else n
            elif ch == "{":
                close_b = _find_matching_delim(stripped, i, "{", "}")
                if close_b == -1:
                    return n
                i = close_b + 1
                continue
        i += 1
    return n


def _mask_rust_cfg_test_items(stripped: str) -> str:
    chars = list(stripped)
    for match in RUST_CFG_TEST_RE.finditer(stripped):
        if chars[match.start()] == " ":
            continue
        end_idx = _find_rust_annotated_item_end(stripped, match.end())
        _mask_span_preserve_newlines(chars, match.start(), end_idx)
    return "".join(chars)


def _check_stripped_brace_balance(stripped: str, newlines: list[int]) -> tuple[int, str] | None:
    open_offsets: list[int] = []
    for idx, ch in enumerate(stripped):
        if ch == "{":
            open_offsets.append(idx)
        elif ch == "}":
            if not open_offsets:
                return (_offset_to_line(newlines, idx), "Unbalanced braces or unclosed literal")
            open_offsets.pop()
    if open_offsets:
        return (_offset_to_line(newlines, open_offsets[-1]), "Unbalanced braces or unclosed literal")
    return None


def _analyze_polyglot_file(
    rel_path: str,
    lang: str,
    ext: str,
    text: str,
    *,
    go_module: str = "",
    ts_aliases: list[tuple[str, list[str]]] | None = None,
) -> FileAnalysis:
    text = text.lstrip("\ufeff")
    stripped, comments, strings, lex_err = _lex_c_family_full(text, lang, ext)
    newlines = _build_newline_offsets(text)
    line_count = len(text.splitlines())
    syntax_error = lex_err or _check_stripped_brace_balance(stripped, newlines)

    suppression_lines: list[int] = []
    for c_line, c_txt in comments:
        rx = BLOCK_COMMENT_SUPPRESS_RE if c_txt.startswith("/*") else COMMENT_SUPPRESS_RE
        for m in rx.finditer(c_txt):
            suppression_lines.append(c_line + c_txt[: m.start()].count("\n"))
    if lang == "rust":
        for m in RUST_ALLOW_RE.finditer(stripped):
            suppression_lines.append(_offset_to_line(newlines, m.start()))
    suppression_lines.sort()

    explicit_any_lines: list[int] = []
    if ext in (".ts", ".tsx"):
        explicit_any_lines = [_offset_to_line(newlines, m.start()) for m in TS_EXPLICIT_ANY_RE.finditer(stripped)]

    empty_catch_lines: list[int] = []
    if lang in ("typescript", "javascript"):
        empty_catch_lines = _detect_empty_js_catches(text, stripped, newlines)

    rust_unwrap_lines: list[int] = []
    if lang == "rust" and not matches_any_glob(rel_path, ["tests/**", "**/tests/**"]):
        prod_code = _mask_rust_cfg_test_items(stripped)
        rust_unwrap_lines = [_offset_to_line(newlines, m.start()) for m in RUST_UNWRAP_RE.finditer(prod_code)]

    if lang == "go":
        imports = _extract_go_imports(stripped, strings, newlines, go_module)
    elif lang == "rust":
        imports = _extract_rust_imports(rel_path, stripped, newlines)
    else:
        imports = _extract_ts_imports(rel_path, stripped, strings, newlines, alias_map=ts_aliases)

    functions = _build_polyglot_functions(lang, ext, stripped, newlines)
    return FileAnalysis(
        rel_path,
        lang,
        ext,
        line_count,
        text,
        stripped,
        explicit_any_lines,
        suppression_lines,
        empty_catch_lines,
        rust_unwrap_lines,
        imports,
        functions,
        syntax_error,
    )


def _read_go_module_name(repo_root: Path) -> str:
    go_mod = repo_root / "go.mod"
    if not _is_contained_regular_file(go_mod, repo_root.resolve()):
        return ""
    try:
        for line in go_mod.read_text(encoding="utf-8-sig", errors="ignore").splitlines():
            stripped = line.strip()
            if stripped.startswith("module "):
                return stripped.split()[1].strip()
    except OSError:
        return ""
    return ""


def _skip_jsonc_ws_and_comments(text: str, idx: int) -> int:
    n = len(text)
    i = idx
    while i < n:
        if text[i].isspace():
            i += 1
        elif text[i : i + 2] == "//":
            nl = text.find("\n", i + 2)
            i = n if nl == -1 else nl + 1
        elif text[i : i + 2] == "/*":
            end = text.find("*/", i + 2)
            i = n if end == -1 else end + 2
        else:
            break
    return i


def _parse_jsonc_dict(raw_text: str) -> dict[str, Any] | None:
    text = raw_text.lstrip("\ufeff")
    chunks: list[str] = []
    i = 0
    n = len(text)
    while i < n:
        if text[i] == '"':
            start = i
            i += 1
            while i < n:
                if text[i] == "\\":
                    i += 2
                    continue
                if text[i] == '"':
                    i += 1
                    break
                i += 1
            chunks.append(text[start:i])
            continue
        nxt = _skip_jsonc_ws_and_comments(text, i)
        if nxt > i:
            chunks.append(" ")
            i = nxt
            continue
        if text[i] == ",":
            after_comma = _skip_jsonc_ws_and_comments(text, i + 1)
            if after_comma < n and text[after_comma] in ("}", "]"):
                i = after_comma
                continue
        chunks.append(text[i])
        i += 1
    try:
        data = json.loads("".join(chunks))
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def _read_tsconfig_aliases(repo_root: Path) -> list[tuple[str, list[str]]]:
    resolved_root = repo_root.resolve()
    for name in ("tsconfig.json", "tsconfig.base.json", "jsconfig.json"):
        cfg_file = resolved_root / name
        if not _is_contained_regular_file(cfg_file, resolved_root):
            continue
        try:
            raw = cfg_file.read_text(encoding="utf-8-sig", errors="ignore")
        except OSError:
            continue
        parsed = _parse_jsonc_dict(raw)
        if not parsed or not isinstance(parsed.get("compilerOptions"), dict):
            continue
        comp = parsed["compilerOptions"]
        base_url = str(comp.get("baseUrl") or ".").strip()
        paths = comp.get("paths")
        if not isinstance(paths, dict):
            continue
        aliases: list[tuple[str, list[str]]] = []
        for pat, targets in paths.items():
            if not isinstance(pat, str) or not isinstance(targets, list):
                continue
            mapped = [
                posixpath.normpath(posixpath.join(base_url, str(t)))
                for t in targets
                if isinstance(t, str)
            ]
            if mapped:
                aliases.append((pat, mapped))
        if aliases:
            return aliases
    return []


def analyze_source_files(repo_root: Path, rel_files: list[str]) -> list[FileAnalysis]:
    resolved_root = repo_root.resolve()
    go_module = _read_go_module_name(resolved_root)
    ts_aliases = _read_tsconfig_aliases(resolved_root)
    has_src_dir = (resolved_root / "src").is_dir()
    analyses: list[FileAnalysis] = []
    for rel in rel_files:
        ext = posixpath.splitext(rel)[1].lower()
        lang = LANG_BY_EXT.get(ext)
        if lang is None:
            continue
        full_path = resolved_root / rel
        try:
            raw_bytes = full_path.read_bytes()
        except OSError:
            continue
        if b"\x00" in raw_bytes[:4096]:
            continue
        text = raw_bytes.decode("utf-8-sig", errors="ignore")
        if lang == "python":
            analyses.append(_analyze_python_file(rel, text, has_src_dir=has_src_dir))
        else:
            analyses.append(
                _analyze_polyglot_file(rel, lang, ext, text, go_module=go_module, ts_aliases=ts_aliases)
            )
    return analyses


# ---------------------------------------------------------------------------
# Repository Layout Inference (`inspect` / `init`)
# ---------------------------------------------------------------------------

def _infer_layer_rules(rel_files: list[str]) -> list[dict[str, Any]]:
    rules: list[dict[str, Any]] = []
    for prefix in ("plugin/", "src/", "packages/", "apps/", ""):
        has_client = any(f.startswith(f"{prefix}client/") for f in rel_files)
        has_server = any(f.startswith(f"{prefix}server/") for f in rel_files)
        has_shared = any(f.startswith(f"{prefix}shared/") for f in rel_files)
        if not (has_client and has_server):
            continue
        tag = prefix.rstrip("/").replace("/", "-")
        suffix = f"-{tag}" if tag else ""
        shared_hint = f"'{prefix}shared/'" if has_shared else "a dedicated shared contract module"
        rules.append({
            "name": f"client-no-server{suffix}",
            "from": [f"{prefix}client/**"],
            "forbid": [f"{prefix}server/**", "node:*"],
            "remediation": (
                f"Move shared types/schemas to {shared_hint} and call server logic via typed RPC/API "
                f"boundaries instead of importing '{prefix}server/' or 'node:*' in client code."
            ),
        })
        rules.append({
            "name": f"server-no-client{suffix}",
            "from": [f"{prefix}server/**"],
            "forbid": [f"{prefix}client/**"],
            "remediation": (
                f"Extract shared data contracts into {shared_hint} instead of importing UI/client modules "
                f"from '{prefix}client/' into server code."
            ),
        })
        if has_shared:
            rules.append({
                "name": f"shared-no-client-or-server{suffix}",
                "from": [f"{prefix}shared/**"],
                "forbid": [f"{prefix}client/**", f"{prefix}server/**", "node:*"],
                "remediation": (
                    f"Keep '{prefix}shared/' pure and runtime-agnostic: never import '{prefix}client/', "
                    f"'{prefix}server/', or 'node:*' modules into shared contracts."
                ),
            })

    all_skills = sorted({f.split("/")[1] for f in rel_files if f.startswith("skills/") and len(f.split("/")) >= 3})
    script_skills = sorted({
        f.split("/")[1] for f in rel_files if glob_match(f, "skills/*/scripts/*.py")
    })
    for skill in script_skills:
        other_globs = [f"skills/{other}/**" for other in all_skills if other != skill]
        rules.append({
            "name": f"skill-script-isolation-{skill}",
            "from": [f"skills/{skill}/scripts/**"],
            "forbid": [*other_globs, "scripts/**", "tests/**"],
            "remediation": (
                f"Keep 'skills/{skill}/scripts/' standalone and stdlib-only because each skill directory "
                "is installed independently. Never import across skills or from root 'scripts/' or 'tests/'."
            ),
        })
    return rules


def _infer_exempt_globs(rel_files: list[str]) -> list[str]:
    globs = list(BASE_FILE_LINE_EXEMPT_GLOBS)
    if any(glob_match(f, "skills/*/scripts/*.py") for f in rel_files):
        globs.append("skills/*/scripts/*.py")
    return globs


def infer_repository_config(repo_root: Path) -> tuple[dict[str, Any], list[str]]:
    cfg = default_config()
    rel_files = list_repo_files(repo_root, cfg["ignoreGlobs"])
    cfg["fileLineExemptGlobs"] = _infer_exempt_globs(rel_files)
    cfg["layerRules"] = _infer_layer_rules(rel_files)
    return cfg, rel_files


# ---------------------------------------------------------------------------
# Rule Evaluation, Duplicate-Symbol Aggregation & Ratchet Management
# ---------------------------------------------------------------------------

def _aggregate_file_functions(functions: list[FuncMetric]) -> dict[str, dict[str, Any]]:
    grouped: dict[str, dict[str, Any]] = {}
    for fn in functions:
        entry = grouped.get(fn.symbol)
        if entry is None:
            grouped[fn.symbol] = {
                "symbol": fn.symbol,
                "is_component": fn.is_component,
                "lines": fn.lines,
                "lines_line": fn.line,
                "params": fn.params,
                "params_line": fn.line,
                "depth": fn.depth,
                "depth_line": fn.line,
                "branches": fn.branches,
                "branches_line": fn.line,
            }
            continue
        entry["is_component"] = entry["is_component"] and fn.is_component
        for metric in ("lines", "params", "depth", "branches"):
            val = getattr(fn, metric)
            if val > entry[metric]:
                entry[metric] = val
                entry[f"{metric}_line"] = fn.line
    return grouped


def _fn_budget_for_metric(budgets: dict[str, int], is_component: bool, metric: str) -> int:
    if metric == "lines":
        return budgets["maxComponentLines"] if is_component else budgets["maxFunctionLines"]
    if metric == "params":
        return budgets["maxPositionalParams"]
    if metric == "depth":
        return budgets["maxNestingDepth"]
    return budgets["maxBranches"]


def build_ratchet_from_analyses(
    analyses: list[FileAnalysis], config: dict[str, Any]
) -> dict[str, dict[str, Any]]:
    budgets = config["budgets"]
    exempt_globs = config["fileLineExemptGlobs"]
    anti = config["antiBypass"]
    file_lines: dict[str, int] = {}
    any_by_file: dict[str, int] = {}
    supp_by_file: dict[str, int] = {}
    fn_ratchet: dict[str, dict[str, int]] = {}

    for item in analyses:
        if not matches_any_glob(item.rel_path, exempt_globs) and item.lines > budgets["maxFileLines"]:
            file_lines[item.rel_path] = item.lines
        if anti["trackExplicitAny"] and item.ext in (".ts", ".tsx") and item.explicit_any_lines:
            any_by_file[item.rel_path] = len(item.explicit_any_lines)
        if anti["forbidDisableComments"] and item.suppression_lines:
            supp_by_file[item.rel_path] = len(item.suppression_lines)

        for sym, agg in sorted(_aggregate_file_functions(item.functions).items()):
            exceeded: dict[str, int] = {}
            for metric in ("lines", "params", "depth", "branches"):
                limit = _fn_budget_for_metric(budgets, agg["is_component"], metric)
                if agg[metric] > limit:
                    exceeded[metric] = agg[metric]
            if exceeded:
                fn_ratchet[f"{item.rel_path}::{sym}"] = exceeded

    return {
        "fileLines": dict(sorted(file_lines.items())),
        "explicitAnyByFile": dict(sorted(any_by_file.items())),
        "suppressionsByFile": dict(sorted(supp_by_file.items())),
        "functions": dict(sorted(fn_ratchet.items())),
    }


def _import_matches_forbid(imp: ImportRef, forbid_pat: str) -> bool:
    pat = forbid_pat.strip()
    if not pat:
        return False
    if "::" in pat:
        rx = re.compile("^" + ".*".join(re.escape(p) for p in pat.split("*")) + "$")
        return rx.match(imp.raw_spec) is not None or imp.raw_spec.startswith(pat + "::")
    if ":" in pat:
        return glob_match(imp.raw_spec, pat)
    if "/" in pat or pat.endswith(tuple(LANG_BY_EXT)):
        base_dir = pat[:-3] if pat.endswith("/**") else ""
        for cand in (*imp.resolved_targets, imp.raw_spec):
            if glob_match(cand, pat):
                return True
            if base_dir and (cand == base_dir or cand.startswith(base_dir + "/")):
                return True
        return False
    if imp.raw_spec.startswith(("./", "../")):
        return False
    if "*" in pat or "?" in pat or "{" in pat:
        return glob_match(imp.raw_spec, pat)
    return (
        imp.raw_spec == pat
        or imp.raw_spec.startswith(pat + "/")
        or imp.raw_spec.startswith(pat + ".")
        or imp.raw_spec.startswith(pat + "::")
    )


def _check_layer_rules(item: FileAnalysis, layer_rules: list[dict[str, Any]]) -> list[dict[str, Any]]:
    violations: list[dict[str, Any]] = []
    for idx, rule in enumerate(layer_rules):
        from_globs = _as_str_list(rule.get("from"), f"layerRules[{idx}].from")
        forbid_list = _as_str_list(rule.get("forbid"), f"layerRules[{idx}].forbid")
        if not matches_any_glob(item.rel_path, from_globs):
            continue
        remediation = str(rule.get("remediation") or REMEDIATIONS["layer_violation"])
        rule_name = str(rule.get("name") or "layer-rule")
        for imp in item.imports:
            for forbid_pat in forbid_list:
                if _import_matches_forbid(imp, str(forbid_pat)):
                    violations.append({
                        "rule": "layer_violation",
                        "ruleName": rule_name,
                        "path": item.rel_path,
                        "line": imp.line,
                        "message": (
                            f"Layer rule '{rule_name}' forbids importing '{imp.raw_spec}' "
                            f"(matched '{forbid_pat}') from '{item.rel_path}'."
                        ),
                        "remediation": remediation,
                    })
                    break
    return violations


def _check_file_budgets_and_antibypass(
    item: FileAnalysis, config: dict[str, Any]
) -> list[dict[str, Any]]:
    violations: list[dict[str, Any]] = []
    budgets = config["budgets"]
    ratchet = config["ratchet"]
    anti = config["antiBypass"]

    if item.syntax_error is not None:
        err_line, err_msg = item.syntax_error
        violations.append({
            "rule": "syntax_error",
            "path": item.rel_path,
            "line": err_line,
            "message": f"Syntax error in '{item.rel_path}' at line {err_line}: {err_msg}.",
            "remediation": REMEDIATIONS["syntax_error"],
        })

    if not matches_any_glob(item.rel_path, config["fileLineExemptGlobs"]):
        limit = max(budgets["maxFileLines"], int(ratchet["fileLines"].get(item.rel_path, 0)))
        if item.lines > limit:
            violations.append({
                "rule": "max_file_lines",
                "path": item.rel_path,
                "line": 1,
                "actual": item.lines,
                "limit": limit,
                "message": f"File '{item.rel_path}' has {item.lines} lines (limit: {limit}).",
                "remediation": REMEDIATIONS["max_file_lines"],
            })

    if anti["trackExplicitAny"] and item.ext in (".ts", ".tsx"):
        any_limit = max(0, int(ratchet["explicitAnyByFile"].get(item.rel_path, 0)))
        any_count = len(item.explicit_any_lines)
        if any_count > any_limit:
            violations.append({
                "rule": "explicit_any_ratchet",
                "path": item.rel_path,
                "line": item.explicit_any_lines[-1],
                "actual": any_count,
                "limit": any_limit,
                "message": f"File '{item.rel_path}' contains {any_count} explicit 'any' usage(s) (ratchet ceiling: {any_limit}).",
                "remediation": REMEDIATIONS["explicit_any_ratchet"],
            })

    if anti["forbidDisableComments"]:
        supp_limit = max(0, int(ratchet["suppressionsByFile"].get(item.rel_path, 0)))
        supp_count = len(item.suppression_lines)
        if supp_count > supp_limit:
            violations.append({
                "rule": "suppression_ratchet",
                "path": item.rel_path,
                "line": item.suppression_lines[-1],
                "actual": supp_count,
                "limit": supp_limit,
                "message": f"File '{item.rel_path}' contains {supp_count} lint/type suppression directive(s) (ratchet ceiling: {supp_limit}).",
                "remediation": REMEDIATIONS["suppression_ratchet"],
            })

    if anti["forbidEmptyCatch"]:
        for c_line in item.empty_catch_lines:
            violations.append({
                "rule": "empty_catch",
                "path": item.rel_path,
                "line": c_line,
                "message": f"Silent empty catch/except block in '{item.rel_path}' at line {c_line}.",
                "remediation": REMEDIATIONS["empty_catch"],
            })

    if anti["forbidRustUnwrap"]:
        for u_line in item.rust_unwrap_lines:
            violations.append({
                "rule": "rust_unwrap",
                "path": item.rel_path,
                "line": u_line,
                "message": f"Production '.unwrap()' call in '{item.rel_path}' at line {u_line}.",
                "remediation": REMEDIATIONS["rust_unwrap"],
            })

    violations.extend(_check_function_budgets(item, config))
    return violations


def _check_function_budgets(item: FileAnalysis, config: dict[str, Any]) -> list[dict[str, Any]]:
    violations: list[dict[str, Any]] = []
    budgets = config["budgets"]
    fn_ratchet = config["ratchet"]["functions"]
    rule_specs = (
        ("lines", "max_function_lines", "lines", REMEDIATIONS["max_function_complexity"]),
        ("params", "max_positional_params", "positional parameters", REMEDIATIONS["max_positional_params"]),
        ("depth", "max_function_depth", "control-flow nesting depth", REMEDIATIONS["max_function_complexity"]),
        ("branches", "max_function_branches", "decision branches", REMEDIATIONS["max_function_complexity"]),
    )
    for sym, agg in sorted(_aggregate_file_functions(item.functions).items()):
        key = f"{item.rel_path}::{sym}"
        r_entry = fn_ratchet.get(key) if isinstance(fn_ratchet.get(key), dict) else {}
        for metric, rule_id, label, remediation in rule_specs:
            base_limit = _fn_budget_for_metric(budgets, agg["is_component"], metric)
            limit = max(base_limit, int(r_entry.get(metric, 0)))
            actual = agg[metric]
            if actual > limit:
                violations.append({
                    "rule": rule_id,
                    "path": item.rel_path,
                    "line": agg[f"{metric}_line"],
                    "symbol": sym,
                    "actual": actual,
                    "limit": limit,
                    "message": f"Function '{sym}' has {actual} {label} (limit: {limit}).",
                    "remediation": remediation,
                })
    return violations


def _compile_pattern_rules(patterns: list[dict[str, Any]]) -> list[tuple[dict[str, Any], Pattern[str]]]:
    compiled_rules: list[tuple[dict[str, Any], Pattern[str]]] = []
    for idx, pat_cfg in enumerate(patterns):
        pid = str(pat_cfg.get("id") or f"pattern-{idx}")
        raw_rx = pat_cfg.get("regex")
        if not isinstance(raw_rx, str) or not raw_rx:
            continue
        try:
            rx = re.compile(raw_rx, re.MULTILINE)
        except re.error as exc:
            raise ValueError(f"Invalid regex in forbiddenPatterns[{pid!r}]: {exc}") from exc
        norm_cfg = dict(pat_cfg)
        norm_cfg["globs"] = (
            _as_str_list(pat_cfg["globs"], f"forbiddenPatterns[{pid!r}].globs", allow_none=False)
            if "globs" in pat_cfg
            else ["**"]
        )
        norm_cfg["excludeGlobs"] = _as_str_list(
            pat_cfg.get("excludeGlobs"), f"forbiddenPatterns[{pid!r}].excludeGlobs"
        )
        compiled_rules.append((norm_cfg, rx))
    return compiled_rules


def _check_forbidden_patterns(
    repo_root: Path,
    rel_files: list[str],
    by_path: dict[str, FileAnalysis],
    patterns: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    if not patterns:
        return []
    compiled_rules = _compile_pattern_rules(patterns)

    violations: list[dict[str, Any]] = []
    resolved_root = repo_root.resolve()
    for rel in rel_files:
        matching_rules = [
            (cfg, rx)
            for cfg, rx in compiled_rules
            if matches_any_glob(rel, cfg["globs"])
            and not matches_any_glob(rel, cfg["excludeGlobs"])
        ]
        if not matching_rules:
            continue
        analysis = by_path.get(rel)
        raw_text: str | None = analysis.raw_text if analysis is not None else None
        if raw_text is None:
            try:
                data = (resolved_root / rel).read_bytes()
            except OSError:
                continue
            if b"\x00" in data[:4096]:
                continue
            raw_text = data.decode("utf-8-sig", errors="ignore")

        for cfg, rx in matching_rules:
            use_stripped = bool(cfg.get("scanStrippedCode", True)) and analysis is not None
            haystack = analysis.stripped_code if use_stripped and analysis is not None else raw_text
            newlines = _build_newline_offsets(haystack)
            pat_id = str(cfg.get("id") or "forbidden-pattern")
            remediation = str(cfg.get("remediation") or REMEDIATIONS["forbidden_pattern"])
            for match in rx.finditer(haystack):
                line_no = _offset_to_line(newlines, match.start())
                violations.append({
                    "rule": "forbidden_pattern",
                    "patternId": pat_id,
                    "path": rel,
                    "line": line_no,
                    "message": f"Forbidden pattern '{pat_id}' matched in '{rel}' at line {line_no}.",
                    "remediation": remediation,
                })
    return violations


def _tighten_fn_ratchet(
    old_functions: dict[str, Any],
    agg_by_key: dict[str, dict[str, Any]],
    unparseable_paths: set[str],
    budgets: dict[str, int],
) -> dict[str, dict[str, int]]:
    new_fns: dict[str, dict[str, int]] = {}
    for fn_key, old_m in sorted(old_functions.items()):
        if not isinstance(old_m, dict):
            continue
        rel_part = fn_key.split("::", 1)[0]
        if rel_part in unparseable_paths:
            new_fns[fn_key] = {k: int(v) for k, v in old_m.items()}
            continue
        agg = agg_by_key.get(fn_key)
        if agg is None:
            continue
        kept_m: dict[str, int] = {}
        for metric in ("lines", "params", "depth", "branches"):
            if metric not in old_m:
                continue
            limit = _fn_budget_for_metric(budgets, agg["is_component"], metric)
            if agg[metric] > limit:
                kept_m[metric] = min(int(old_m[metric]), agg[metric])
        if kept_m:
            new_fns[fn_key] = kept_m
    return new_fns


def tighten_ratchet_down(
    analyses: list[FileAnalysis], config: dict[str, Any]
) -> tuple[dict[str, dict[str, Any]], bool]:
    old = config["ratchet"]
    budgets = config["budgets"]
    exempt = config["fileLineExemptGlobs"]
    anti = config["antiBypass"]
    by_path = {a.rel_path: a for a in analyses}
    unparseable = {a.rel_path for a in analyses if a.syntax_error is not None}
    agg_by_key = {
        f"{a.rel_path}::{sym}": agg
        for a in analyses
        for sym, agg in _aggregate_file_functions(a.functions).items()
    }

    new_files: dict[str, int] = {}
    for rel, old_v in sorted(old["fileLines"].items()):
        if rel in unparseable:
            new_files[rel] = int(old_v)
            continue
        item = by_path.get(rel)
        if item is not None and not matches_any_glob(rel, exempt) and item.lines > budgets["maxFileLines"]:
            new_files[rel] = min(int(old_v), item.lines)

    new_any: dict[str, int] = {}
    for rel, old_v in sorted(old["explicitAnyByFile"].items()):
        if not anti["trackExplicitAny"] or rel in unparseable:
            new_any[rel] = int(old_v)
            continue
        item = by_path.get(rel)
        if item is not None and item.ext in (".ts", ".tsx") and len(item.explicit_any_lines) > 0:
            new_any[rel] = min(int(old_v), len(item.explicit_any_lines))

    new_supp: dict[str, int] = {}
    for rel, old_v in sorted(old["suppressionsByFile"].items()):
        if not anti["forbidDisableComments"] or rel in unparseable:
            new_supp[rel] = int(old_v)
            continue
        item = by_path.get(rel)
        if item is not None and len(item.suppression_lines) > 0:
            new_supp[rel] = min(int(old_v), len(item.suppression_lines))

    new_fns = _tighten_fn_ratchet(old["functions"], agg_by_key, unparseable, budgets)
    tightened = {
        "fileLines": new_files,
        "explicitAnyByFile": new_any,
        "suppressionsByFile": new_supp,
        "functions": new_fns,
    }
    return tightened, tightened != old


# ---------------------------------------------------------------------------
# Public Engine Operations (`inspect_repository`, `init_config`, `verify_repository`)
# ---------------------------------------------------------------------------

def inspect_repository(
    repo_root: Path,
    *,
    config_path: Path | None = None,
    config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    resolved_root = repo_root.resolve()
    cfg_path = _resolve_config_path(resolved_root, config_path)
    inferred_cfg, _ = infer_repository_config(resolved_root)
    if config is not None:
        config_present = True
        active_cfg = _merge_config(config)
    else:
        _assert_contained_in_repo(cfg_path, resolved_root)
        config_present = cfg_path.is_file()
        active_cfg = _merge_config(_load_config_file(cfg_path, repo_root=resolved_root)) if config_present else inferred_cfg

    rel_files = list_repo_files(resolved_root, active_cfg["ignoreGlobs"])
    analyses = analyze_source_files(resolved_root, rel_files)
    counts = {lang: 0 for lang in LANGUAGE_ORDER}
    for item in analyses:
        counts[item.language] = counts.get(item.language, 0) + 1
    detected_langs = [lang for lang in LANGUAGE_ORDER if counts.get(lang, 0) > 0]
    active_counts = {lang: counts[lang] for lang in detected_langs}

    top_files = sorted(analyses, key=lambda a: (-a.lines, a.rel_path))[:10]
    all_fns = [(a.rel_path, fn) for a in analyses for fn in a.functions]
    top_fns = sorted(all_fns, key=lambda pair: (-pair[1].lines, -pair[1].branches, pair[0], pair[1].symbol))[:10]
    potential_ratchet = build_ratchet_from_analyses(analyses, active_cfg)

    return {
        "ok": True,
        "configPresent": config_present,
        "configPath": str(cfg_path),
        "languages": detected_langs,
        "fileCounts": active_counts,
        "totalSourceFiles": len(analyses),
        "totalRepoFiles": len(rel_files),
        "suggestedLayerRules": inferred_cfg["layerRules"],
        "suggestedFileLineExemptGlobs": inferred_cfg["fileLineExemptGlobs"],
        "metrics": {
            "totalLines": sum(a.lines for a in analyses),
            "totalFunctions": sum(len(a.functions) for a in analyses),
            "explicitAnyCount": sum(len(a.explicit_any_lines) for a in analyses),
            "suppressionCount": sum(len(a.suppression_lines) for a in analyses),
            "emptyCatchCount": sum(len(a.empty_catch_lines) for a in analyses),
            "rustUnwrapCount": sum(len(a.rust_unwrap_lines) for a in analyses),
            "filesOverLineBudget": len(potential_ratchet["fileLines"]),
            "functionsOverBudget": len(potential_ratchet["functions"]),
        },
        "hotspots": {
            "largestFiles": [{"path": a.rel_path, "lines": a.lines} for a in top_files],
            "largestFunctions": [
                {
                    "path": rel,
                    "symbol": fn.symbol,
                    "line": fn.line,
                    "lines": fn.lines,
                    "params": fn.params,
                    "depth": fn.depth,
                    "branches": fn.branches,
                }
                for rel, fn in top_fns
            ],
        },
    }


def init_config(
    repo_root: Path,
    *,
    config_path: Path | None = None,
    write_ratchet: bool = False,
    force: bool = False,
) -> dict[str, Any]:
    resolved_root = repo_root.resolve()
    cfg_path = _resolve_config_path(resolved_root, config_path)
    _assert_contained_in_repo(cfg_path, resolved_root)
    if cfg_path.exists() and not force:
        raise FileExistsError(f"Config already exists at {cfg_path} (pass --force to overwrite).")

    cfg, rel_files = infer_repository_config(resolved_root)
    if write_ratchet:
        analyses = analyze_source_files(resolved_root, rel_files)
        cfg["ratchet"] = build_ratchet_from_analyses(analyses, cfg)
    write_json_atomic(cfg_path, cfg, repo_root=resolved_root)
    return {
        "ok": True,
        "configPath": str(cfg_path),
        "wroteRatchet": write_ratchet,
        "config": cfg,
    }


def verify_repository(
    repo_root: Path,
    *,
    config_path: Path | None = None,
    config: dict[str, Any] | None = None,
    update_ratchet_down: bool = False,
) -> dict[str, Any]:
    resolved_root = repo_root.resolve()
    explicit_cfg = config_path is not None
    cfg_path = _resolve_config_path(resolved_root, config_path)

    raw_cfg: dict[str, Any] | None = None
    if config is not None:
        cfg = _merge_config(config)
    else:
        _assert_contained_in_repo(cfg_path, resolved_root)
        if cfg_path.is_file():
            raw_cfg = _load_config_file(cfg_path, repo_root=resolved_root)
            cfg = _merge_config(raw_cfg)
        elif explicit_cfg:
            raise FileNotFoundError(f"Config file not found: {cfg_path}")
        else:
            cfg, _ = infer_repository_config(resolved_root)

    rel_files = list_repo_files(resolved_root, cfg["ignoreGlobs"])
    analyses = analyze_source_files(resolved_root, rel_files)
    by_path = {a.rel_path: a for a in analyses}

    violations: list[dict[str, Any]] = []
    for item in analyses:
        violations.extend(_check_layer_rules(item, cfg["layerRules"]))
        violations.extend(_check_file_budgets_and_antibypass(item, cfg))
    violations.extend(_check_forbidden_patterns(resolved_root, rel_files, by_path, cfg["forbiddenPatterns"]))

    ratchet_updated = False
    if update_ratchet_down and raw_cfg is not None and not violations:
        tightened, changed = tighten_ratchet_down(analyses, cfg)
        if changed:
            updated_raw = dict(raw_cfg)
            updated_raw["ratchet"] = tightened
            write_json_atomic(cfg_path, updated_raw, repo_root=resolved_root)
            ratchet_updated = True

    return {
        "ok": len(violations) == 0,
        "scannedSourceFiles": len(analyses),
        "scannedRepoFiles": len(rel_files),
        "ratchetUpdated": ratchet_updated,
        "violationCount": len(violations),
        "violations": violations,
    }


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------

def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Polyglot architecture boundaries, code complexity budgets, anti-bypass & ratchet gate.",
    )
    sub = parser.add_subparsers(dest="subcommand", required=True)

    p_inspect = sub.add_parser("inspect", help="Inspect repository languages, layout, metrics, and hotspots.")
    p_inspect.add_argument("--repo", type=Path, default=Path("."), help="Repository root directory")
    p_inspect.add_argument("--config", type=Path, default=None, help="Optional path to code-health.json")
    p_inspect.add_argument("--json", action="store_true", help="Emit JSON output")

    p_init = sub.add_parser("init", help="Generate code-health.json with auto-detected layout and optional ratchet.")
    p_init.add_argument("--repo", type=Path, default=Path("."), help="Repository root directory")
    p_init.add_argument("--config", type=Path, default=None, help="Output path for code-health.json")
    p_init.add_argument("--write-ratchet", action="store_true", help="Record current debt ceilings in ratchet")
    p_init.add_argument("--force", action="store_true", help="Overwrite existing non-symlinked config")
    p_init.add_argument("--json", action="store_true", help="Emit JSON output")

    p_verify = sub.add_parser("verify", help="Verify all architectural, complexity, and anti-bypass rules.")
    p_verify.add_argument("--repo", type=Path, default=Path("."), help="Repository root directory")
    p_verify.add_argument("--config", type=Path, default=None, help="Optional path to code-health.json")
    p_verify.add_argument(
        "--update-ratchet-down",
        action="store_true",
        help="Tighten and prune lowered ratchet ceilings when verification passes",
    )
    p_verify.add_argument("--json", action="store_true", help="Emit JSON output")
    return parser


def _print_human_result(cmd: str, result: dict[str, Any]) -> None:
    if cmd == "inspect":
        langs = ", ".join(result["languages"]) or "none"
        m = result["metrics"]
        print(
            f"Languages: {langs} | Source files: {result['totalSourceFiles']} | "
            f"Lines: {m['totalLines']} | Functions: {m['totalFunctions']}"
        )
        return
    if cmd == "init":
        print(f"Initialized code health config at {result['configPath']}")
        return
    if result["ok"]:
        suffix = " (ratchet tightened)" if result["ratchetUpdated"] else ""
        print(f"Code health checks passed ({result['scannedSourceFiles']} source file(s) scanned){suffix}.")
        return
    print(f"Code health verification failed with {result['violationCount']} violation(s):", file=sys.stderr)
    for v in result["violations"]:
        print(f"  - [{v['rule']}] {v['path']}:{v['line']}: {v['message']}", file=sys.stderr)
        print(f"    Remediation: {v['remediation']}", file=sys.stderr)


def main(argv: list[str] | None = None) -> int:
    parser = _build_arg_parser()
    args = parser.parse_args(argv)
    try:
        if args.subcommand == "inspect":
            res = inspect_repository(args.repo, config_path=args.config)
        elif args.subcommand == "init":
            res = init_config(
                args.repo,
                config_path=args.config,
                write_ratchet=args.write_ratchet,
                force=args.force,
            )
        else:
            res = verify_repository(
                args.repo,
                config_path=args.config,
                update_ratchet_down=args.update_ratchet_down,
            )
    except (ValueError, FileExistsError, FileNotFoundError, OSError, json.JSONDecodeError) as exc:
        if args.json:
            print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False, indent=2))
        else:
            print(f"Error: {exc}", file=sys.stderr)
        return 1

    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        _print_human_result(args.subcommand, res)
    return 0 if res.get("ok", False) else 1


if __name__ == "__main__":
    raise SystemExit(main())
