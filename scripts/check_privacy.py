#!/usr/bin/env python3
"""Cross-platform repository privacy and secret leak scanner (stdlib only, Python 3.8+)."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

SENSITIVE_PATH_RE = re.compile(
    r"(^|/)("
    r"\.env(\.[^/]+)?|"
    r"auth\.json|credentials\.json|secrets\.json|"
    r"authorized_keys|known_hosts(\.old)?|"
    r"id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|"
    r"[^/]+\.(pem|key|ppk|p12|pfx|ed25519)|"
    r"[^/]+\.ed25519\.pub"
    r")$",
    re.IGNORECASE,
)

# Built from small segments so this scanner file never self-triggers external pattern checks.
PRIVATE_KEY_HEADER_RE = re.compile(
    r"-----" + r"BEGIN (?:(?:OPENSSH|RSA|DSA|EC|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----"
)
TOKEN_PATTERNS = [
    ("private_key_header", PRIVATE_KEY_HEADER_RE),
    ("openai_key", re.compile(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b")),
    ("github_token", re.compile(r"\bgh" + r"[pousr]_[A-Za-z0-9_]{20,}\b")),
    ("github_fine_grained_pat", re.compile(r"\bgithub" + r"_pat_[A-Za-z0-9_]{20,}\b")),
    ("gitlab_token", re.compile(r"\bgl" + r"pat-[A-Za-z0-9_-]{12,}\b")),
    ("aws_access_key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    (
        "hardcoded_password",
        re.compile(r"""\bpassword\s*[:=]\s*["'][^"'\s]{4,}["']""", re.IGNORECASE),
    ),
]

PRIVATE_IPV4_RE = re.compile(
    r"(^|[^0-9])("
    r"10\.(?:\d{1,3}\.){2}\d{1,3}|"
    r"192\.168\.\d{1,3}\.\d{1,3}|"
    r"172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}"
    r")([^0-9]|$)"
)

POSIX_HOME_PATH_RE = re.compile(
    r"(?<![A-Za-z0-9])/(?:Users|home|data)/[A-Za-z0-9._-]+/"
)
WIN_HOME_PATH_RE = re.compile(
    r"(?<![A-Za-z0-9])[A-Za-z]:(?:\\+|/)Users(?:\\+|/)"
    r"(?!(?:Public|Default|Default User|All Users|Administrator|ContainerAdministrator|WDAGUtilityAccount|"
    r"runneradmin|RUNNER~\d+|developer|user|username|example|test|demo)(?:\\+|/))"
    r"[A-Za-z0-9][A-Za-z0-9._-]*(?:\\+|/)"
)

BINARY_EXTENSIONS = {
    ".png", ".jpg", ".jpeg", ".gif", ".ico", ".webp", ".pdf",
    ".zip", ".tar", ".gz", ".7z", ".exe", ".dll", ".so", ".dylib",
    ".woff", ".woff2", ".ttf", ".eot", ".pyc", ".pyo",
}

# Exempted from filename-only `sensitive_path`, while file contents are STILL scanned for real secrets/IPs/paths.
SAFE_TEMPLATE_FILENAMES = {
    ".env.example",
    ".env.sample",
    ".env.template",
}

SKIPPED_WALK_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv"}


def _is_contained_regular_file(path: Path, repo_root: Path) -> bool:
    try:
        if path.is_symlink() or not path.is_file():
            return False
        resolved_root = repo_root.resolve()
        resolved_file = path.resolve()
        return resolved_file == resolved_root or resolved_root in resolved_file.parents
    except OSError:
        return False


def list_target_files(repo_root: Path, include_untracked: bool) -> list[str]:
    repo_root = repo_root.resolve()
    git_dir = repo_root / ".git"
    if git_dir.exists():
        cmd = ["git", "-C", str(repo_root), "ls-files", "-z"]
        if include_untracked:
            cmd.extend(["--cached", "--others", "--exclude-standard"])
        res = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="surrogateescape", check=False)
        if res.returncode == 0:
            entries = [item for item in res.stdout.split("\0") if item]
            # Deduplicate (`--cached` + `--others` is disjoint, but keep deterministic order)
            seen: set[str] = set()
            ordered: list[str] = []
            for entry in entries:
                if entry not in seen:
                    seen.add(entry)
                    ordered.append(entry)
            return ordered

    files: list[str] = []
    for path in repo_root.rglob("*"):
        try:
            rel_parts = path.relative_to(repo_root).parts
        except ValueError:
            continue
        if any(part in SKIPPED_WALK_DIRS for part in rel_parts):
            continue
        if not _is_contained_regular_file(path, repo_root):
            continue
        files.append(path.relative_to(repo_root).as_posix())
    return sorted(files)


def scan_repository(
    repo_root: Path,
    *,
    include_untracked: bool = False,
    allow_private_ips: bool = False,
    allow_home_paths: bool = False,
    exclude_paths: set[str] | None = None,
) -> dict:
    repo_root = repo_root.resolve()
    user_excludes: set[str] = set()
    if exclude_paths:
        for raw_exclude in exclude_paths:
            cleaned = raw_exclude.strip().replace("\\", "/")
            while cleaned.startswith("./"):
                cleaned = cleaned[2:]
            if cleaned:
                user_excludes.add(cleaned)

    findings: list[dict] = []
    rel_files = list_target_files(repo_root, include_untracked=include_untracked)

    for rel in rel_files:
        norm_rel = rel.replace("\\", "/")
        if norm_rel in user_excludes:
            continue

        is_safe_template = Path(norm_rel).name.lower() in SAFE_TEMPLATE_FILENAMES
        if not is_safe_template and SENSITIVE_PATH_RE.search(norm_rel):
            findings.append({
                "path": norm_rel,
                "line": 0,
                "rule": "sensitive_path",
                "detail": f"Sensitive file path tracked in repository: {norm_rel}",
            })
            continue

        full_path = repo_root / norm_rel
        if not _is_contained_regular_file(full_path, repo_root) or full_path.suffix.lower() in BINARY_EXTENSIONS:
            continue

        try:
            raw_bytes = full_path.read_bytes()
        except OSError:
            continue

        if raw_bytes.startswith((b"\xff\xfe", b"\xfe\xff")):
            text = raw_bytes.decode("utf-16", errors="ignore")
        else:
            if b"\x00" in raw_bytes[:4096]:
                continue
            text = raw_bytes.decode("utf-8", errors="ignore")

        for lineno, line in enumerate(text.splitlines(), start=1):
            for rule_name, pattern in TOKEN_PATTERNS:
                if pattern.search(line):
                    findings.append({
                        "path": norm_rel,
                        "line": lineno,
                        "rule": rule_name,
                        "detail": f"Matched {rule_name} pattern.",
                    })
            if not allow_private_ips and PRIVATE_IPV4_RE.search(line):
                findings.append({
                    "path": norm_rel,
                    "line": lineno,
                    "rule": "private_ipv4",
                    "detail": "Possible machine-specific RFC 1918 private IPv4 address (use RFC 5737 doc IPs instead).",
                })
            if not allow_home_paths and (POSIX_HOME_PATH_RE.search(line) or WIN_HOME_PATH_RE.search(line)):
                findings.append({
                    "path": norm_rel,
                    "line": lineno,
                    "rule": "absolute_home_path",
                    "detail": "Absolute developer home/user path detected.",
                })

    return {
        "ok": len(findings) == 0,
        "scannedFiles": len(rel_files),
        "findings": findings,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Scan a repository for tracked sensitive files, leaked secrets, private IPv4 addresses, and developer home paths.",
    )
    parser.add_argument("--repo", type=Path, default=Path("."), help="Repository root directory (default: .)")
    parser.add_argument("--include-untracked", action="store_true", help="Also scan untracked non-ignored files")
    parser.add_argument("--allow-private-ips", action="store_true", help="Do not flag RFC 1918 private IPv4 addresses")
    parser.add_argument("--allow-home-paths", action="store_true", help="Do not flag absolute developer home paths")
    parser.add_argument("--exclude", action="append", default=[], help="Relative file path to exclude (repeatable)")
    parser.add_argument("--json", action="store_true", help="Emit JSON output")
    args = parser.parse_args(argv)

    repo_root = args.repo.resolve()
    result = scan_repository(
        repo_root,
        include_untracked=args.include_untracked,
        allow_private_ips=args.allow_private_ips,
        allow_home_paths=args.allow_home_paths,
        exclude_paths=set(args.exclude),
    )

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    elif result["ok"]:
        print(f"Privacy checks passed ({result['scannedFiles']} file(s) scanned).")
    else:
        print(f"Privacy checks failed with {len(result['findings'])} finding(s):", file=sys.stderr)
        for item in result["findings"]:
            loc = f"{item['path']}:{item['line']}" if item["line"] > 0 else item["path"]
            print(f"  - [{item['rule']}] {loc}: {item['detail']}", file=sys.stderr)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
