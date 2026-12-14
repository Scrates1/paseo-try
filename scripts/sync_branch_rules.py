#!/usr/bin/env python3
"""Universal CI workflow security auditor & idempotent two-layer branch protection engine (stdlib only, Python 3.8+).

Subcommands:
- `audit`: Deterministic local CI & governance gate (verifies 40-char Action commit SHAs, `persist-credentials: false`,
  least-privilege top-level `permissions: contents: read`, `timeout-minutes`, non-cancelling release concurrency, and governance baseline).
- `inspect`: Detects Git host (GitHub / GitLab / Gitea / custom), default branch, and PR-eligible required status checks
  (automatically excluding `push`-only deploy/release jobs, `branches-ignore`/`!branch` exclusions, non-sync PR `types`,
  and `paths:`-filtered partial workflows to prevent PR deadlocks).
- `apply`: Verifies live green check-runs on GitHub first (expanding matrix/reusable job names per workflow, picking newest
  re-runs, and binding `github-actions` `app_id=15368`), then idempotently creates or updates two layered GitHub Rulesets
  on `~DEFAULT_BRANCH`:
    1) Zero-bypass safety lock (`deletion` + `non_fast_forward` — blocks `git push -f` even from admin terminals/agents).
    2) PR & CI status checks gate (`--mode solo` grants Repository Admin fast-forward bypass; `--mode team` enforces strict PR review).
  Degrades gracefully to an exact host-specific manual checklist on GitLab/Gitea, missing admin scopes, offline/private no-token setups,
  or GitHub Free private repos.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

GITHUB_ACTIONS_APP_ID = 15368
REPOSITORY_ADMIN_ROLE_ID = 5

SAFETY_RULESET_NAME = "Main safety lock (no force-push or deletion)"
CI_RULESET_NAME = "Main PR & CI status checks"

SHA_PIN_RE = re.compile(r"^[^@\s]+@[0-9a-f]{40}$")
SLUG_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
EXPR_RE = re.compile(r"\$\{\{.*?\}\}")
BLOCK_SCALAR_RE = re.compile(r"^[|>][+-]?[0-9]*$")
YAML_KEY_VAL_RE = re.compile(
    r'^([A-Za-z0-9_.-]+|"[A-Za-z0-9_.-]+"|\'[A-Za-z0-9_.-]+\')\s*:(?:\s+(.*?))?\s*$'
)
ANCHOR_PREFIX_RE = re.compile(r"^(?:&[A-Za-z0-9_.-]+)(?:\s+(.*))?$")

NON_PR_SYSTEM_CHECK_NAMES = {
    "Dependabot",
    "report-build-status",
    "pages build and deployment",
    "pages-build-deployment",
}


# ---------------------------------------------------------------------------
# Redaction, Git & Host Discovery Helpers
# ---------------------------------------------------------------------------

def _redact_text(text: str, secret: str = "") -> str:
    cleaned = text or ""
    if secret and len(secret) >= 8:
        cleaned = cleaned.replace(secret, "[REDACTED]")
    cleaned = re.sub(r"(?i)\b(Bearer\s+|token\s+)[A-Za-z0-9._-]+", r"\1[REDACTED]", cleaned)
    cleaned = re.sub(
        r"\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{10,})\b",
        "[REDACTED]",
        cleaned,
    )
    cleaned = re.sub(r"((?:(?:git\+)?(?:https?|ssh)|git)://)[^/@\s]+@", r"\1[REDACTED]@", cleaned)
    return cleaned


def _run_git(repo_root: Path, *args: str) -> tuple[int, str]:
    try:
        res = subprocess.run(
            ["git", "-C", str(repo_root), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        return res.returncode, (res.stdout or "").strip()
    except OSError:
        return 1, ""


def validate_github_repo_slug(repo_slug: str) -> bool:
    slug = (repo_slug or "").strip()
    if not SLUG_RE.match(slug):
        return False
    owner, repo = slug.split("/", 1)
    return owner not in (".", "..") and repo not in (".", "..")


def parse_git_remote_url(remote_url: str) -> dict[str, str]:
    url = (remote_url or "").strip()
    if not url:
        return {"host": "", "provider": "none", "repoSlug": "", "remoteUrl": ""}

    host = ""
    slug = ""
    m_http = re.match(r"^(?:git\+)?https?://(?:[^@/\s]+@)?([A-Za-z0-9.-]+(?::\d+)?)/(.+?)(?:\.git)?/?$", url)
    m_ssh_uri = re.match(
        r"^(?:(?:git\+)?ssh|git)://(?:[^@/\s]+@)?([A-Za-z0-9.-]+)(?::\d+)?/(.+?)(?:\.git)?/?$",
        url,
    )
    m_scp = (
        re.match(r"^(?:[^@:/\s]+@)?([A-Za-z0-9.-]+):(.+?)(?:\.git)?/?$", url)
        if "://" not in url
        else None
    )
    if m_http:
        host = m_http.group(1).lower()
        slug = m_http.group(2).strip("/")
    elif m_ssh_uri:
        host = m_ssh_uri.group(1).lower()
        slug = m_ssh_uri.group(2).strip("/")
    elif m_scp:
        host = m_scp.group(1).lower()
        slug = m_scp.group(2).strip("/")

    host_no_port = host.split(":", 1)[0]
    if (
        host_no_port == "github.com"
        or host_no_port.endswith(".ghe.com")
        or host_no_port.startswith("github.")
        or ".github." in host_no_port
    ):
        provider = "github"
    elif (
        host_no_port == "gitlab.com"
        or host_no_port.startswith("gitlab.")
        or ".gitlab." in host_no_port
    ):
        provider = "gitlab"
    elif (
        host_no_port == "codeberg.org"
        or any(
            host_no_port == f"{k}.com" or host_no_port.startswith(f"{k}.") or f".{k}." in host_no_port
            for k in ("gitea", "forgejo")
        )
    ):
        provider = "gitea"
    elif host_no_port == "bitbucket.org" or host_no_port.startswith("bitbucket.") or ".bitbucket." in host_no_port:
        provider = "bitbucket"
    elif host_no_port:
        provider = "other"
    else:
        provider = "none"

    return {
        "host": host_no_port,
        "provider": provider,
        "repoSlug": slug,
        "remoteUrl": _redact_text(url),
    }


def resolve_github_api_base(host: str, explicit_api_base: str = "") -> str:
    clean_host = (host or "github.com").strip().lower()
    if explicit_api_base.strip():
        base = explicit_api_base.strip().rstrip("/")
        parsed = urllib.parse.urlparse(base)
        api_host = (parsed.hostname or "").lower()
        if parsed.scheme == "http" and api_host not in ("127.0.0.1", "localhost", "::1"):
            raise ValueError(
                f"Refusing cleartext HTTP GitHub API base '{_redact_text(base)}' for non-loopback host."
            )
        if parsed.scheme not in ("https", "http") or not api_host:
            raise ValueError(f"Invalid GitHub API base URL: '{_redact_text(base)}'")
        return base

    if not clean_host or clean_host == "github.com":
        return "https://api.github.com"
    if clean_host.endswith(".ghe.com"):
        return f"https://api.{clean_host}"
    return f"https://{clean_host}/api/v3"


def _api_base_matches_git_host(host: str, api_base: str) -> bool:
    clean_host = (host or "github.com").strip().lower()
    api_host = (urllib.parse.urlparse(api_base).hostname or "").lower()
    if not api_host:
        return False
    if api_host in ("127.0.0.1", "localhost", "::1"):
        return True
    if clean_host == "github.com":
        return api_host == "api.github.com"
    if clean_host.endswith(".ghe.com"):
        return api_host in (f"api.{clean_host}", clean_host)
    return api_host == clean_host


def detect_default_branch(repo_root: Path, remote_name: str = "origin") -> str:
    rc, sym = _run_git(repo_root, "symbolic-ref", "--quiet", f"refs/remotes/{remote_name}/HEAD")
    prefix = f"refs/remotes/{remote_name}/"
    if rc == 0 and sym.startswith(prefix):
        branch = sym[len(prefix) :].strip()
        if branch:
            return branch
    rc_h, cur = _run_git(repo_root, "symbolic-ref", "--quiet", "--short", "HEAD")
    if rc_h == 0 and cur in ("main", "master", "trunk"):
        return cur
    return "main"


def detect_head_sha(repo_root: Path, ref: str = "HEAD") -> str:
    rc, sha = _run_git(repo_root, "rev-parse", "--verify", ref)
    if rc == 0 and re.match(r"^[0-9a-f]{40}$", sha):
        return sha
    return ""


def _is_safe_repo_file(path: Path, repo_root: Path) -> bool:
    try:
        if path.is_symlink() or not path.is_file():
            return False
        resolved_root = repo_root.resolve()
        resolved_file = path.resolve()
        return resolved_file == resolved_root or resolved_root in resolved_file.parents
    except OSError:
        return False


# ---------------------------------------------------------------------------
# Indentation-, Flow-Mapping- & Block-Scalar-Aware Workflow YAML Parser
# ---------------------------------------------------------------------------

def _strip_yaml_comment(line: str) -> str:
    in_quote: str | None = None
    escaped = False
    idx = 0
    length = len(line)
    while idx < length:
        ch = line[idx]
        if in_quote:
            if in_quote == '"':
                if ch == "\\" and not escaped:
                    escaped = True
                    idx += 1
                    continue
                if ch == '"' and not escaped:
                    in_quote = None
                escaped = False
            else:
                if ch == "'":
                    if idx + 1 < length and line[idx + 1] == "'":
                        idx += 2
                        continue
                    in_quote = None
        else:
            if ch in ('"', "'") and (idx == 0 or line[idx - 1] in (" ", "\t", ":", "-", "[", "{", ",", "?")):
                in_quote = ch
            elif ch == "#" and (idx == 0 or line[idx - 1] in (" ", "\t")):
                return line[:idx]
        idx += 1
    return line


def _unquote_yaml_scalar(raw: str) -> str:
    s = raw.strip()
    m_anc = ANCHOR_PREFIX_RE.match(s)
    if m_anc:
        s = (m_anc.group(1) or "").strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ('"', "'"):
        inner = s[1:-1]
        return inner.replace("''", "'") if s[0] == "'" else inner
    return s


def _split_flow_items(inner: str) -> list[str]:
    items: list[str] = []
    buf: list[str] = []
    in_quote: str | None = None
    escaped = False
    bracket_depth = 0
    brace_depth = 0
    for ch in inner:
        if in_quote:
            buf.append(ch)
            if in_quote == '"' and ch == "\\" and not escaped:
                escaped = True
                continue
            if ch == in_quote and not escaped:
                in_quote = None
            escaped = False
            continue
        if ch in ('"', "'"):
            in_quote = ch
            buf.append(ch)
        elif ch == "[":
            bracket_depth += 1
            buf.append(ch)
        elif ch == "]":
            bracket_depth = max(0, bracket_depth - 1)
            buf.append(ch)
        elif ch == "{":
            brace_depth += 1
            buf.append(ch)
        elif ch == "}":
            brace_depth = max(0, brace_depth - 1)
            buf.append(ch)
        elif ch == "," and bracket_depth == 0 and brace_depth == 0:
            piece = "".join(buf).strip()
            if piece:
                items.append(piece)
            buf = []
        else:
            buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        items.append(tail)
    return items


def _parse_inline_list_or_scalar(raw: str) -> list[str]:
    s = raw.strip()
    m_anc = ANCHOR_PREFIX_RE.match(s)
    if m_anc:
        s = (m_anc.group(1) or "").strip()
    if not s:
        return []
    if s.startswith("[") and s.endswith("]"):
        return [_unquote_yaml_scalar(p) for p in _split_flow_items(s[1:-1]) if _unquote_yaml_scalar(p)]
    return [_unquote_yaml_scalar(s)]


def _parse_inline_flow_map(raw: str) -> dict[str, str]:
    s = raw.strip()
    m_anc = ANCHOR_PREFIX_RE.match(s)
    if m_anc:
        s = (m_anc.group(1) or "").strip()
    if not (s.startswith("{") and s.endswith("}")):
        return {}
    out: dict[str, str] = {}
    for entry in _split_flow_items(s[1:-1]):
        in_quote: str | None = None
        escaped = False
        b_depth = 0
        c_depth = 0
        split_at = -1
        for idx, ch in enumerate(entry):
            if in_quote:
                if in_quote == '"' and ch == "\\" and not escaped:
                    escaped = True
                    continue
                if ch == in_quote and not escaped:
                    in_quote = None
                escaped = False
                continue
            if ch in ('"', "'"):
                in_quote = ch
            elif ch == "[":
                b_depth += 1
            elif ch == "]":
                b_depth = max(0, b_depth - 1)
            elif ch == "{":
                c_depth += 1
            elif ch == "}":
                c_depth = max(0, c_depth - 1)
            elif ch == ":" and b_depth == 0 and c_depth == 0:
                if idx + 1 == len(entry) or entry[idx + 1] in (" ", "\t"):
                    split_at = idx
                    break
        if split_at > 0:
            k = _unquote_yaml_scalar(entry[:split_at])
            v = entry[split_at + 1 :].strip()
            out[k] = v
        elif entry.strip():
            out[_unquote_yaml_scalar(entry)] = ""
    return out


def _is_seq_item(stripped: str) -> bool:
    return stripped == "-" or stripped.startswith(("- ", "-\t"))


def _seq_item_rest(stripped: str) -> str:
    return "" if stripped == "-" else stripped[2:].strip()


def _parse_key_val(stripped: str) -> tuple[str, str] | None:
    m = YAML_KEY_VAL_RE.match(stripped)
    if not m:
        return None
    key = _unquote_yaml_scalar(m.group(1))
    val = (m.group(2) or "").strip()
    m_anc = ANCHOR_PREFIX_RE.match(val)
    if m_anc:
        val = (m_anc.group(1) or "").strip()
    return key, val


def fnmatch_branch(branch: str, pattern: str) -> bool:
    regex = "^" + re.escape(pattern).replace(r"\*\*", ".*").replace(r"\*", "[^/]*").replace(r"\?", "[^/]") + "$"
    return bool(re.match(regex, branch))


def _evaluate_branch_filters(
    default_branch: str,
    branches: list[str],
    branches_ignore: list[str],
) -> bool:
    if branches:
        matched = False
        for pat in branches:
            if pat.startswith("!"):
                if fnmatch_branch(default_branch, pat[1:]):
                    matched = False
            elif pat in ("*", "**") or fnmatch_branch(default_branch, pat):
                matched = True
        return matched
    if branches_ignore:
        ignored = False
        for pat in branches_ignore:
            if pat.startswith("!"):
                if fnmatch_branch(default_branch, pat[1:]):
                    ignored = False
            elif pat in ("*", "**") or fnmatch_branch(default_branch, pat):
                ignored = True
        return not ignored
    return True


def parse_workflow_file(wf_path: Path, repo_root: Path, default_branch: str = "main") -> dict[str, Any]:
    raw_text = wf_path.read_text(encoding="utf-8-sig")
    rel_posix = wf_path.relative_to(repo_root).as_posix()
    lines = raw_text.replace("\r\n", "\n").split("\n")

    workflow_name = wf_path.stem
    has_top_permissions = False
    top_contents_ok = False
    top_has_write_or_broad = False
    top_permissions_line = 1

    cancel_in_progress_true_line = 0

    triggers: set[str] = set()
    pr_branches: list[str] = []
    pr_branches_ignore: list[str] = []
    pr_types: list[str] = []
    pr_has_path_filter = False
    has_tag_push = False
    has_branch_push = False

    jobs: list[dict[str, Any]] = []
    uses_entries: list[dict[str, Any]] = []
    checkout_step_records: list[dict[str, Any]] = []

    top_section = ""
    on_event = ""
    on_event_indent = -1
    on_subkey = ""
    on_subkey_indent = -1

    current_job: dict[str, Any] | None = None
    job_indent: int | None = None
    job_prop_indent: int | None = None
    in_job_steps = False
    steps_indent = -1
    step_list_indent: int | None = None
    in_job_concurrency = False
    job_concurrency_indent = -1
    current_step: dict[str, Any] | None = None

    block_scalar_indent: int | None = None

    def _record_perm_kv(pkey: str, pval: str) -> None:
        nonlocal top_contents_ok, top_has_write_or_broad
        lvl = _unquote_yaml_scalar(pval).lower()
        if lvl not in ("read", "none"):
            top_has_write_or_broad = True
        if pkey == "contents" and lvl in ("read", "none"):
            top_contents_ok = True

    def _apply_on_subfilter(ev: str, subk: str, raw_val: str) -> None:
        nonlocal pr_has_path_filter, has_tag_push, has_branch_push
        vals = _parse_inline_list_or_scalar(raw_val) if raw_val else []
        if ev in ("pull_request", "pull_request_target"):
            if subk in ("paths", "paths-ignore"):
                pr_has_path_filter = True
            elif subk == "branches":
                pr_branches.extend(vals)
            elif subk == "branches-ignore":
                pr_branches_ignore.extend(vals)
            elif subk == "types":
                pr_types.extend(vals)
        elif ev == "push":
            if subk in ("tags", "tags-ignore"):
                has_tag_push = True
            elif subk in ("branches", "branches-ignore"):
                has_branch_push = True

    def _check_concurrency_flow(flow_raw: str, line_no: int) -> None:
        nonlocal cancel_in_progress_true_line
        fmap = _parse_inline_flow_map(flow_raw)
        if _unquote_yaml_scalar(fmap.get("cancel-in-progress", "")).lower() == "true":
            if cancel_in_progress_true_line == 0:
                cancel_in_progress_true_line = line_no

    def _flush_step() -> None:
        nonlocal current_step
        if current_step is not None:
            ref = current_step["uses"]
            if ref:
                ref_low = ref.lower()
                if ref_low.startswith("actions/checkout@") or ref_low == "actions/checkout":
                    checkout_step_records.append({
                        "jobId": current_job["id"] if current_job else "",
                        "line": current_step["line"],
                        "persistCredentialsFalse": current_step["persistFalse"],
                    })
        current_step = None

    def _process_step_kv(skey: str, sval: str, prop_indent: int, line_no: int) -> None:
        if current_step is None or current_job is None:
            return
        if current_step["inWith"] and prop_indent > current_step["withIndent"]:
            if skey == "persist-credentials" and _unquote_yaml_scalar(sval).lower() == "false":
                current_step["persistFalse"] = True
            return
        current_step["inWith"] = False
        if skey == "uses" and sval:
            ref = _unquote_yaml_scalar(sval)
            current_step["uses"] = ref
            current_step["line"] = line_no
            uses_entries.append({"line": line_no, "ref": ref, "jobId": current_job["id"]})
        elif skey == "with":
            if sval.startswith("{") and sval.endswith("}"):
                wmap = _parse_inline_flow_map(sval)
                if _unquote_yaml_scalar(wmap.get("persist-credentials", "")).lower() == "false":
                    current_step["persistFalse"] = True
            elif not sval:
                current_step["inWith"] = True
                current_step["withIndent"] = prop_indent

    for lineno, raw_line in enumerate(lines, start=1):
        expanded = raw_line.expandtabs(2)
        if not expanded.strip():
            continue
        raw_indent = len(expanded) - len(expanded.lstrip(" "))
        if block_scalar_indent is not None:
            if raw_indent > block_scalar_indent:
                continue
            block_scalar_indent = None

        cleaned = _strip_yaml_comment(expanded)
        stripped = cleaned.strip()
        if not stripped or stripped in ("---", "..."):
            continue
        indent = len(cleaned) - len(cleaned.lstrip(" "))

        # Detect `- |` or `key: |` block scalar start at end of processing this line
        def _maybe_enter_block_scalar(val_str: str, base_indent: int) -> bool:
            nonlocal block_scalar_indent
            if BLOCK_SCALAR_RE.match(val_str.strip()):
                block_scalar_indent = base_indent
                return True
            return False

        # Top-level mapping keys (indent == 0)
        if indent == 0 and not _is_seq_item(stripped):
            _flush_step()
            in_job_steps = False
            in_job_concurrency = False
            current_job = None
            kv = _parse_key_val(stripped)
            if kv:
                tkey, tval = kv
                top_section = tkey
                on_event = ""
                on_event_indent = -1
                on_subkey = ""
                on_subkey_indent = -1
                if _maybe_enter_block_scalar(tval, indent):
                    continue
                if tkey == "name" and tval:
                    workflow_name = _unquote_yaml_scalar(tval)
                elif tkey == "on" and tval:
                    if tval.startswith("{") and tval.endswith("}"):
                        on_map = _parse_inline_flow_map(tval)
                        for ev_k, ev_v in on_map.items():
                            triggers.add(ev_k)
                            if ev_v.startswith("{") and ev_v.endswith("}"):
                                for sk, sv in _parse_inline_flow_map(ev_v).items():
                                    _apply_on_subfilter(ev_k, sk, sv)
                    else:
                        for ev in _parse_inline_list_or_scalar(tval):
                            triggers.add(ev)
                elif tkey == "permissions":
                    has_top_permissions = True
                    top_permissions_line = lineno
                    if tval == "{}":
                        top_contents_ok = True
                    elif tval.startswith("{") and tval.endswith("}"):
                        pmap = _parse_inline_flow_map(tval)
                        if not pmap:
                            top_contents_ok = True
                        for pk, pv in pmap.items():
                            _record_perm_kv(pk, pv)
                    elif tval:
                        # `read-all` or `write-all` at top level exceeds least-privilege `contents: read`
                        top_has_write_or_broad = True
                elif tkey == "concurrency" and tval.startswith("{") and tval.endswith("}"):
                    _check_concurrency_flow(tval, lineno)
                continue

        if top_section == "permissions" and indent > 0:
            kv = _parse_key_val(stripped)
            if kv:
                _record_perm_kv(kv[0], kv[1])

        elif top_section == "concurrency" and indent > 0:
            kv = _parse_key_val(stripped)
            if kv and kv[0] == "cancel-in-progress" and _unquote_yaml_scalar(kv[1]).lower() == "true":
                if cancel_in_progress_true_line == 0:
                    cancel_in_progress_true_line = lineno

        elif top_section == "on" and (indent > 0 or _is_seq_item(stripped)):
            if _is_seq_item(stripped) and not on_event:
                rest = _seq_item_rest(stripped)
                if rest:
                    triggers.add(_unquote_yaml_scalar(rest))
                continue
            if not _is_seq_item(stripped) and (on_event_indent == -1 or indent <= on_event_indent):
                kv = _parse_key_val(stripped)
                if kv:
                    on_event, ev_val = kv
                    on_event_indent = indent
                    on_subkey = ""
                    on_subkey_indent = -1
                    triggers.add(on_event)
                    if ev_val.startswith("{") and ev_val.endswith("}"):
                        for sk, sv in _parse_inline_flow_map(ev_val).items():
                            _apply_on_subfilter(on_event, sk, sv)
                    continue
            if on_event and indent > on_event_indent:
                if not _is_seq_item(stripped) and (on_subkey_indent == -1 or indent <= on_subkey_indent):
                    kv = _parse_key_val(stripped)
                    if kv:
                        on_subkey, subval = kv
                        on_subkey_indent = indent
                        if _maybe_enter_block_scalar(subval, indent):
                            continue
                        _apply_on_subfilter(on_event, on_subkey, subval)
                        continue
                if on_subkey and indent >= on_subkey_indent and _is_seq_item(stripped):
                    item_val = _seq_item_rest(stripped)
                    if item_val:
                        _apply_on_subfilter(on_event, on_subkey, item_val)

        elif top_section == "jobs" and indent > 0:
            if job_indent is None and not _is_seq_item(stripped):
                job_indent = indent
            if job_indent is not None and indent == job_indent and not _is_seq_item(stripped):
                _flush_step()
                in_job_steps = False
                in_job_concurrency = False
                job_prop_indent = None
                step_list_indent = None
                kv = _parse_key_val(stripped)
                if kv and not kv[1]:
                    jid = kv[0]
                    current_job = {
                        "id": jid,
                        "name": jid,
                        "line": lineno,
                        "explicitName": False,
                        "hasTimeout": False,
                        "hasMatrix": False,
                        "hasDynamicName": False,
                        "isReusableCall": False,
                    }
                    jobs.append(current_job)
                else:
                    current_job = None
                continue

            if current_job is not None and job_indent is not None and indent > job_indent:
                if in_job_steps:
                    if indent < steps_indent or (indent == steps_indent and not _is_seq_item(stripped)):
                        _flush_step()
                        in_job_steps = False
                        step_list_indent = None

                if in_job_steps:
                    if _is_seq_item(stripped) and (step_list_indent is None or indent <= step_list_indent):
                        _flush_step()
                        step_list_indent = indent
                        current_step = {
                            "indent": indent,
                            "uses": "",
                            "line": lineno,
                            "persistFalse": False,
                            "inWith": False,
                            "withIndent": -1,
                        }
                        rest = _seq_item_rest(stripped)
                        if _maybe_enter_block_scalar(rest, indent):
                            continue
                        if rest.startswith("{") and rest.endswith("}"):
                            smap = _parse_inline_flow_map(rest)
                            if "uses" in smap:
                                _process_step_kv("uses", smap["uses"], indent + 2, lineno)
                            if "with" in smap:
                                _process_step_kv("with", smap["with"], indent + 2, lineno)
                        elif rest:
                            skv = _parse_key_val(rest)
                            if skv:
                                if _maybe_enter_block_scalar(skv[1], indent):
                                    continue
                                _process_step_kv(skv[0], skv[1], indent + 2, lineno)
                        continue

                    if current_step is not None and indent > current_step["indent"]:
                        if current_step["inWith"] and indent <= current_step["withIndent"]:
                            current_step["inWith"] = False
                        skv = _parse_key_val(stripped)
                        if skv:
                            if _maybe_enter_block_scalar(skv[1], indent):
                                continue
                            _process_step_kv(skv[0], skv[1], indent, lineno)
                    continue

                # Outside `steps:` inside `current_job`
                if in_job_concurrency and indent <= job_concurrency_indent:
                    in_job_concurrency = False

                if in_job_concurrency and indent > job_concurrency_indent:
                    ckv = _parse_key_val(stripped)
                    if ckv and ckv[0] == "cancel-in-progress" and _unquote_yaml_scalar(ckv[1]).lower() == "true":
                        if cancel_in_progress_true_line == 0:
                            cancel_in_progress_true_line = lineno
                    continue

                if job_prop_indent is None and not _is_seq_item(stripped):
                    job_prop_indent = indent

                kv = _parse_key_val(stripped) if not _is_seq_item(stripped) else None
                if kv and job_prop_indent is not None and indent == job_prop_indent:
                    pkey, pval = kv
                    if _maybe_enter_block_scalar(pval, indent):
                        continue
                    if pkey == "name" and pval:
                        unq = _unquote_yaml_scalar(pval)
                        current_job["name"] = unq
                        current_job["explicitName"] = True
                        if EXPR_RE.search(unq):
                            current_job["hasDynamicName"] = True
                    elif pkey == "timeout-minutes" and pval:
                        unq = _unquote_yaml_scalar(pval)
                        if re.match(r"^[1-9]\d*$", unq) or EXPR_RE.search(unq):
                            current_job["hasTimeout"] = True
                    elif pkey == "steps":
                        in_job_steps = True
                        steps_indent = indent
                        step_list_indent = None
                    elif pkey == "uses" and pval:
                        current_job["isReusableCall"] = True
                        ref = _unquote_yaml_scalar(pval)
                        uses_entries.append({"line": lineno, "ref": ref, "jobId": current_job["id"]})
                    elif pkey == "concurrency":
                        if pval.startswith("{") and pval.endswith("}"):
                            _check_concurrency_flow(pval, lineno)
                        elif not pval:
                            in_job_concurrency = True
                            job_concurrency_indent = indent
                    elif pkey == "strategy" and pval.startswith("{") and "matrix" in _parse_inline_flow_map(pval):
                        current_job["hasMatrix"] = True
                elif kv and kv[0] == "matrix":
                    if _maybe_enter_block_scalar(kv[1], indent):
                        continue
                    current_job["hasMatrix"] = True
                elif kv and _maybe_enter_block_scalar(kv[1], indent):
                    continue

    _flush_step()

    push_tags_only = bool(
        has_tag_push
        and not has_branch_push
        and "push" in triggers
        and not (triggers - {"push", "workflow_dispatch"})
    )

    pr_triggered = bool(triggers & {"pull_request", "pull_request_target"})
    pr_targets_default = (
        _evaluate_branch_filters(default_branch, pr_branches, pr_branches_ignore)
        if pr_triggered
        else True
    )
    pr_runs_on_open_sync = (
        bool(set(pr_types) & {"opened", "synchronize"})
        if (pr_triggered and pr_types)
        else True
    )

    eligible_for_required_checks = (
        pr_triggered
        and pr_targets_default
        and pr_runs_on_open_sync
        and not pr_has_path_filter
    )

    has_least_priv = has_top_permissions and top_contents_ok and not top_has_write_or_broad

    return {
        "path": rel_posix,
        "name": workflow_name,
        "triggers": sorted(triggers),
        "prTriggered": pr_triggered,
        "prTargetsDefaultBranch": pr_targets_default,
        "prRunsOnOpenSync": pr_runs_on_open_sync,
        "prHasPathFilter": pr_has_path_filter,
        "pushTagsOnly": push_tags_only,
        "hasTagPush": has_tag_push,
        "eligibleForRequiredChecks": eligible_for_required_checks,
        "hasTopContentsRead": has_least_priv,
        "topPermissionsLine": top_permissions_line,
        "topHasWriteOrBroadPermissions": top_has_write_or_broad,
        "cancelInProgressTrue": cancel_in_progress_true_line > 0,
        "cancelInProgressLine": cancel_in_progress_true_line,
        "jobs": jobs,
        "uses": uses_entries,
        "checkoutSteps": checkout_step_records,
    }


# ---------------------------------------------------------------------------
# Repository Workflow & Governance Security Audit (`audit` + `inspect`)
# ---------------------------------------------------------------------------

def audit_repository_hardening(
    repo_root: Path,
    *,
    require_governance_files: bool = True,
    remote_name: str = "origin",
) -> dict[str, Any]:
    repo_root = repo_root.resolve()
    default_branch = detect_default_branch(repo_root, remote_name=remote_name)
    _, raw_remote = _run_git(repo_root, "config", "--get", f"remote.{remote_name}.url")
    remote_info = parse_git_remote_url(raw_remote)

    findings: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []

    governance_status: dict[str, bool] = {}
    required_gov = [
        "AGENTS.md",
        "CONTRIBUTING.md",
        "SECURITY.md",
        ".editorconfig",
        ".gitattributes",
        ".github/CODEOWNERS",
    ]
    for rel in required_gov:
        exists = _is_safe_repo_file(repo_root / rel, repo_root)
        governance_status[rel] = exists
        if require_governance_files and not exists:
            findings.append({
                "rule": "missing_governance_file",
                "path": rel,
                "line": 0,
                "message": f"Missing recommended governance/hygiene file: {rel}",
            })

    dep_yml = repo_root / ".github" / "dependabot.yml"
    dep_yaml = repo_root / ".github" / "dependabot.yaml"
    dep_path = dep_yml if _is_safe_repo_file(dep_yml, repo_root) else (dep_yaml if _is_safe_repo_file(dep_yaml, repo_root) else None)
    governance_status[".github/dependabot.yml"] = dep_path is not None
    if require_governance_files and dep_path is None:
        findings.append({
            "rule": "missing_governance_file",
            "path": ".github/dependabot.yml",
            "line": 0,
            "message": "Missing recommended governance/hygiene file: .github/dependabot.yml",
        })

    wf_dir = repo_root / ".github" / "workflows"
    wf_paths = (
        sorted(
            [
                p
                for p in wf_dir.glob("*")
                if _is_safe_repo_file(p, repo_root) and p.suffix.lower() in (".yml", ".yaml")
            ]
        )
        if wf_dir.is_dir() and not wf_dir.is_symlink()
        else []
    )

    parsed_workflows: list[dict[str, Any]] = []
    candidate_checks: list[dict[str, Any]] = []
    skipped_workflows: list[dict[str, str]] = []

    for wf_path in wf_paths:
        wf = parse_workflow_file(wf_path, repo_root, default_branch=default_branch)
        parsed_workflows.append(wf)

        if not wf["hasTopContentsRead"]:
            msg = (
                "Top-level 'permissions' must stay least-privilege ('contents: read' or '{}'); elevate write/OIDC scopes at job level only."
                if wf["topHasWriteOrBroadPermissions"]
                else "Workflow must declare top-level least-privilege 'permissions: contents: read' (or 'permissions: {}')."
            )
            findings.append({
                "rule": "missing_least_privilege_permissions",
                "path": wf["path"],
                "line": wf["topPermissionsLine"],
                "message": msg,
            })

        if (wf["pushTagsOnly"] or wf["hasTagPush"] or "release" in wf["triggers"]) and wf["cancelInProgressTrue"]:
            findings.append({
                "rule": "unsafe_release_cancel_in_progress",
                "path": wf["path"],
                "line": wf["cancelInProgressLine"] or 1,
                "message": "Tag/release workflow must never set 'cancel-in-progress: true' (risks half-published releases).",
            })

        for use_item in wf["uses"]:
            ref = use_item["ref"]
            if ref.startswith(("./", "docker://")):
                continue
            if not SHA_PIN_RE.match(ref):
                findings.append({
                    "rule": "unpinned_github_action",
                    "path": wf["path"],
                    "line": use_item["line"],
                    "message": f"Third-party Action '{ref}' must be pinned to a full 40-char lowercase hex commit SHA.",
                })

        for co in wf["checkoutSteps"]:
            if not co["persistCredentialsFalse"]:
                findings.append({
                    "rule": "checkout_persist_credentials",
                    "path": wf["path"],
                    "line": co["line"] or 1,
                    "message": f"actions/checkout in job '{co['jobId']}' should set 'persist-credentials: false'.",
                })

        for job in wf["jobs"]:
            if not job["isReusableCall"] and not job["hasTimeout"]:
                findings.append({
                    "rule": "missing_job_timeout",
                    "path": wf["path"],
                    "line": job["line"] or 1,
                    "message": f"Job '{job['id']}' in {wf['path']} is missing a valid 'timeout-minutes'.",
                })

        if wf["eligibleForRequiredChecks"]:
            for job in wf["jobs"]:
                needs_live_expansion = bool(
                    job["hasMatrix"] or job["hasDynamicName"] or job["isReusableCall"]
                )
                candidate_checks.append({
                    "workflow": wf["path"],
                    "jobId": job["id"],
                    "name": job["name"],
                    "hasMatrix": job["hasMatrix"],
                    "hasDynamicName": job["hasDynamicName"],
                    "isReusableCall": job["isReusableCall"],
                    "needsLiveMatrixExpansion": needs_live_expansion,
                })
                if needs_live_expansion:
                    warnings.append({
                        "rule": "matrix_or_dynamic_job_name",
                        "path": wf["path"],
                        "message": (
                            f"Job '{job['id']}' ('{job['name']}') uses matrix/dynamic/reusable naming; "
                            "resolve expanded check-run names from live GitHub API before locking."
                        ),
                    })
        else:
            if not wf["prTriggered"]:
                reason = f"Triggers on {wf['triggers']} only (not pull_request); excluded to prevent PR deadlock."
            elif not wf["prTargetsDefaultBranch"]:
                reason = f"pull_request branch filter excludes '{default_branch}'; excluded to prevent PR deadlock."
            elif not wf["prRunsOnOpenSync"]:
                reason = "pull_request activity types exclude opened/synchronize; excluded to prevent PR deadlock."
            else:
                reason = "pull_request uses paths/paths-ignore filter; excluded so non-matching PRs never deadlock."
            skipped_workflows.append({"workflow": wf["path"], "reason": reason})

    if dep_path is not None and wf_paths:
        dep_lines = [
            _strip_yaml_comment(ln)
            for ln in dep_path.read_text(encoding="utf-8-sig").splitlines()
        ]
        if not any("github-actions" in ln for ln in dep_lines):
            findings.append({
                "rule": "missing_dependabot_github_actions",
                "path": dep_path.relative_to(repo_root).as_posix(),
                "line": 1,
                "message": f"{dep_path.name} should include package-ecosystem: 'github-actions'.",
            })

    return {
        "ok": len(findings) == 0,
        "repo": str(repo_root),
        "defaultBranch": default_branch,
        "headSha": detect_head_sha(repo_root),
        "remote": remote_info,
        "governance": governance_status,
        "workflows": parsed_workflows,
        "candidateRequiredChecks": candidate_checks,
        "excludedWorkflows": skipped_workflows,
        "findings": findings,
        "warnings": warnings,
    }


# ---------------------------------------------------------------------------
# GitHub API Client & Sanctioned Credential Discovery (Zero Token Echo / TTY Hang)
# ---------------------------------------------------------------------------

def resolve_github_token(host: str = "github.com", *, allow_host_helpers: bool = True) -> str:
    clean_host = (host or "github.com").strip().lower()
    if not clean_host or not re.match(r"^[A-Za-z0-9.-]+$", clean_host):
        return ""

    env_order = (
        ("GITHUB_TOKEN", "GH_TOKEN")
        if clean_host == "github.com"
        else ("GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "GITHUB_TOKEN", "GH_TOKEN")
    )
    for env_key in env_order:
        val = os.environ.get(env_key, "").strip()
        if val:
            return val

    if not allow_host_helpers:
        return ""

    sub_env = dict(os.environ)
    sub_env.update({
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_ASKPASS": "",
        "SSH_ASKPASS": "",
        "GCM_INTERACTIVE": "never",
        "GH_PROMPT_DISABLED": "1",
    })

    gh_bin = shutil.which("gh")
    if gh_bin:
        try:
            res = subprocess.run(
                [gh_bin, "auth", "token", "--hostname", clean_host],
                stdin=subprocess.DEVNULL,
                capture_output=True,
                text=True,
                encoding="utf-8",
                env=sub_env,
                timeout=5,
                check=False,
            )
            if res.returncode == 0 and res.stdout.strip():
                return res.stdout.strip()
        except (OSError, subprocess.TimeoutExpired):
            pass

    try:
        res = subprocess.run(
            ["git", "credential", "fill"],
            input=f"protocol=https\nhost={clean_host}\n\n",
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=sub_env,
            timeout=5,
            check=False,
        )
        if res.returncode == 0:
            creds = dict(
                line.split("=", 1)
                for line in res.stdout.splitlines()
                if "=" in line
            )
            pwd = creds.get("password", "").strip()
            if pwd:
                return pwd
    except (OSError, subprocess.TimeoutExpired):
        pass

    return ""


def github_api_request(
    method: str,
    path: str,
    *,
    token: str = "",
    api_base: str = "https://api.github.com",
    payload: dict[str, Any] | None = None,
) -> tuple[int, Any]:
    parsed_base = urllib.parse.urlparse(api_base)
    api_host = (parsed_base.hostname or "").lower()
    if token and parsed_base.scheme != "https" and api_host not in ("127.0.0.1", "localhost", "::1"):
        return 0, {"message": "Refusing to transmit Bearer token over non-HTTPS api_base."}

    url = f"{api_base.rstrip('/')}/{path.lstrip('/')}"
    body = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "paseo-repo-hardening",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if body is not None:
        headers["Content-Type"] = "application/json"

    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                return resp.status, (json.loads(raw) if raw else {})
            except ValueError:
                return resp.status, {"message": _redact_text(raw[:300], secret=token)}
    except urllib.error.HTTPError as exc:
        try:
            err_raw = exc.read().decode("utf-8", errors="replace")
        finally:
            exc.close()
        try:
            parsed = json.loads(err_raw) if err_raw else {}
        except ValueError:
            parsed = {"message": _redact_text(err_raw[:300], secret=token)}
        return exc.code, parsed
    except (urllib.error.URLError, OSError, http.client.HTTPException) as exc:
        reason = getattr(exc, "reason", exc)
        return 0, {"message": _redact_text(str(reason), secret=token)}


def _paginate_github_items(
    api_caller: Any,
    base_path: str,
    *,
    list_key: str | None = None,
    token: str = "",
    api_base: str = "https://api.github.com",
    per_page: int = 100,
    max_pages: int = 10,
) -> tuple[int, list[Any], Any]:
    acc: list[Any] = []
    sep = "&" if "?" in base_path else "?"
    for page in range(1, max_pages + 1):
        paged_path = (
            f"{base_path}{sep}per_page={per_page}"
            if page == 1
            else f"{base_path}{sep}per_page={per_page}&page={page}"
        )
        st, data = api_caller("GET", paged_path, token=token, api_base=api_base)
        if st != 200:
            return st, acc, data
        if list_key is None:
            if not isinstance(data, list):
                return st, acc, data
            page_items = data
            total_count = None
        else:
            if not isinstance(data, dict):
                return st, acc, data
            raw_list = data.get(list_key)
            page_items = raw_list if isinstance(raw_list, list) else []
            total_count = data.get("total_count") if isinstance(data.get("total_count"), int) else None
        acc.extend(page_items)
        if len(page_items) < per_page:
            break
        if total_count is not None and len(acc) >= total_count:
            break
    return 200, acc, {}


# ---------------------------------------------------------------------------
# Live Check-Run Resolution & Two-Layer Ruleset Builder
# ---------------------------------------------------------------------------

def _compile_dynamic_job_regex(cand: dict[str, Any]) -> re.Pattern[str] | None:
    raw_name = str(cand.get("name") or "")
    if cand.get("isReusableCall") and not EXPR_RE.search(raw_name):
        return re.compile(rf"^{re.escape(raw_name)} / .+$")
    if EXPR_RE.search(raw_name):
        parts = EXPR_RE.split(raw_name)
        if not any(p.strip() for p in parts):
            return None
        pattern = ".+".join(re.escape(p) for p in parts)
        return re.compile(f"^{pattern}$")
    if cand.get("hasMatrix"):
        return re.compile(rf"^{re.escape(raw_name)}\s*\(.+\)$")
    return None


def resolve_and_verify_live_checks(
    *,
    repo_slug: str,
    ref: str,
    audit_report: dict[str, Any],
    explicit_checks: list[str] | None = None,
    token: str = "",
    api_base: str = "https://api.github.com",
    api_caller: Any = github_api_request,
) -> dict[str, Any]:
    """Resolve exact check names (including matrix/reusable expansions) and verify green status on ref."""
    if not validate_github_repo_slug(repo_slug):
        return {
            "ok": False,
            "httpStatus": 0,
            "error": f"Invalid GitHub repository slug '{_redact_text(repo_slug, secret=token)}'; expected 'owner/repo'.",
            "checks": [],
            "failedOrMissing": [],
        }

    eligible_wf_paths = [
        wf["path"] for wf in audit_report["workflows"] if wf["eligibleForRequiredChecks"]
    ]
    static_candidates = audit_report["candidateRequiredChecks"]

    encoded_ref = urllib.parse.quote(ref, safe="")
    st_cr, live_runs, cr_err = _paginate_github_items(
        api_caller,
        f"/repos/{repo_slug}/commits/{encoded_ref}/check-runs?filter=latest",
        list_key="check_runs",
        token=token,
        api_base=api_base,
    )
    if st_cr != 200:
        msg = cr_err.get("message", f"HTTP {st_cr}") if isinstance(cr_err, dict) else f"HTTP {st_cr}"
        return {
            "ok": False,
            "httpStatus": st_cr,
            "error": f"Unable to query check-runs on '{ref}': {_redact_text(str(msg), secret=token)}",
            "checks": [],
            "failedOrMissing": [],
        }

    by_name: dict[str, dict[str, Any]] = {}
    for cr in live_runs:
        if not isinstance(cr, dict):
            continue
        name = str(cr.get("name") or "").strip()
        if not name:
            continue
        app_id = (cr.get("app") or {}).get("id")
        ts = str(cr.get("completed_at") or cr.get("started_at") or "")
        cr_id = cr.get("id") if isinstance(cr.get("id"), int) else 0
        rank = (1 if app_id == GITHUB_ACTIONS_APP_ID else 0, ts, cr_id)
        prev = by_name.get(name)
        # Strictly `>` preserves first-seen (newest in GitHub's descending default) on ties
        if prev is None or rank > prev["_rank"]:
            by_name[name] = {
                "name": name,
                "status": cr.get("status"),
                "conclusion": cr.get("conclusion"),
                "appId": app_id,
                "_rank": rank,
            }

    resolved_names: list[str] = []
    if explicit_checks:
        resolved_names = [c.strip() for c in explicit_checks if c.strip()]
    else:
        has_dynamic = any(c["needsLiveMatrixExpansion"] for c in static_candidates)
        wf_jobs_by_path: dict[str, list[str]] = {}
        if has_dynamic and eligible_wf_paths:
            st_wr, wf_runs, _ = _paginate_github_items(
                api_caller,
                f"/repos/{repo_slug}/actions/runs?head_sha={encoded_ref}",
                list_key="workflow_runs",
                token=token,
                api_base=api_base,
                per_page=50,
            )
            if st_wr == 200:
                latest_run_for_wf: dict[str, dict[str, Any]] = {}
                for run in wf_runs:
                    if not isinstance(run, dict):
                        continue
                    wpath = str(run.get("path") or "")
                    if wpath not in eligible_wf_paths:
                        continue
                    r_rank = (
                        str(run.get("created_at") or ""),
                        run.get("id") if isinstance(run.get("id"), int) else 0,
                    )
                    prev_run = latest_run_for_wf.get(wpath)
                    if prev_run is None or r_rank > prev_run["_rank"]:
                        entry = dict(run)
                        entry["_rank"] = r_rank
                        latest_run_for_wf[wpath] = entry

                for wpath, latest_run in latest_run_for_wf.items():
                    run_id = latest_run.get("id")
                    if run_id is None:
                        continue
                    st_j, jobs_list, _ = _paginate_github_items(
                        api_caller,
                        f"/repos/{repo_slug}/actions/runs/{run_id}/jobs",
                        list_key="jobs",
                        token=token,
                        api_base=api_base,
                    )
                    if st_j == 200:
                        names_for_wf: list[str] = []
                        for job_obj in jobs_list:
                            if not isinstance(job_obj, dict):
                                continue
                            jname = str(job_obj.get("name") or "").strip()
                            if jname and jname not in NON_PR_SYSTEM_CHECK_NAMES and jname not in names_for_wf:
                                names_for_wf.append(jname)
                        if names_for_wf:
                            wf_jobs_by_path[wpath] = names_for_wf

        for wpath in eligible_wf_paths:
            if wpath in wf_jobs_by_path:
                for jname in wf_jobs_by_path[wpath]:
                    if jname not in resolved_names:
                        resolved_names.append(jname)
                continue

            for cand in static_candidates:
                if cand["workflow"] != wpath:
                    continue
                if not cand["needsLiveMatrixExpansion"]:
                    if cand["name"] not in resolved_names:
                        resolved_names.append(cand["name"])
                else:
                    dyn_re = _compile_dynamic_job_regex(cand)
                    matched_any = False
                    if dyn_re is not None:
                        for live_name, meta in sorted(by_name.items()):
                            if live_name in NON_PR_SYSTEM_CHECK_NAMES:
                                continue
                            if meta.get("appId") == GITHUB_ACTIONS_APP_ID and dyn_re.match(live_name):
                                matched_any = True
                                if live_name not in resolved_names:
                                    resolved_names.append(live_name)
                    if not matched_any and cand["name"] not in resolved_names:
                        resolved_names.append(cand["name"])

    checks_out: list[dict[str, Any]] = []
    failed_or_missing: list[str] = []
    for cname in resolved_names:
        live = by_name.get(cname)
        if not live:
            failed_or_missing.append(f"'{cname}' (not found in check-runs for {ref})")
            checks_out.append({"context": cname, "integration_id": GITHUB_ACTIONS_APP_ID})
            continue
        if live["status"] != "completed" or live["conclusion"] not in ("success", "skipped", "neutral"):
            failed_or_missing.append(
                f"'{cname}' (status={live['status']}, conclusion={live['conclusion']})"
            )
        app_id = live["appId"] if isinstance(live.get("appId"), int) else GITHUB_ACTIONS_APP_ID
        checks_out.append({"context": cname, "integration_id": app_id})

    return {
        "ok": len(failed_or_missing) == 0,
        "httpStatus": 200,
        "error": (
            "Refusing to lock unverified or failing CI checks: " + "; ".join(failed_or_missing)
            if failed_or_missing
            else ""
        ),
        "checks": checks_out,
        "failedOrMissing": failed_or_missing,
    }


def build_two_layer_rulesets(
    *,
    mode: str,
    required_checks: list[dict[str, Any]],
    approvals: int | None = None,
    has_codeowners: bool = False,
) -> tuple[dict[str, Any], dict[str, Any]]:
    if mode not in ("solo", "team"):
        raise ValueError(f"Unsupported mode '{mode}'. Expected 'solo' or 'team'.")

    effective_approvals = approvals if approvals is not None else (0 if mode == "solo" else 1)
    if (
        isinstance(effective_approvals, bool)
        or not isinstance(effective_approvals, int)
        or not (0 <= effective_approvals <= 10)
    ):
        raise ValueError(
            f"Invalid required approving review count '{effective_approvals}'; GitHub requires an integer between 0 and 10."
        )

    bypass_actors = (
        [
            {
                "actor_id": REPOSITORY_ADMIN_ROLE_ID,
                "actor_type": "RepositoryRole",
                "bypass_mode": "always",
            }
        ]
        if mode == "solo"
        else []
    )

    safety_ruleset: dict[str, Any] = {
        "name": SAFETY_RULESET_NAME,
        "target": "branch",
        "enforcement": "active",
        "bypass_actors": [],
        "conditions": {
            "ref_name": {
                "include": ["~DEFAULT_BRANCH"],
                "exclude": [],
            }
        },
        "rules": [
            {"type": "deletion"},
            {"type": "non_fast_forward"},
        ],
    }

    ci_rules: list[dict[str, Any]] = [
        {
            "type": "pull_request",
            "parameters": {
                "dismiss_stale_reviews_on_push": True,
                "require_code_owner_review": bool(mode == "team" and has_codeowners),
                "require_last_push_approval": False,
                "required_approving_review_count": effective_approvals,
                "required_review_thread_resolution": True,
            },
        }
    ]
    if required_checks:
        ci_rules.append({
            "type": "required_status_checks",
            "parameters": {
                "strict_required_status_checks_policy": bool(mode == "team"),
                "do_not_enforce_on_create": False,
                "required_status_checks": required_checks,
            },
        })

    ci_ruleset: dict[str, Any] = {
        "name": CI_RULESET_NAME,
        "target": "branch",
        "enforcement": "active",
        "bypass_actors": bypass_actors,
        "conditions": {
            "ref_name": {
                "include": ["~DEFAULT_BRANCH"],
                "exclude": [],
            }
        },
        "rules": ci_rules,
    }
    return safety_ruleset, ci_ruleset


def build_manual_fallback_guide(
    *,
    provider: str,
    repo_slug: str,
    default_branch: str,
    mode: str,
    check_names: list[str],
    reason: str,
    secret: str = "",
) -> dict[str, Any]:
    checks_desc = ", ".join(check_names) if check_names else "(none detected)"
    if provider == "gitlab":
        steps = [
            f"Open GitLab Project '{repo_slug}' -> Settings -> Repository -> Protected branches.",
            f"Protect '{default_branch}': set 'Allowed to force push' = Disabled, 'Allowed to merge' = Maintainers/Developers.",
            f"Set 'Allowed to push and merge' = {'Maintainers' if mode == 'solo' else 'No one (PR/MR only)'}.",
            "Under Settings -> Merge requests -> Merge checks, enable 'Pipelines must succeed' and 'All threads must be resolved'.",
        ]
    elif provider == "gitea":
        steps = [
            f"Open Gitea/Forgejo Repository '{repo_slug}' -> Settings -> Branches -> Add New Branch Protection Rule for '{default_branch}'.",
            "Disable force push and branch deletion.",
            f"Enable status checks ({checks_desc}) and {'allow admin push' if mode == 'solo' else 'require Pull Request approvals'}.",
        ]
    else:
        steps = [
            f"Open GitHub Repository '{repo_slug or '<owner/repo>'}' -> Settings -> Rules -> Rulesets -> New branch ruleset.",
            f"Ruleset 1 ('{SAFETY_RULESET_NAME}'): Target Default branch ('{default_branch}'), Bypass list = EMPTY, enable 'Restrict deletions' + 'Block force pushes'.",
            (
                f"Ruleset 2 ('{CI_RULESET_NAME}'): Target Default branch ('{default_branch}'), "
                f"Bypass list = {'Repository admin (Always allow)' if mode == 'solo' else 'EMPTY'}, "
                f"enable 'Require a pull request before merging' + 'Require status checks to pass' ({checks_desc})."
            ),
        ]
    return {
        "applied": False,
        "fallback": True,
        "provider": provider,
        "reason": _redact_text(reason, secret=secret),
        "defaultBranch": default_branch,
        "mode": mode,
        "requiredChecks": check_names,
        "manualSteps": steps,
    }


def _resolve_apply_checks(
    *,
    repo_slug: str,
    default_branch: str,
    ref: str,
    mode: str,
    audit_report: dict[str, Any],
    explicit_checks: list[str] | None,
    approvals: int | None,
    allow_unverified_checks: bool,
    dry_run: bool,
    token: str,
    api_base: str,
    api_caller: Any,
    static_names: list[str],
    display_check_names: list[str],
    has_unexpanded_dynamic: bool,
    has_codeowners: bool,
    planned_rulesets: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
    """Resolve live-verified required checks for ``apply_github_rulesets``.

    Returns ``(verified_checks, early_result)``; when ``early_result`` is not None
    the caller must return it unchanged (manual fallback, dry-run preview, or refusal).
    """
    live_check_res = resolve_and_verify_live_checks(
        repo_slug=repo_slug,
        ref=ref or default_branch,
        audit_report=audit_report,
        explicit_checks=explicit_checks,
        token=token,
        api_base=api_base,
        api_caller=api_caller,
    )

    if not live_check_res["ok"]:
        if not dry_run and live_check_res.get("httpStatus") in (401, 403) and not allow_unverified_checks:
            guide = build_manual_fallback_guide(
                provider="github",
                repo_slug=repo_slug,
                default_branch=default_branch,
                mode=mode,
                check_names=display_check_names,
                reason=live_check_res["error"],
                secret=token,
            )
            guide["ok"] = True
            guide["plannedRulesets"] = planned_rulesets
            return [], guide

        if not allow_unverified_checks:
            if dry_run:
                preview_checks = live_check_res["checks"] or [
                    {"context": n, "integration_id": GITHUB_ACTIONS_APP_ID} for n in static_names
                ]
                safety_rs, ci_rs = build_two_layer_rulesets(
                    mode=mode,
                    required_checks=preview_checks,
                    approvals=approvals,
                    has_codeowners=has_codeowners,
                )
                return [], {
                    "ok": True,
                    "applied": False,
                    "dryRun": True,
                    "warning": live_check_res["error"],
                    "repoSlug": repo_slug,
                    "defaultBranch": default_branch,
                    "mode": mode,
                    "requiredChecks": [c["context"] for c in preview_checks],
                    "rulesets": [safety_rs, ci_rs],
                }
            return [], {
                "ok": False,
                "applied": False,
                "error": live_check_res["error"],
                "failedOrMissingChecks": live_check_res["failedOrMissing"],
            }

    verified_checks = live_check_res["checks"]
    if allow_unverified_checks:
        unresolved_expr = [
            c["context"]
            for c in verified_checks
            if EXPR_RE.search(c["context"])
        ]
        if unresolved_expr or (not verified_checks and has_unexpanded_dynamic):
            return [], {
                "ok": False,
                "applied": False,
                "error": (
                    "Refusing --allow-unverified-checks with unexpanded matrix/dynamic/reusable jobs; "
                    "pass explicit --check <expanded-name> flags instead."
                ),
            }
        if not verified_checks and static_names:
            verified_checks = [
                {"context": n, "integration_id": GITHUB_ACTIONS_APP_ID} for n in static_names
            ]
    return verified_checks, None


def _upsert_two_layer_rulesets(
    *,
    repo_slug: str,
    default_branch: str,
    mode: str,
    safety_rs: dict[str, Any],
    ci_rs: dict[str, Any],
    verified_checks: list[dict[str, Any]],
    token: str,
    api_base: str,
    api_caller: Any,
) -> dict[str, Any]:
    """Create/update the two repository rulesets and read back effective branch rules."""
    check_names = [c["context"] for c in verified_checks]
    st_list, existing_list, list_err = _paginate_github_items(
        api_caller,
        f"/repos/{repo_slug}/rulesets?includes_parents=false",
        list_key=None,
        token=token,
        api_base=api_base,
    )
    if st_list in (401, 403, 404):
        msg = list_err.get("message", f"HTTP {st_list}") if isinstance(list_err, dict) else f"HTTP {st_list}"
        guide = build_manual_fallback_guide(
            provider="github",
            repo_slug=repo_slug,
            default_branch=default_branch,
            mode=mode,
            check_names=check_names,
            reason=f"GitHub Rulesets API returned HTTP {st_list} ({msg}).",
            secret=token,
        )
        guide["ok"] = True
        guide["plannedRulesets"] = [safety_rs, ci_rs]
        return guide
    if st_list != 200:
        return {
            "ok": False,
            "applied": False,
            "error": f"Unexpected response listing rulesets: HTTP {st_list}",
        }

    existing_by_name = {
        str(item.get("name") or ""): item.get("id")
        for item in existing_list
        if isinstance(item, dict)
        and item.get("id") is not None
        and item.get("source_type") in (None, "", "Repository")
    }

    operations: list[dict[str, Any]] = []
    for payload in (safety_rs, ci_rs):
        rname = payload["name"]
        existing_id = existing_by_name.get(rname)
        if existing_id is not None:
            method, path, action = "PUT", f"/repos/{repo_slug}/rulesets/{existing_id}", "updated"
        else:
            method, path, action = "POST", f"/repos/{repo_slug}/rulesets", "created"
        st_op, res_op = api_caller(method, path, token=token, api_base=api_base, payload=payload)
        msg = res_op.get("message", f"HTTP {st_op}") if isinstance(res_op, dict) else f"HTTP {st_op}"

        if st_op in (401, 403) and not operations:
            guide = build_manual_fallback_guide(
                provider="github",
                repo_slug=repo_slug,
                default_branch=default_branch,
                mode=mode,
                check_names=check_names,
                reason=f"GitHub Rulesets write returned HTTP {st_op} ({msg}).",
                secret=token,
            )
            guide["ok"] = True
            guide["plannedRulesets"] = [safety_rs, ci_rs]
            return guide
        if st_op not in (200, 201):
            return {
                "ok": False,
                "applied": bool(operations),
                "operations": operations,
                "error": f"Failed to upsert ruleset '{rname}': HTTP {st_op} ({_redact_text(str(msg), secret=token)})",
            }
        operations.append({
            "name": rname,
            "id": res_op.get("id", existing_id) if isinstance(res_op, dict) else existing_id,
            "action": action,
        })

    encoded_branch = urllib.parse.quote(default_branch, safe="")
    st_eff, eff_rules = api_caller(
        "GET",
        f"/repos/{repo_slug}/rules/branches/{encoded_branch}",
        token=token,
        api_base=api_base,
    )
    effective_types = (
        [r.get("type") for r in eff_rules if isinstance(r, dict)]
        if st_eff == 200 and isinstance(eff_rules, list)
        else []
    )

    return {
        "ok": True,
        "applied": True,
        "repoSlug": repo_slug,
        "defaultBranch": default_branch,
        "mode": mode,
        "requiredChecks": check_names,
        "operations": operations,
        "effectiveRuleTypes": effective_types,
    }


def apply_github_rulesets(
    *,
    repo_slug: str,
    default_branch: str,
    ref: str,
    mode: str,
    audit_report: dict[str, Any],
    explicit_checks: list[str] | None = None,
    approvals: int | None = None,
    allow_unverified_checks: bool = False,
    dry_run: bool = False,
    token: str = "",
    api_base: str = "https://api.github.com",
    api_caller: Any = github_api_request,
) -> dict[str, Any]:
    candidates = audit_report["candidateRequiredChecks"]
    static_names = (
        [c.strip() for c in explicit_checks if c.strip()]
        if explicit_checks
        else [c["name"] for c in candidates if not c["needsLiveMatrixExpansion"]]
    )
    display_check_names = (
        [c.strip() for c in explicit_checks if c.strip()]
        if explicit_checks
        else [
            (f"{c['name']} [expand matrix/reusable]" if c["needsLiveMatrixExpansion"] else c["name"])
            for c in candidates
        ]
    )
    has_unexpanded_dynamic = bool(
        not explicit_checks and any(c["needsLiveMatrixExpansion"] for c in candidates)
    )
    has_codeowners = bool(audit_report["governance"].get(".github/CODEOWNERS"))

    try:
        preview_safety, preview_ci = build_two_layer_rulesets(
            mode=mode,
            required_checks=[{"context": n, "integration_id": GITHUB_ACTIONS_APP_ID} for n in static_names],
            approvals=approvals,
            has_codeowners=has_codeowners,
        )
    except ValueError as exc:
        return {"ok": False, "applied": False, "error": str(exc)}

    if dry_run and not token:
        out: dict[str, Any] = {
            "ok": True,
            "applied": False,
            "dryRun": True,
            "repoSlug": repo_slug,
            "defaultBranch": default_branch,
            "mode": mode,
            "requiredChecks": static_names,
            "rulesets": [preview_safety, preview_ci],
        }
        if has_unexpanded_dynamic:
            out["warning"] = (
                "Matrix/dynamic/reusable jobs detected; run without --no-network (with credentials) "
                "or pass --check <expanded-name> to preview expanded check contexts."
            )
        return out

    if not validate_github_repo_slug(repo_slug):
        return {
            "ok": False,
            "applied": False,
            "error": f"Invalid or missing GitHub repository slug '{_redact_text(repo_slug, secret=token)}'; expected 'owner/repo'.",
        }

    if not token and not dry_run:
        guide = build_manual_fallback_guide(
            provider="github",
            repo_slug=repo_slug,
            default_branch=default_branch,
            mode=mode,
            check_names=display_check_names,
            reason="No GitHub admin credential found in environment, gh CLI, or git credential helper.",
        )
        guide["ok"] = True
        guide["plannedRulesets"] = [preview_safety, preview_ci]
        return guide

    verified_checks, early_result = _resolve_apply_checks(
        repo_slug=repo_slug,
        default_branch=default_branch,
        ref=ref,
        mode=mode,
        audit_report=audit_report,
        explicit_checks=explicit_checks,
        approvals=approvals,
        allow_unverified_checks=allow_unverified_checks,
        dry_run=dry_run,
        token=token,
        api_base=api_base,
        api_caller=api_caller,
        static_names=static_names,
        display_check_names=display_check_names,
        has_unexpanded_dynamic=has_unexpanded_dynamic,
        has_codeowners=has_codeowners,
        planned_rulesets=[preview_safety, preview_ci],
    )
    if early_result is not None:
        return early_result

    safety_rs, ci_rs = build_two_layer_rulesets(
        mode=mode,
        required_checks=verified_checks,
        approvals=approvals,
        has_codeowners=has_codeowners,
    )

    if dry_run:
        return {
            "ok": True,
            "applied": False,
            "dryRun": True,
            "repoSlug": repo_slug,
            "defaultBranch": default_branch,
            "mode": mode,
            "requiredChecks": [c["context"] for c in verified_checks],
            "rulesets": [safety_rs, ci_rs],
        }

    return _upsert_two_layer_rulesets(
        repo_slug=repo_slug,
        default_branch=default_branch,
        mode=mode,
        safety_rs=safety_rs,
        ci_rs=ci_rs,
        verified_checks=verified_checks,
        token=token,
        api_base=api_base,
        api_caller=api_caller,
    )


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------

def cmd_audit(args: argparse.Namespace) -> int:
    report = audit_repository_hardening(
        args.repo,
        require_governance_files=not args.skip_governance_files,
        remote_name=args.remote,
    )
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    elif report["ok"]:
        wf_cnt = len(report["workflows"])
        chk_cnt = len(report["candidateRequiredChecks"])
        print(
            f"Hardening audit passed ({wf_cnt} workflow(s), {chk_cnt} PR-eligible required check(s))."
        )
    else:
        print(f"Hardening audit failed with {len(report['findings'])} finding(s):", file=sys.stderr)
        for item in report["findings"]:
            loc = f"{item['path']}:{item['line']}" if item["line"] else item["path"]
            print(f"  - [{item['rule']}] {loc}: {item['message']}", file=sys.stderr)
    return 0 if report["ok"] else 1


def cmd_inspect(args: argparse.Namespace) -> int:
    report = audit_repository_hardening(
        args.repo,
        require_governance_files=True,
        remote_name=args.remote,
    )
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        rem = report["remote"]
        print(f"Repository: {report['repo']}")
        print(f"Git Host: {rem['provider']} ({rem['repoSlug'] or 'no remote'})")
        print(f"Default Branch: {report['defaultBranch']}")
        print(f"PR-Eligible Required Status Checks ({len(report['candidateRequiredChecks'])}):")
        for c in report["candidateRequiredChecks"]:
            dyn = " [matrix/dynamic/reusable]" if c["needsLiveMatrixExpansion"] else ""
            print(f"  - {c['name']} ({c['workflow']}#{c['jobId']}){dyn}")
        if report["excludedWorkflows"]:
            print("Excluded Non-PR / Path-Filtered Workflows (anti-deadlock):")
            for ex in report["excludedWorkflows"]:
                print(f"  - {ex['workflow']}: {ex['reason']}")
        print(f"Local Hardening Findings: {len(report['findings'])}")
    return 0


def cmd_apply(args: argparse.Namespace) -> int:
    report = audit_repository_hardening(
        args.repo,
        require_governance_files=False,
        remote_name=args.remote,
    )
    provider = report["remote"]["provider"]
    repo_slug = args.repo_slug or report["remote"]["repoSlug"]
    default_branch = args.branch or report["defaultBranch"]
    ref = args.ref or report["headSha"] or default_branch

    if provider != "github" and not args.repo_slug and not (args.dry_run and provider == "none"):
        static_names = args.check or [c["name"] for c in report["candidateRequiredChecks"]]
        guide = build_manual_fallback_guide(
            provider=provider,
            repo_slug=repo_slug,
            default_branch=default_branch,
            mode=args.mode,
            check_names=static_names,
            reason=f"Automated Rulesets API applies to GitHub; detected provider '{provider}'.",
        )
        guide["ok"] = True
        if args.json:
            print(json.dumps(guide, ensure_ascii=False, indent=2))
        else:
            print(f"Manual branch protection checklist ({provider}):")
            for step in guide["manualSteps"]:
                print(f"  - {step}")
        return 0

    host = report["remote"]["host"] or "github.com"
    try:
        api_base = resolve_github_api_base(host, args.api_base)
    except ValueError as exc:
        err_out = {"ok": False, "applied": False, "error": str(exc)}
        if args.json:
            print(json.dumps(err_out, ensure_ascii=False, indent=2))
        else:
            print(f"Branch ruleset setup failed: {exc}", file=sys.stderr)
        return 1

    allow_helpers = _api_base_matches_git_host(host, api_base)
    token = (
        ""
        if (args.dry_run and (args.no_network or provider == "none" and not args.repo_slug))
        else resolve_github_token(host, allow_host_helpers=allow_helpers)
    )
    result = apply_github_rulesets(
        repo_slug=repo_slug,
        default_branch=default_branch,
        ref=ref,
        mode=args.mode,
        audit_report=report,
        explicit_checks=args.check or None,
        approvals=args.approvals,
        allow_unverified_checks=args.allow_unverified_checks,
        dry_run=args.dry_run,
        token=token,
        api_base=api_base,
    )

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    elif not result.get("ok"):
        print(f"Branch ruleset setup failed: {result.get('error')}", file=sys.stderr)
        return 1
    elif result.get("dryRun"):
        if result.get("warning"):
            print(f"Warning: {result['warning']}", file=sys.stderr)
        print(
            f"[dry-run] Planned 2 layered rulesets on {repo_slug or '<local-repo>'} "
            f"({default_branch}, mode={args.mode}):"
        )
        for rs in result["rulesets"]:
            print(
                f"  - {rs['name']} (bypass_actors={len(rs['bypass_actors'])}, "
                f"rules={[r['type'] for r in rs['rules']]})"
            )
        print(f"Planned required status checks: {', '.join(result.get('requiredChecks') or []) or '(none)'}")
    elif result.get("fallback"):
        print(f"Note: {result['reason']}")
        print("Follow these exact manual branch protection steps:")
        for step in result["manualSteps"]:
            print(f"  - {step}")
    else:
        print(f"Applied two-layer branch rulesets on {repo_slug} ({default_branch}, mode={args.mode}):")
        for op in result["operations"]:
            print(f"  - [{op['action']}] {op['name']} (id={op['id']})")
        print(f"Required status checks: {', '.join(result['requiredChecks']) or '(none)'}")
        print(f"Effective rules on '{default_branch}': {result['effectiveRuleTypes']}")
    return 0 if result.get("ok") else 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Audit CI workflow supply-chain security and apply two-layer branch protection rulesets."
    )
    sub = parser.add_subparsers(dest="subcommand", required=True)

    p_audit = sub.add_parser("audit", help="Verify workflow SHA-pinning, permissions, timeouts, and governance files")
    p_audit.add_argument("--repo", type=Path, default=Path("."), help="Repository root directory")
    p_audit.add_argument("--remote", default="origin", help="Git remote name (default: origin)")
    p_audit.add_argument("--skip-governance-files", action="store_true", help="Audit workflows only")
    p_audit.add_argument("--json", action="store_true", help="Emit JSON report")

    p_insp = sub.add_parser("inspect", help="Inspect Git host and PR-eligible required status checks")
    p_insp.add_argument("--repo", type=Path, default=Path("."), help="Repository root directory")
    p_insp.add_argument("--remote", default="origin", help="Git remote name (default: origin)")
    p_insp.add_argument("--json", action="store_true", help="Emit JSON report")

    p_apply = sub.add_parser("apply", help="Idempotently apply two-layer GitHub branch protection rulesets")
    p_apply.add_argument("--repo", type=Path, default=Path("."), help="Repository root directory")
    p_apply.add_argument("--remote", default="origin", help="Git remote name (default: origin)")
    p_apply.add_argument("--repo-slug", default="", help="Override GitHub owner/repo slug")
    p_apply.add_argument("--branch", default="", help="Override default branch name")
    p_apply.add_argument("--ref", default="", help="Commit SHA/ref to verify live check-runs against")
    p_apply.add_argument(
        "--mode",
        choices=("solo", "team"),
        default="solo",
        help="'solo' lets Repository Admin fast-forward push while locking force-push/delete; 'team' requires PRs for all",
    )
    p_apply.add_argument("--approvals", type=int, default=None, help="Override required PR approving review count (0-10)")
    p_apply.add_argument("--check", action="append", default=[], help="Explicit required status check name (repeatable)")
    p_apply.add_argument(
        "--allow-unverified-checks",
        action="store_true",
        help="Allow configuring static checks before their first green cloud run",
    )
    p_apply.add_argument("--dry-run", action="store_true", help="Preview ruleset payloads without mutating GitHub")
    p_apply.add_argument("--no-network", action="store_true", help="Skip live API lookup during --dry-run")
    p_apply.add_argument("--api-base", default="", help="GitHub API base URL (auto-derived from remote host when omitted)")
    p_apply.add_argument("--json", action="store_true", help="Emit JSON output")

    args = parser.parse_args(argv)
    if args.subcommand == "audit":
        return cmd_audit(args)
    if args.subcommand == "inspect":
        return cmd_inspect(args)
    return cmd_apply(args)


if __name__ == "__main__":
    raise SystemExit(main())
