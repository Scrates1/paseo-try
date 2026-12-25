#!/usr/bin/env python3
"""Deterministic TLA+ / everystate formal verification & trace conformance gate.

Zero external dependencies (Python 3.8+ standard library only).
Enforces:
  1. Clean safety (-workers auto) & liveness (single-worker) model checking with
     minimum distinct-state floors (blocks vacuous 0-state Init specs).
  2. Exact-property broken-mutation checks (exit code + status + violated property
     name, blocking accidental TypeOK false-positives).
  3. Runtime-only trace conformance (everystate conform) with ignored == 0,
     canonical producer validation (shell=False, zero static trace files),
     per-step cryptographic nonce/chain attestation, strict 17-variable state
     schema + type checks, and 100% non-Terminated Next action coverage.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

EXIT_GATE = 2
EXIT_TOOL_MISSING = 127
FORBIDDEN_SHELL_TOKENS = (";", "&&", "||", "|", ">", "<")
REQUIRED_SCENARIOS = frozenset(
    {
        "child-detach-graduate",
        "child-wake-parent-graduate",
        "out-of-order-admissions-abort-claim",
        "phase-b-late-turn-abort",
        "stall-admission-pause",
        "fault-error-pause",
        "cancel-intent",
        "symlink-failure-graduate",
        "moving-persist-late-turn",
        "move-error-release-fences",
    }
)
BOOL_VARS = frozenset(
    {
        "childDetached",
        "childWorktreeOpen",
        "pendingNotif",
        "admSlot1",
        "admSlot2",
        "claimDirty",
        "fsMoveFenceHeld",
        "symlinkFailed",
        "symlinkPreserved",
        "aliasPublished",
        "committedWhileBusy",
        "committedOnError",
    }
)
ENUM_VARS: Dict[str, Set[str]] = {
    "parentState": {"idle", "running", "finished_attention", "closed", "error"},
    "childState": {"none", "running", "closed", "error"},
    "schedState": {
        "none",
        "armed",
        "settling",
        "claiming",
        "archiving",
        "moving",
        "opening",
        "paused",
        "graduated",
        "canceled",
    },
    "stowFenceHeld": {"none", "graduate", "external"},
}
WITNESS_KEYS = (
    "lifecycleEmissionCount",
    "onAgentCreateBeforeCalls",
    "onAgentCreateCompleteCalls",
    "onActivityHintCalls",
    "tickCalls",
    "scheduleCalls",
    "cancelCalls",
)


class SpecGuardError(Exception):
    """Raised when a formal verification contract or input check fails."""

    def __init__(self, message: str, code: int = EXIT_GATE) -> None:
        super().__init__(message)
        self.code = code


def write_text_atomic(path: Path, content: str, mode: int = 0o644) -> None:
    if path.is_symlink():
        raise SpecGuardError(f"refusing to overwrite symlinked file: {path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_raw = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp_path = Path(tmp_raw)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        if os.name != "nt":
            os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
    except Exception:
        if tmp_path.exists():
            tmp_path.unlink()
        raise


def find_everystate(explicit: Optional[str] = None) -> Optional[str]:
    if explicit:
        cand = Path(explicit).expanduser()
        if cand.is_file() and os.access(str(cand), os.X_OK):
            return str(cand.resolve())
        return shutil.which(explicit)
    found = shutil.which("everystate")
    if found:
        return found
    home = Path.home()
    for rel in (".local/bin/everystate", ".cargo/bin/everystate"):
        cand = home / rel
        if cand.is_file() and os.access(str(cand), os.X_OK):
            return str(cand)
    return None


def require_everystate(explicit: Optional[str] = None) -> str:
    binary = find_everystate(explicit)
    if not binary:
        raise SpecGuardError(
            "everystate binary not found on PATH (checked PATH, ~/.local/bin, ~/.cargo/bin)",
            code=EXIT_TOOL_MISSING,
        )
    return binary


def resolve_contained_file(repo_root: Path, rel_or_abs: str, label: str) -> Path:
    root = repo_root.resolve()
    raw = Path(rel_or_abs)
    cand = raw if raw.is_absolute() else (root / raw)
    if cand.is_symlink():
        raise SpecGuardError(f"refusing symlinked {label}: {rel_or_abs}")
    resolved = cand.resolve()
    try:
        resolved.relative_to(root)
    except ValueError as exc:
        raise SpecGuardError(f"{label} escapes repository root ({root}): {rel_or_abs}") from exc
    if not resolved.is_file():
        raise SpecGuardError(f"{label} not found: {rel_or_abs}")
    return resolved


TLA_SECTION_BOUNDARY_RE = re.compile(
    r"(?m)^[ \t]*(?:(?:VARIABLE|VARIABLES|CONSTANT|CONSTANTS|ASSUME|THEOREM|AXIOM|LEMMA|COROLLARY|PROPOSITION|INSTANCE|EXTENDS)\b|----+.*|====+.*)"
)
TLA_OPERATOR_HEADER_RE = re.compile(
    r"(?m)^[ \t]*(?:LOCAL[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:\(([^)\n]*)\))?[ \t]*==(?!=)[ \t]*"
)
TLA_PURE_BUILTINS: Set[str] = {
    "TRUE",
    "FALSE",
    "BOOLEAN",
    "Nat",
    "Int",
    "STRING",
    "SUBSET",
    "UNION",
    "DOMAIN",
    "UNCHANGED",
    "EXCEPT",
    "Len",
    "Seq",
    "Head",
    "Tail",
    "Append",
    "SubSeq",
    "SelectSeq",
    "Cardinality",
    "IsFiniteSet",
}


class TlaOperatorDef:
    def __init__(self, name: str, params: List[str], body: str) -> None:
        self.name = name
        self.params = params
        self.body = body


def strip_tla_comments(text: str) -> str:
    out: List[str] = []
    depth = i = 0
    quoted = line = False
    while i < len(text):
        ch = text[i]
        pair = text[i:i+2]
        i += 1
        if line:
            if ch in "\r\n":
                line = False
                out.append(ch)
        elif quoted:
            out.append(ch)
            if ch == "\\" and i < len(text):
                out.append(text[i])
                i += 1
            elif ch == '"':
                quoted = False
        elif pair == "(*":
            depth += 1
            out.append(" ")
            i += 1
        elif depth:
            if pair == "*)":
                depth -= 1
                i += 1
            elif ch in "\r\n":
                out.append(ch)
        elif pair == "\\*":
            line = True
            i += 1
        else:
            quoted = ch == '"'
            out.append(ch)
    if depth or quoted:
        raise SpecGuardError("unterminated TLA+ comment or string")
    return "".join(out)


def strip_tla_string_literals(text: str) -> str:
    return re.sub(r'"(?:\\.|[^"\\])*"', '""', text)


def _find_next_tla_boundary(clean_text: str, start_pos: int) -> int:
    end_pos = len(clean_text)
    op_m = TLA_OPERATOR_HEADER_RE.search(clean_text, start_pos)
    if op_m is not None and op_m.start() < end_pos:
        end_pos = op_m.start()
    sec_m = TLA_SECTION_BOUNDARY_RE.search(clean_text, start_pos)
    if sec_m is not None and sec_m.start() < end_pos:
        end_pos = sec_m.start()
    return end_pos


def parse_tla_declared_symbols(clean_text: str, keyword_pattern: str) -> List[str]:
    names: List[str] = []
    kw_re = re.compile(rf"(?m)^[ \t]*(?:{keyword_pattern})\b[ \t]*")
    for match in kw_re.finditer(clean_text):
        end_pos = _find_next_tla_boundary(clean_text, match.end())
        chunk = clean_text[match.end() : end_pos]
        cleaned_chunk = re.sub(r"\([^)]*\)", "", chunk)
        for tok in cleaned_chunk.replace("\n", " ").split(","):
            ident = tok.strip()
            if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", ident):
                names.append(ident)
    return names


def parse_spec_variables(spec_path: Path) -> List[str]:
    clean_text = strip_tla_comments(spec_path.read_text(encoding="utf-8"))
    names = parse_tla_declared_symbols(clean_text, "VARIABLE|VARIABLES")
    if not names:
        raise SpecGuardError(f"failed to parse VARIABLES block from {spec_path}")
    return names


def parse_tla_operators(clean_text: str) -> Dict[str, TlaOperatorDef]:
    headers = list(TLA_OPERATOR_HEADER_RE.finditer(clean_text))
    ops: Dict[str, TlaOperatorDef] = {}
    for idx, match in enumerate(headers):
        name = match.group(1)
        raw_params = match.group(2) or ""
        params = [
            re.sub(r"\([^)]*\)", "", p).strip()
            for p in raw_params.split(",")
            if p.strip()
        ]
        start = match.end()
        next_op_start = headers[idx + 1].start() if idx + 1 < len(headers) else len(clean_text)
        sec_m = TLA_SECTION_BOUNDARY_RE.search(clean_text, start)
        end = min(next_op_start, sec_m.start()) if sec_m is not None else next_op_start
        ops[name] = TlaOperatorDef(name, params, strip_tla_string_literals(clean_text[start:end]))
    return ops


def parse_tla_operator_bodies(clean_text: str) -> Dict[str, str]:
    return {name: op.body for name, op in parse_tla_operators(clean_text).items()}


def _split_top_level_args(arg_str: str) -> List[str]:
    args: List[str] = []
    depth = 0
    cur: List[str] = []
    i = 0
    while i < len(arg_str):
        ch = arg_str[i]
        if arg_str[i : i + 2] == "<<":
            depth += 1
            cur.append("<<")
            i += 2
            continue
        if arg_str[i : i + 2] == ">>":
            depth = max(0, depth - 1)
            cur.append(">>")
            i += 2
            continue
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth = max(0, depth - 1)
        elif ch == "," and depth == 0:
            args.append("".join(cur).strip())
            cur = []
            i += 1
            continue
        cur.append(ch)
        i += 1
    tail = "".join(cur).strip()
    if tail or args:
        args.append(tail)
    return args


def _extract_balanced_calls(expr: str) -> Tuple[List[Tuple[str, List[str]]], str]:
    calls: List[Tuple[str, List[str]]] = []
    stripped_out: List[str] = []
    ident_re = re.compile(r"(?<!\\)\b([A-Za-z_][A-Za-z0-9_]*)[ \t]*\(")
    pos = 0
    while pos < len(expr):
        m = ident_re.search(expr, pos)
        if m is None:
            stripped_out.append(expr[pos:])
            break
        stripped_out.append(expr[pos : m.start()])
        callee = m.group(1)
        open_idx = m.end() - 1
        depth = 1
        j = open_idx + 1
        while j < len(expr) and depth > 0:
            if expr[j] == "(":
                depth += 1
            elif expr[j] == ")":
                depth -= 1
            j += 1
        if depth != 0:
            return calls, expr
        inner = expr[open_idx + 1 : j - 1]
        calls.append((callee, _split_top_level_args(inner) if inner.strip() else []))
        stripped_out.append(" ")
        pos = j
    return calls, "".join(stripped_out)


def _extract_quantifier_bound_vars(expr: str) -> Set[str]:
    bound: Set[str] = set()
    for m in re.finditer(r"\\[AE]\b([^:]+):", expr):
        header = re.split(r"\\in\b", m.group(1))[0]
        for tok in header.replace("<<", " ").replace(">>", " ").split(","):
            ident = tok.strip()
            if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", ident):
                bound.add(ident)
    return bound


def _has_forbidden_action_syntax(expr: str) -> bool:
    if "'" in expr:
        return True
    if re.search(r"\b(?:IF|THEN|ELSE|CASE|OTHER|CHOOSE)\b", expr) is not None:
        return True
    remaining = re.sub(r"\bUNCHANGED\s+vars\b", " ", expr)
    return re.search(r"\b(?:UNCHANGED|vars)\b", remaining) is not None


def _is_pure_value_or_guard_expr(
    expr: str,
    ops: Dict[str, TlaOperatorDef],
    allowed_symbols: Set[str],
    stack: Set[str],
) -> bool:
    if _has_forbidden_action_syntax(expr):
        return False
    local_allowed = allowed_symbols | _extract_quantifier_bound_vars(expr)
    calls, remainder = _extract_balanced_calls(expr)
    for callee, args in calls:
        op = ops.get(callee)
        if op is None or callee == "vars" or callee in stack or len(args) != len(op.params):
            return False
        for arg in args:
            if not _is_pure_value_or_guard_expr(arg, ops, local_allowed, stack):
                return False
        if not _is_pure_value_or_guard_expr(
            op.body,
            ops,
            allowed_symbols | set(op.params),
            stack | {callee},
        ):
            return False
    no_backslash_ops = re.sub(r"\\[A-Za-z]+", " ", remainder)
    no_record_fields = re.sub(r"\[[A-Za-z_][A-Za-z0-9_]*[ \t]*\|->", "[ |->", no_backslash_ops)
    no_dot_fields = re.sub(r"\.[A-Za-z_][A-Za-z0-9_]*", " ", no_record_fields)
    for ident in re.findall(r"\b([A-Za-z_][A-Za-z0-9_]*)\b", no_dot_fields):
        if ident == "vars" or ident in TLA_PURE_BUILTINS or ident in local_allowed:
            continue
        op = ops.get(ident)
        if op is None or ident in stack:
            return False
        if not _is_pure_value_or_guard_expr(
            op.body,
            ops,
            allowed_symbols | set(op.params),
            stack | {ident},
        ):
            return False
    return True


def _split_top_level_boolean_ops(expr: str, token: str) -> List[str]:
    parts: List[str] = []
    depth = 0
    quant_colon_active = False
    cur: List[str] = []
    i = 0
    n = len(expr)
    while i < n:
        if expr[i : i + 2] in ("\\A", "\\E") and (i + 2 == n or not expr[i + 2].isalnum()):
            if depth == 0:
                quant_colon_active = True
        if expr[i : i + 2] == "<<":
            depth += 1
            cur.append("<<")
            i += 2
            continue
        if expr[i : i + 2] == ">>":
            depth = max(0, depth - 1)
            cur.append(">>")
            i += 2
            continue
        ch = expr[i]
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth = max(0, depth - 1)
        elif depth == 0 and expr[i : i + 2] == token:
            if token == "\\/" and quant_colon_active:
                pass
            else:
                if token == "/\\":
                    quant_colon_active = False
                parts.append("".join(cur).strip())
                cur = []
                i += 2
                continue
        cur.append(ch)
        i += 1
    parts.append("".join(cur).strip())
    return [p for p in parts if p]


def _unwrap_outer_parens(expr: str) -> str:
    s = expr.strip()
    while s.startswith("(") and s.endswith(")"):
        depth = 0
        matched_end = False
        for idx, ch in enumerate(s):
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0 and idx < len(s) - 1:
                    matched_end = False
                    break
                if depth == 0 and idx == len(s) - 1:
                    matched_end = True
        if not matched_end:
            break
        s = s[1:-1].strip()
    return s


def _quantifier_requires_body(expr: str, header: str) -> bool:
    # A universal over an empty set is true even when vars change. Prove
    # nonemptiness only for a single binding over a simple enumeration.
    return expr.startswith("\\E") or re.fullmatch(
        r'\s*\w+\s*\\in\s*\{\s*(?:\w+|"")(?:\s*,\s*(?:\w+|""))*\s*\}\s*', header
    ) is not None


def _guarantees_unconditional_unchanged_vars(
    expr: str,
    ops: Dict[str, TlaOperatorDef],
    allowed_symbols: Set[str],
    stack: Set[str],
) -> bool:
    s = _unwrap_outer_parens(expr)
    if not s or not _is_pure_value_or_guard_expr(s, ops, allowed_symbols, stack):
        return False
    if re.fullmatch(r"UNCHANGED\s+vars", s):
        return True
    m_quant = re.match(r"^\\[EA]\b([^:]+):([\s\S]+)$", s)
    if m_quant is not None:
        if not _quantifier_requires_body(s, m_quant.group(1)):
            return False
        q_vars = _extract_quantifier_bound_vars(s)
        return _guarantees_unconditional_unchanged_vars(m_quant.group(2), ops, allowed_symbols | q_vars, stack)
    or_parts = _split_top_level_boolean_ops(s, "\\/")
    if len(or_parts) > 1:
        return all(_guarantees_unconditional_unchanged_vars(p, ops, allowed_symbols, stack) for p in or_parts)
    and_parts = _split_top_level_boolean_ops(s, "/\\")
    if len(and_parts) > 1:
        return any(_guarantees_unconditional_unchanged_vars(p, ops, allowed_symbols, stack) for p in and_parts)
    m_ident = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)", s)
    if m_ident is not None:
        callee = m_ident.group(1)
        op = ops.get(callee)
        if op is None or op.params or callee in stack:
            return False
        return _guarantees_unconditional_unchanged_vars(op.body, ops, allowed_symbols, stack | {callee})
    calls, rem = _extract_balanced_calls(s)
    if len(calls) == 1 and not rem.strip():
        callee, args = calls[0]
        op = ops.get(callee)
        if op is None or len(args) != len(op.params) or callee in stack:
            return False
        return _guarantees_unconditional_unchanged_vars(
            op.body,
            ops,
            allowed_symbols | set(op.params),
            stack | {callee},
        )
    return False


def find_stuttering_operators(clean_text: str) -> Set[str]:
    ops = parse_tla_operators(clean_text)
    base_symbols = set(parse_tla_declared_symbols(clean_text, "CONSTANT|CONSTANTS")) | set(
        parse_tla_declared_symbols(clean_text, "VARIABLE|VARIABLES")
    )
    stuttering: Set[str] = set()
    for name, op in ops.items():
        if name in ("Init", "Next", "Spec", "LiveSpec", "vars") or op.params:
            continue
        if _guarantees_unconditional_unchanged_vars(op.body, ops, base_symbols, {name}):
            stuttering.add(name)
    return stuttering


def _is_readonly_state_predicate(
    expr: str,
    ops: Dict[str, TlaOperatorDef],
    allowed_symbols: Set[str],
    stack: Set[str],
) -> bool:
    if "'" in expr:
        return False
    if re.search(r"\bUNCHANGED\b", expr) is not None:
        return False
    local_allowed = allowed_symbols | _extract_quantifier_bound_vars(expr)
    calls, remainder = _extract_balanced_calls(expr)
    for callee, args in calls:
        op = ops.get(callee)
        if op is None or callee == "vars" or callee in stack or len(args) != len(op.params):
            return False
        for arg in args:
            if not _is_readonly_state_predicate(arg, ops, local_allowed, stack):
                return False
        if not _is_readonly_state_predicate(
            op.body,
            ops,
            allowed_symbols | set(op.params),
            stack | {callee},
        ):
            return False
    no_backslash_ops = re.sub(r"\\[A-Za-z]+", " ", remainder)
    no_record_fields = re.sub(r"\[[A-Za-z_][A-Za-z0-9_]*[ \t]*\|->", "[ |->", no_backslash_ops)
    no_dot_fields = re.sub(r"\.[A-Za-z_][A-Za-z0-9_]*", " ", no_record_fields)
    for ident in re.findall(r"\b([A-Za-z_][A-Za-z0-9_]*)\b", no_dot_fields):
        if ident in TLA_PURE_BUILTINS or ident in local_allowed or ident in ("IF", "THEN", "ELSE", "CASE", "OTHER", "CHOOSE"):
            continue
        if ident == "vars":
            return False
        op = ops.get(ident)
        if op is None or ident in stack:
            return False
        if not _is_readonly_state_predicate(
            op.body,
            ops,
            allowed_symbols | set(op.params),
            stack | {ident},
        ):
            return False
    return True


def _parse_top_level_if_then_else(expr: str) -> Optional[Tuple[str, str, str]]:
    s = expr.strip()
    if re.match(r"^IF\b", s) is None:
        return None
    tokens = list(re.finditer(r"<<|>>|[()\[\]{}]|\b(?:IF|THEN|ELSE)\b", s))
    depth = 0
    if_depth = 0
    then_span: Optional[Tuple[int, int]] = None
    else_span: Optional[Tuple[int, int]] = None
    for idx, m in enumerate(tokens):
        tok = m.group(0)
        if tok in ("<<", "(", "[", "{"):
            depth += 1
        elif tok in (">>", ")", "]", "}"):
            depth = max(0, depth - 1)
        elif depth == 0:
            if tok == "IF":
                if_depth += 1
            elif tok == "THEN":
                if if_depth == 1 and then_span is None:
                    then_span = (m.start(), m.end())
            elif tok == "ELSE":
                if if_depth == 1 and then_span is not None:
                    else_span = (m.start(), m.end())
                    break
                if_depth = max(1, if_depth - 1)
    if then_span is None or else_span is None:
        return None
    cond_expr = s[2 : then_span[0]].strip()
    then_expr = s[then_span[1] : else_span[0]].strip()
    else_expr = s[else_span[1] :].strip()
    return (cond_expr, then_expr, else_expr)


def _collect_next_disjunct_actions(
    expr: str,
    ops: Dict[str, TlaOperatorDef],
    allowed_symbols: Set[str],
    can_skip_stutter: bool = True,
) -> Set[str]:
    s = _unwrap_outer_parens(expr)
    if s.startswith(("\\/", "/\\")):
        s = _unwrap_outer_parens(s[2:])
    if not s:
        raise SpecGuardError("unrecognized empty Next branch")
    m_quant = re.match(r"^\\[EA]\b([^:]+):([\s\S]+)$", s)
    if m_quant is not None:
        q_vars = _extract_quantifier_bound_vars(s)
        domain = re.split(r"\\in\b", m_quant.group(1), maxsplit=1)
        if len(domain) > 1 and not _is_readonly_state_predicate(domain[1], ops, allowed_symbols, set()):
            raise SpecGuardError(f"unrecognized or unnamed Next domain: {s}")
        return _collect_next_disjunct_actions(
            m_quant.group(2), ops, allowed_symbols | q_vars,
            can_skip_stutter and _quantifier_requires_body(s, m_quant.group(1)),
        )
    or_parts = _split_top_level_boolean_ops(s, "\\/")
    if len(or_parts) > 1:
        out: Set[str] = set()
        for part in or_parts:
            out |= _collect_next_disjunct_actions(part, ops, allowed_symbols, can_skip_stutter)
        return out
    if _guarantees_unconditional_unchanged_vars(s, ops, allowed_symbols, set()):
        if not can_skip_stutter:
            raise SpecGuardError(f"unnamed Next branch with possibly empty universal domain: {s}")
        return set()
    ite = _parse_top_level_if_then_else(s)
    if ite is not None:
        cond, then_expr, else_expr = ite
        if not _is_readonly_state_predicate(cond, ops, allowed_symbols, set()):
            raise SpecGuardError(f"unrecognized or unnamed Next condition: {s}")
        out_ite = _collect_next_disjunct_actions(then_expr, ops, allowed_symbols) | _collect_next_disjunct_actions(
            else_expr, ops, allowed_symbols
        )
        if not out_ite:
            raise SpecGuardError(f"unrecognized or unnamed state-changing Next IF/THEN/ELSE branch: {s}")
        return out_ite
    and_parts = _split_top_level_boolean_ops(s, "/\\")
    if len(and_parts) > 1:
        out_and: Set[str] = set()
        for part in and_parts:
            p_unwrapped = _unwrap_outer_parens(part)
            if not p_unwrapped:
                continue
            if _is_readonly_state_predicate(p_unwrapped, ops, allowed_symbols, set()):
                continue
            if _guarantees_unconditional_unchanged_vars(p_unwrapped, ops, allowed_symbols, set()):
                continue
            out_and |= _collect_next_disjunct_actions(p_unwrapped, ops, allowed_symbols)
        if not out_and:
            raise SpecGuardError(f"unrecognized or unnamed state-changing Next conjunction branch: {s}")
        return out_and
    m_ident = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)", s)
    if m_ident is not None:
        name = m_ident.group(1)
        op = ops.get(name)
        if op is not None and not op.params and name != "vars":
            return {name}
        raise SpecGuardError(f"unrecognized or unnamed state-changing Next branch: {s}")
    calls, rem = _extract_balanced_calls(s)
    if len(calls) == 1 and not rem.strip():
        callee, args = calls[0]
        op = ops.get(callee)
        if op is not None and len(args) == len(op.params) and callee != "vars" and s.startswith(callee):
            if not any("'" in arg for arg in args):
                return {callee}
    raise SpecGuardError(f"unrecognized or unnamed state-changing Next branch: {s}")


def parse_spec_next_actions(spec_path: Path) -> Set[str]:
    clean_text = strip_tla_comments(spec_path.read_text(encoding="utf-8"))
    ops = parse_tla_operators(clean_text)
    next_op = ops.get("Next")
    if next_op is None:
        raise SpecGuardError(f"failed to parse Next == block from {spec_path}")
    base_symbols = set(parse_tla_declared_symbols(clean_text, "CONSTANT|CONSTANTS")) | set(
        parse_tla_declared_symbols(clean_text, "VARIABLE|VARIABLES")
    )
    actions = _collect_next_disjunct_actions(next_op.body, ops, base_symbols)
    if not actions:
        raise SpecGuardError(f"no non-stuttering actions parsed from Next == in {spec_path}")
    return actions


def parse_last_json_line(output: str) -> Dict[str, Any]:
    lines = [ln.strip() for ln in output.splitlines() if ln.strip()]
    for ln in reversed(lines):
        if ln.startswith("{") and ln.endswith("}"):
            try:
                parsed = json.loads(ln)
            except json.JSONDecodeError:
                continue
            if isinstance(parsed, dict):
                return parsed
    return {}


def run_everystate_cmd(cmd: Sequence[str], cwd: Path, timeout_sec: int) -> Tuple[int, str, Dict[str, Any]]:
    try:
        proc = subprocess.run(
            list(cmd),
            cwd=str(cwd),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=max(1, timeout_sec),
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise SpecGuardError(f"command timed out after {timeout_sec}s: {' '.join(cmd)}") from exc
    except OSError as exc:
        raise SpecGuardError(f"failed to execute {' '.join(cmd)}: {exc}") from exc
    combined = "\n".join(part for part in (proc.stdout, proc.stderr) if part)
    payload = parse_last_json_line(combined)
    return proc.returncode, combined, payload


def verify_clean_entry(
    binary: str,
    repo_root: Path,
    entry: Dict[str, Any],
    timeout_sec: int,
) -> Dict[str, Any]:
    label = str(entry.get("label") or entry.get("config") or "clean-spec")
    spec_path = resolve_contained_file(repo_root, str(entry["spec"]), "TLA+ spec")
    cfg_path = resolve_contained_file(repo_root, str(entry["config"]), "TLA+ config")
    mode = str(entry.get("mode") or "safety").strip().lower()
    if mode not in ("safety", "liveness"):
        raise SpecGuardError(f"invalid mode {mode!r} in {label}; expected 'safety' or 'liveness'")
    min_distinct = int(entry.get("minDistinctStates", 1))

    cmd: List[str] = [binary, "-json"]
    if mode == "safety":
        cmd.extend(["-workers", "auto"])
    cmd.extend(["-config", str(cfg_path), str(spec_path)])

    t0 = time.monotonic()
    rc, raw_out, payload = run_everystate_cmd(cmd, repo_root, timeout_sec)
    elapsed_ms = int((time.monotonic() - t0) * 1000)
    if rc != 0:
        raise SpecGuardError(f"clean spec [{label}] failed with exit {rc}: {raw_out.strip()}")
    distinct = int(payload.get("distinct", 0) or 0)
    if distinct < min_distinct:
        raise SpecGuardError(
            f"clean spec [{label}] explored only {distinct} distinct state(s) "
            f"(minimum {min_distinct}); check Init predicate for vacuous pass"
        )
    return {
        "label": label,
        "mode": mode,
        "status": "pass",
        "distinct": distinct,
        "depth": payload.get("depth"),
        "elapsedMs": elapsed_ms,
    }


def verify_mutation_entry(
    binary: str,
    repo_root: Path,
    entry: Dict[str, Any],
    timeout_sec: int,
) -> Dict[str, Any]:
    label = str(entry.get("label") or entry.get("config") or "broken-mutation")
    spec_path = resolve_contained_file(repo_root, str(entry["spec"]), "TLA+ spec")
    cfg_path = resolve_contained_file(repo_root, str(entry["config"]), "broken TLA+ config")
    want_rc = int(entry.get("expectedExitCode", 12))
    want_status = str(entry.get("expectedStatus", "invariant")).strip()
    want_prop = str(entry.get("expectedProperty") or "").strip()
    if want_status in ("invariant", "liveness") and not want_prop:
        raise SpecGuardError(
            f"broken mutation [{label}] with expectedStatus={want_status!r} must declare 'expectedProperty' "
            "to prevent accidental TypeOK false-positives"
        )

    cmd = [binary, "-json", "-config", str(cfg_path), str(spec_path)]
    t0 = time.monotonic()
    rc, raw_out, payload = run_everystate_cmd(cmd, repo_root, timeout_sec)
    elapsed_ms = int((time.monotonic() - t0) * 1000)

    got_status = str(payload.get("status") or "")
    got_prop = str(payload.get("name") or "")
    if rc != want_rc or got_status != want_status:
        raise SpecGuardError(
            f"broken mutation [{label}] expected rc={want_rc} status={want_status!r}, "
            f"got rc={rc} status={got_status!r} ({raw_out.strip()})"
        )
    if want_prop and got_prop != want_prop:
        raise SpecGuardError(
            f"broken mutation [{label}] caught WRONG property {got_prop!r} "
            f"(expected {want_prop!r}); target invariant may still be vacuous"
        )
    return {
        "label": label,
        "status": "caught",
        "exitCode": rc,
        "violationStatus": got_status,
        "violatedProperty": got_prop,
        "depth": payload.get("depth"),
        "elapsedMs": elapsed_ms,
    }


def validate_state_row(state: Dict[str, Any], declared_vars: Set[str], trace_path: Path, line_no: int) -> None:
    keys = set(state.keys())
    if keys != declared_vars:
        missing = sorted(declared_vars - keys)
        extra = sorted(keys - declared_vars)
        raise SpecGuardError(
            f"{trace_path}:{line_no} state schema mismatch (missing={missing}, extra={extra})"
        )
    for var in BOOL_VARS:
        if var in state and type(state[var]) is not bool:
            raise SpecGuardError(f"{trace_path}:{line_no} variable {var!r} must be bool, got {type(state[var]).__name__}")
    for var, allowed in ENUM_VARS.items():
        if var in state:
            val = state[var]
            if type(val) is not str or val not in allowed:
                raise SpecGuardError(f"{trace_path}:{line_no} variable {var!r} invalid enum value {val!r}")
    if "activityBudget" in state:
        budget = state["activityBudget"]
        if type(budget) is not int or budget < 0:
            raise SpecGuardError(
                f"{trace_path}:{line_no} variable 'activityBudget' must be non-negative int, got {budget!r}"
            )


def parse_trace_file(trace_path: Path, declared_vars: Optional[Set[str]] = None) -> Tuple[int, List[str], List[str]]:
    if trace_path.is_symlink() or not trace_path.is_file():
        raise SpecGuardError(f"trace file missing or symlinked: {trace_path}")
    raw_lines = [ln.strip() for ln in trace_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
    if len(raw_lines) < 2:
        raise SpecGuardError(
            f"trace {trace_path} has {len(raw_lines)} line(s); need initial state plus >= 1 transition"
        )
    actions: List[str] = []
    for idx, ln in enumerate(raw_lines):
        line_no = idx + 1
        try:
            obj = json.loads(ln)
        except json.JSONDecodeError as exc:
            raise SpecGuardError(f"invalid JSON at {trace_path}:{line_no}: {exc}") from exc
        if not isinstance(obj, dict) or not isinstance(obj.get("state"), dict):
            raise SpecGuardError(f"line {line_no} in {trace_path} must be an object containing a 'state' object")
        if idx == 0:
            if "action" in obj:
                raise SpecGuardError(f"line 1 (initial state) in {trace_path} MUST omit 'action' key")
        else:
            act = obj.get("action")
            if type(act) is not str or not act.strip():
                raise SpecGuardError(f"line {line_no} in {trace_path} must carry a non-empty string 'action'")
            actions.append(act.strip())
        if declared_vars is not None:
            validate_state_row(obj["state"], declared_vars, trace_path, line_no)
    return len(raw_lines), actions, raw_lines


def expected_step_chain(nonce: str, scenario: str, raw_lines: Sequence[str]) -> str:
    acc = "init"
    for idx, raw_line in enumerate(raw_lines):
        acc = hashlib.sha256(f"{acc}:{nonce}:{scenario}:{idx}:{raw_line}".encode("utf-8")).hexdigest()
    return acc


def validate_canonical_producer(producer: str, expected_name: str, repo_root: Path) -> List[str]:
    if not isinstance(producer, str) or not producer.strip():
        raise SpecGuardError(f"trace [{expected_name}] must declare non-empty 'producer'")
    for bad in FORBIDDEN_SHELL_TOKENS:
        if bad in producer:
            raise SpecGuardError(f"trace [{expected_name}] producer contains forbidden shell token {bad!r}: {producer}")
    tokens = shlex.split(producer)
    expected_tokens = [
        "node",
        "--experimental-strip-types",
        "tests/deferred-graduate-trace.ts",
        "--scenario",
        expected_name,
    ]
    if tokens != expected_tokens:
        raise SpecGuardError(
            f"trace [{expected_name}] producer must be canonical {expected_tokens!r}, got {tokens!r}"
        )
    resolve_contained_file(repo_root, tokens[2], "trace producer script")
    return tokens


def validate_remote_producer_cmd(producer_cmd: str, expected_name: str, repo_root: Path) -> List[str]:
    if expected_name != "remote-try-protocol-production":
        raise SpecGuardError(
            f"RemoteTryProtocol trace name must be 'remote-try-protocol-production', got {expected_name!r}"
        )
    if not isinstance(producer_cmd, str) or not producer_cmd.strip():
        raise SpecGuardError(f"trace [{expected_name}] must declare non-empty 'producerCmd'")
    for bad in FORBIDDEN_SHELL_TOKENS:
        if bad in producer_cmd:
            raise SpecGuardError(
                f"trace [{expected_name}] producerCmd contains forbidden shell token {bad!r}: {producer_cmd}"
            )
    tokens = shlex.split(producer_cmd)
    expected_tokens = [
        "node",
        "--experimental-strip-types",
        "--test",
        "tests/remote-spec-trace.test.ts",
    ]
    if tokens != expected_tokens:
        raise SpecGuardError(
            f"trace [{expected_name}] producerCmd must be canonical {expected_tokens!r}, got {tokens!r}"
        )
    resolve_contained_file(repo_root, tokens[3], "remote trace producer script")
    return tokens


def resolve_trace_producer_argv(tr: Dict[str, Any], repo_root: Path) -> Tuple[List[str], bool]:
    name = str(tr.get("name") or "").strip()
    spec_rel = str(tr.get("spec") or "").strip()
    cfg_rel = str(tr.get("config") or "").strip()
    if not spec_rel or not cfg_rel:
        raise SpecGuardError(f"trace [{name}] must declare non-empty 'spec' and 'config'")
    spec_path = resolve_contained_file(repo_root, spec_rel, "TLA+ spec")
    resolve_contained_file(repo_root, cfg_rel, "TLA+ config")
    if "producer" in tr and "producerCmd" in tr:
        raise SpecGuardError(f"trace [{name}] must not declare both 'producer' and 'producerCmd'")
    has_producer = "producer" in tr and isinstance(tr.get("producer"), str) and bool(tr["producer"].strip())
    has_producer_cmd = "producerCmd" in tr and isinstance(tr.get("producerCmd"), str) and bool(tr["producerCmd"].strip())
    if not has_producer and not has_producer_cmd:
        raise SpecGuardError(f"trace [{name}] must declare canonical 'producer' or 'producerCmd'")
    if spec_path.name == "DeferredGraduate.tla":
        if not has_producer:
            raise SpecGuardError(f"trace [{name}] targeting DeferredGraduate.tla must use 'producer', not 'producerCmd'")
        return validate_canonical_producer(str(tr["producer"]), name, repo_root), True
    if spec_path.name == "RemoteTryProtocol.tla":
        if not has_producer_cmd:
            raise SpecGuardError(
                f"trace [{name}] targeting RemoteTryProtocol.tla must use 'producerCmd', not 'producer'"
            )
        norm_cfg = cfg_rel.replace("\\", "/")
        if norm_cfg != "specs/RemoteTryProtocolTrace.cfg":
            raise SpecGuardError(
                f"trace [{name}] targeting RemoteTryProtocol.tla must use config 'specs/RemoteTryProtocolTrace.cfg', got {cfg_rel!r}"
            )
        return validate_remote_producer_cmd(str(tr["producerCmd"]), name, repo_root), False
    raise SpecGuardError(f"trace [{name}] targets unsupported TLA+ model: {spec_path.name}")


def verify_attestation(
    attest_path: Path,
    trace_path: Path,
    raw_lines: Sequence[str],
    *,
    nonce: str,
    scenario: str,
) -> Tuple[str, Dict[str, Any]]:
    if attest_path.is_symlink() or not attest_path.is_file():
        raise SpecGuardError(f"trace attestation missing or symlinked for {scenario}: {attest_path}")
    try:
        attest = json.loads(attest_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise SpecGuardError(f"invalid attestation JSON for {scenario}: {exc}") from exc
    if not isinstance(attest, dict):
        raise SpecGuardError(f"attestation root must be an object for {scenario}")
    if attest.get("nonce") != nonce:
        raise SpecGuardError(f"attestation nonce mismatch for {scenario}")
    if attest.get("scenario") != scenario:
        raise SpecGuardError(f"attestation scenario mismatch: expected {scenario!r}, got {attest.get('scenario')!r}")
    trace_sha = hashlib.sha256(trace_path.read_bytes()).hexdigest()
    if attest.get("traceSha256") != trace_sha:
        raise SpecGuardError(f"attestation traceSha256 mismatch for {scenario}")
    want_chain = expected_step_chain(nonce, scenario, raw_lines)
    if attest.get("stepChainSha256") != want_chain:
        raise SpecGuardError(f"attestation stepChainSha256 mismatch for {scenario}")
    transition_count = attest.get("transitionCount")
    if type(transition_count) is not int or transition_count != len(raw_lines) - 1:
        raise SpecGuardError(
            f"attestation transitionCount invalid for {scenario}: expected int {len(raw_lines) - 1}, got {transition_count!r}"
        )
    witness = attest.get("witnessCounts")
    if not isinstance(witness, dict):
        raise SpecGuardError(f"attestation missing witnessCounts object for {scenario}")
    for key in WITNESS_KEYS:
        if key not in witness or type(witness[key]) is not int:
            raise SpecGuardError(f"attestation witnessCounts[{key!r}] must be int for {scenario}")
    if not all(type(v) is int for v in witness.values()):
        raise SpecGuardError(f"attestation witnessCounts values must all be int for {scenario}")
    if witness["lifecycleEmissionCount"] < 1:
        raise SpecGuardError(f"attestation lifecycleEmissionCount must be >= 1 for {scenario}")
    if scenario == "out-of-order-admissions-abort-claim":
        if witness["onAgentCreateBeforeCalls"] != 2 or witness["onAgentCreateCompleteCalls"] != 2:
            raise SpecGuardError(
                f"out-of-order-admissions-abort-claim witness mismatch: {witness!r}"
            )
    return trace_sha, attest


def run_trace_producer_with_temp(
    argv: Sequence[str],
    scenario: str,
    repo_root: Path,
    timeout_sec: int,
) -> Tuple[Path, Path, str, str]:
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"spec-guard-{os.getpid()}-"))
    trace_file = tmp_dir / "trace.jsonl"
    attest_file = tmp_dir / "attest.json"
    nonce = secrets.token_hex(16)
    env = {
        k: v
        for k, v in os.environ.items()
        if k != "NODE_TEST_CONTEXT" and not k.startswith("NODE_TEST_")
    }
    env["SPEC_GUARD_TRACE_PATH"] = str(trace_file)
    env["SPEC_GUARD_TRACE_NONCE"] = nonce
    env["SPEC_GUARD_TRACE_ATTEST_PATH"] = str(attest_file)
    try:
        proc = subprocess.run(
            list(argv),
            shell=False,
            cwd=str(repo_root),
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=max(1, timeout_sec),
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise SpecGuardError(f"trace producer timed out after {timeout_sec}s: {' '.join(argv)}") from exc
    if proc.returncode != 0:
        out = (proc.stderr or proc.stdout or "").strip()
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise SpecGuardError(f"trace producer [{scenario}] failed (exit {proc.returncode}): {out}")
    return trace_file, attest_file, nonce, str(tmp_dir)


def verify_trace_conformance(
    binary: str,
    repo_root: Path,
    *,
    spec_rel: str,
    cfg_rel: str,
    trace_path: Path,
    required_actions: Sequence[str],
    timeout_sec: int,
) -> Tuple[Dict[str, Any], List[str]]:
    spec_path = resolve_contained_file(repo_root, spec_rel, "TLA+ spec")
    cfg_path = resolve_contained_file(repo_root, cfg_rel, "TLA+ config")
    declared_vars = set(parse_spec_variables(spec_path))
    if len(declared_vars) != 17:
        raise SpecGuardError(f"expected 17 VARIABLES in {spec_path.name}, got {len(declared_vars)}")
    line_count, seen_actions, raw_lines = parse_trace_file(trace_path, declared_vars)

    missing_actions = [a for a in required_actions if a not in seen_actions]
    if missing_actions:
        raise SpecGuardError(
            f"trace {trace_path} missing required action(s): {', '.join(missing_actions)} "
            f"(observed: {', '.join(sorted(set(seen_actions))) or 'none'})"
        )

    cmd = [binary, "conform", "-json", "-config", str(cfg_path), "-trace", str(trace_path), str(spec_path)]
    t0 = time.monotonic()
    rc, raw_out, payload = run_everystate_cmd(cmd, repo_root, timeout_sec)
    elapsed_ms = int((time.monotonic() - t0) * 1000)
    got_status = str(payload.get("status") or "")
    if rc != 0 or got_status != "conforms":
        raise SpecGuardError(
            f"trace conformance failed (rc={rc}, status={got_status!r}): {raw_out.strip()}"
        )
    ignored = int(payload.get("ignored", 0) or 0)
    if ignored != 0:
        raise SpecGuardError(
            f"trace conformance ignored {ignored} step(s); every emitted step must map cleanly to the spec"
        )
    candidates = int(payload.get("candidates", 1) or 0)
    if candidates < 1:
        raise SpecGuardError("trace conformance finished with 0 matching state candidates")
    return (
        {
            "status": "conforms",
            "traceLines": line_count,
            "observedActions": sorted(set(seen_actions)),
            "ignored": ignored,
            "candidates": candidates,
            "elapsedMs": elapsed_ms,
        },
        raw_lines,
    )


def load_manifest(manifest_path: Path, repo_root: Path) -> Dict[str, Any]:
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise SpecGuardError(f"manifest missing or symlinked: {manifest_path}")
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise SpecGuardError(f"invalid JSON in {manifest_path}: {exc}") from exc
    if not isinstance(data, dict):
        raise SpecGuardError(f"manifest root must be a JSON object: {manifest_path}")
    specs = data.get("specs")
    mutations = data.get("brokenMutations")
    traces = data.get("traces")
    if not isinstance(specs, list) or not specs:
        raise SpecGuardError("manifest must contain a non-empty 'specs' array")
    if not isinstance(mutations, list) or not mutations:
        raise SpecGuardError(
            "manifest must contain a non-empty 'brokenMutations' array (never trust a spec without mutation guards)"
        )
    if not isinstance(traces, list) or len(traces) < 10:
        raise SpecGuardError(f"manifest must contain at least 10 runtime traces, got {0 if not isinstance(traces, list) else len(traces)}")
    seen_names: Set[str] = set()
    deferred_names: Set[str] = set()
    for tr in traces:
        if not isinstance(tr, dict):
            raise SpecGuardError("every trace manifest entry must be a JSON object")
        if "trace" in tr:
            raise SpecGuardError(f"static 'trace' key is forbidden in manifest entry: {tr.get('name') or tr.get('label')}")
        name = tr.get("name")
        if not isinstance(name, str) or not name.strip():
            raise SpecGuardError("every trace entry must declare a non-empty string 'name'")
        if name in seen_names:
            raise SpecGuardError(f"duplicate trace scenario name in manifest: {name}")
        seen_names.add(name)
        if "producer" in tr and "producerCmd" in tr:
            raise SpecGuardError(f"trace [{name}] must not declare both 'producer' and 'producerCmd'")
        req_actions = tr.get("requiredActions")
        if (
            not isinstance(req_actions, list)
            or len(req_actions) == 0
            or any(not isinstance(a, str) or not a.strip() for a in req_actions)
        ):
            raise SpecGuardError(
                f"trace [{name}] must declare a non-empty 'requiredActions' list of non-empty strings"
            )
        _, requires_attest = resolve_trace_producer_argv(tr, repo_root)
        if requires_attest:
            deferred_names.add(name)
    missing_scenarios = sorted(REQUIRED_SCENARIOS - deferred_names)
    if missing_scenarios:
        raise SpecGuardError(f"manifest missing required trace scenario(s): {', '.join(missing_scenarios)}")
    return data


def cmd_doctor(args: argparse.Namespace) -> int:
    binary = find_everystate(args.everystate)
    if not binary:
        payload = {
            "ok": False,
            "everystate": None,
            "hint": "Install everystate onto PATH or ~/.local/bin before running formal-spec-guard.",
        }
        if args.json:
            print(json.dumps(payload, indent=2))
        else:
            print(f"[spec-guard] MISSING: {payload['hint']}", file=sys.stderr)
        return EXIT_TOOL_MISSING
    rc, out, _ = run_everystate_cmd([binary, "--version"], Path.cwd(), 5)
    version = out.strip().splitlines()[0] if out.strip() else ("unknown" if rc != 0 else "everystate")
    payload = {"ok": True, "everystate": binary, "version": version}
    if args.json:
        print(json.dumps(payload, indent=2))
    else:
        print(f"[spec-guard] OK: {binary} ({version})")
    return 0


def cmd_verify(args: argparse.Namespace) -> int:
    repo_root = Path(args.repo).expanduser().resolve()
    manifest_path = resolve_contained_file(repo_root, args.manifest, "spec-guard manifest")
    manifest = load_manifest(manifest_path, repo_root)
    binary = require_everystate(args.everystate)
    timeout_sec = int(args.timeout)

    spec_results = [verify_clean_entry(binary, repo_root, item, timeout_sec) for item in manifest["specs"]]
    mut_results = [verify_mutation_entry(binary, repo_root, item, timeout_sec) for item in manifest["brokenMutations"]]

    trace_results: List[Dict[str, Any]] = []
    covered_by_spec: Dict[Path, Set[str]] = {}
    trace_digests: Set[str] = set()
    for tr in manifest["traces"]:
        name = str(tr["name"])
        argv, requires_attest = resolve_trace_producer_argv(tr, repo_root)
        cleanup_dir: Optional[str] = None
        try:
            trace_path, attest_path, nonce, cleanup_dir = run_trace_producer_with_temp(
                argv, name, repo_root, timeout_sec
            )
            res, raw_lines = verify_trace_conformance(
                binary,
                repo_root,
                spec_rel=str(tr["spec"]),
                cfg_rel=str(tr["config"]),
                trace_path=trace_path,
                required_actions=list(tr.get("requiredActions") or []),
                timeout_sec=timeout_sec,
            )
            if requires_attest:
                trace_sha, attest = verify_attestation(
                    attest_path, trace_path, raw_lines, nonce=nonce, scenario=name
                )
                res["transitionCount"] = attest["transitionCount"]
                res["witnessCounts"] = attest["witnessCounts"]
            else:
                trace_sha = hashlib.sha256(trace_path.read_bytes()).hexdigest()
                res["transitionCount"] = len(raw_lines) - 1
            trace_digests.add(trace_sha)
            res["name"] = name
            res["label"] = str(tr.get("label") or name)
            res["traceSha256"] = trace_sha
            trace_results.append(res)
            spec_resolved = resolve_contained_file(repo_root, str(tr["spec"]), "TLA+ spec")
            covered_by_spec.setdefault(spec_resolved, set()).update(res["observedActions"])
        finally:
            if cleanup_dir:
                shutil.rmtree(cleanup_dir, ignore_errors=True)

    if len(trace_digests) < len(manifest["traces"]):
        raise SpecGuardError(
            f"expected {len(manifest['traces'])} distinct traceSha256 digests, got {len(trace_digests)}"
        )

    distinct_specs = {
        resolve_contained_file(repo_root, str(item["spec"]), "TLA+ spec") for item in manifest["specs"]
    }
    for spec_path in sorted(distinct_specs):
        expected_actions = parse_spec_next_actions(spec_path)
        covered_actions = covered_by_spec.get(spec_path)
        if not covered_actions:
            raise SpecGuardError(f"no runtime traces target spec {spec_path.name}")
        if covered_actions != expected_actions:
            uncovered = sorted(expected_actions - covered_actions)
            extra = sorted(covered_actions - expected_actions)
            raise SpecGuardError(
                f"spec {spec_path.name} action coverage mismatch: uncovered={uncovered}, extra={extra}"
            )

    summary = {"ok": True, "specs": spec_results, "brokenMutations": mut_results, "traces": trace_results}
    if args.out:
        out_path = (repo_root / args.out) if not Path(args.out).is_absolute() else Path(args.out)
        write_text_atomic(out_path, json.dumps(summary, indent=2) + "\n")
    if args.json:
        print(json.dumps(summary, indent=2))
    else:
        total_actions = sum(len(v) for v in covered_by_spec.values())
        print(
            f"[spec-guard] PASS: {len(spec_results)} spec(s), "
            f"{len(mut_results)} broken mutation(s) caught, {len(trace_results)} trace(s) conformed "
            f"({total_actions} action(s) covered)."
        )
    return 0


def cmd_verify_trace(args: argparse.Namespace) -> int:
    repo_root = Path(args.repo).expanduser().resolve()
    binary = require_everystate(args.everystate)
    required = [x.strip() for x in (args.required_actions or "").split(",") if x.strip()]
    cleanup_dir: Optional[str] = None
    try:
        if args.producer_cmd:
            scenario = args.scenario or "adhoc"
            argv = validate_canonical_producer(args.producer_cmd, scenario, repo_root)
            trace_path, attest_path, nonce, cleanup_dir = run_trace_producer_with_temp(
                argv, scenario, repo_root, args.timeout
            )
            res, raw_lines = verify_trace_conformance(
                binary,
                repo_root,
                spec_rel=args.spec,
                cfg_rel=args.config,
                trace_path=trace_path,
                required_actions=required,
                timeout_sec=args.timeout,
            )
            verify_attestation(attest_path, trace_path, raw_lines, nonce=nonce, scenario=scenario)
        else:
            if not args.trace:
                raise SpecGuardError("pass either --trace <path> or --producer-cmd <cmd>")
            trace_path = resolve_contained_file(repo_root, args.trace, "trace JSONL")
            res, _ = verify_trace_conformance(
                binary,
                repo_root,
                spec_rel=args.spec,
                cfg_rel=args.config,
                trace_path=trace_path,
                required_actions=required,
                timeout_sec=args.timeout,
            )
    finally:
        if cleanup_dir:
            shutil.rmtree(cleanup_dir, ignore_errors=True)
    if args.json:
        print(json.dumps(res, indent=2))
    else:
        print(
            f"[spec-guard] CONFORMS: {res['traceLines']} line(s), "
            f"actions={','.join(res['observedActions'])}, ignored=0"
        )
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="spec_guard.py", description="TLA+ / everystate formal verification gate")
    p.add_argument("--everystate", help="explicit path to everystate binary")
    sub = p.add_subparsers(dest="command")
    sub.required = True

    s = sub.add_parser("doctor", help="check everystate binary availability")
    s.add_argument("--json", action="store_true")

    s = sub.add_parser("verify", help="verify clean specs, exact-property broken mutations, and runtime traces")
    s.add_argument("--repo", default=".")
    s.add_argument("--manifest", default="specs/spec-guard.json")
    s.add_argument("--timeout", type=int, default=30)
    s.add_argument("--out", help="optional path to write JSON verification receipt")
    s.add_argument("--json", action="store_true")

    s = sub.add_parser("verify-trace", help="verify runtime JSONL trace conformance with action coverage")
    s.add_argument("--repo", default=".")
    s.add_argument("--spec", required=True)
    s.add_argument("--config", required=True)
    s.add_argument("--trace", help="path to existing trace JSONL inside repo")
    s.add_argument("--producer-cmd", help="canonical producer command writing to $SPEC_GUARD_TRACE_PATH")
    s.add_argument("--scenario", help="scenario name for --producer-cmd")
    s.add_argument("--required-actions", help="comma-separated TLA+ action names required in trace")
    s.add_argument("--timeout", type=int, default=30)
    s.add_argument("--json", action="store_true")
    return p


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.command == "doctor":
            return cmd_doctor(args)
        if args.command == "verify":
            return cmd_verify(args)
        return cmd_verify_trace(args)
    except SpecGuardError as exc:
        print(f"[spec-guard] REJECTED: {exc}", file=sys.stderr)
        return exc.code


if __name__ == "__main__":
    sys.exit(main())
