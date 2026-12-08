/**
 * Single-box omni intent parser:
 * browse / search_or_create / clone_repo / checkout_pr / cut_worktree.
 */

import { slugify } from "./naming.ts";
import { hasControlChars } from "./posix-path.ts";
import type { OmniIntent } from "./types.ts";

const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function stripGitSuffix(repo: string): string {
  return repo.endsWith(".git") ? repo.slice(0, -4) : repo;
}

function validSegments(segments: readonly string[]): boolean {
  return segments.length > 0 && segments.every((s) => SEGMENT_RE.test(s) && s !== "." && s !== "..");
}

export interface ParsedRemote {
  readonly host: string;
  readonly ownerSegments: readonly string[];
  readonly repo: string;
  readonly remoteUrl: string;
  readonly prNumber: number | null;
}

function parseHttpsRemote(token: string): ParsedRemote | null {
  const match = /^https:\/\/(?:[^@/\s]+@)?([A-Za-z0-9.-]+(?::\d+)?)\/([^?#\s]+?)\/?(?:[?#].*)?$/.exec(token);
  if (match === null) return null;
  const host = (match[1] ?? "").toLowerCase();
  const segments = (match[2] ?? "").split("/").filter((s) => s.length > 0);
  const isGithub = host === "github.com" || host === "www.github.com";
  if (isGithub) {
    if (segments.length < 2) return null;
    const owner = segments[0] ?? "";
    const repo = stripGitSuffix(segments[1] ?? "");
    if (!validSegments([owner, repo])) return null;
    const remoteUrl = `https://github.com/${owner}/${repo}.git`;
    if (segments[2] === "pull" && segments[3] !== undefined && /^\d+$/.test(segments[3])) {
      const prNumber = Number.parseInt(segments[3], 10);
      if (prNumber > 0) return { host: "github.com", ownerSegments: [owner], repo, remoteUrl, prNumber };
      return null;
    }
    return { host: "github.com", ownerSegments: [owner], repo, remoteUrl, prNumber: null };
  }
  if (segments.length < 2) return null;
  const repo = stripGitSuffix(segments[segments.length - 1] ?? "");
  const ownerSegments = segments.slice(0, -1);
  if (!validSegments([...ownerSegments, repo])) return null;
  return { host, ownerSegments, repo, remoteUrl: token.replace(/[?#].*$/, ""), prNumber: null };
}

function parseScpRemote(token: string): ParsedRemote | null {
  const match = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):(?!\/)([^\s]+)$/.exec(token);
  if (match === null) return null;
  const segments = (match[3] ?? "").split("/").filter((s) => s.length > 0);
  if (segments.length < 2) return null;
  const repo = stripGitSuffix(segments[segments.length - 1] ?? "");
  const ownerSegments = segments.slice(0, -1);
  if (!validSegments([...ownerSegments, repo])) return null;
  return { host: (match[2] ?? "").toLowerCase(), ownerSegments, repo, remoteUrl: token, prNumber: null };
}

function parseSshUrlRemote(token: string): ParsedRemote | null {
  const match = /^ssh:\/\/(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+)(?::\d+)?\/([^\s?#]+?)\/?$/.exec(token);
  if (match === null) return null;
  const segments = (match[2] ?? "").split("/").filter((s) => s.length > 0);
  if (segments.length < 2) return null;
  const repo = stripGitSuffix(segments[segments.length - 1] ?? "");
  const ownerSegments = segments.slice(0, -1);
  if (!validSegments([...ownerSegments, repo])) return null;
  return { host: (match[1] ?? "").toLowerCase(), ownerSegments, repo, remoteUrl: token, prNumber: null };
}

function parseGhShorthand(token: string): ParsedRemote | null {
  const match = /^gh:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/.exec(token);
  if (match === null) return null;
  const owner = match[1] ?? "";
  const repo = stripGitSuffix(match[2] ?? "");
  if (!validSegments([owner, repo])) return null;
  return {
    host: "github.com",
    ownerSegments: [owner],
    repo,
    remoteUrl: `https://github.com/${owner}/${repo}.git`,
    prNumber: null,
  };
}

/** Parses a single remote token (no custom suffix). */
export function parseRemote(token: string): ParsedRemote | null {
  if (token.startsWith("-") || hasControlChars(token)) return null;
  return parseHttpsRemote(token) ?? parseScpRemote(token) ?? parseSshUrlRemote(token) ?? parseGhShorthand(token);
}

/** Parses the raw omni-box input into a deterministic intent. */
export function parseOmniIntent(rawInput: string): OmniIntent {
  const input = (rawInput ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (input.length === 0) return { kind: "browse" };

  const wt = /^wt\s+(\S+)(?:\s+(.+))?$/i.exec(input);
  if (wt !== null) {
    const topicRaw = (wt[2] ?? "").trim();
    return {
      kind: "cut_worktree",
      repoQuery: wt[1] ?? "",
      topic: topicRaw.length > 0 ? slugify(topicRaw) : null,
    };
  }

  const [firstToken = "", ...restTokens] = input.split(/\s+/);
  const remote = parseRemote(firstToken);
  if (remote !== null) {
    const owner = remote.ownerSegments.join("/");
    if (remote.prNumber !== null) {
      return {
        kind: "checkout_pr",
        remoteUrl: remote.remoteUrl,
        host: remote.host,
        owner,
        repo: remote.repo,
        prNumber: remote.prNumber,
        slug: slugify(`${remote.repo}-pr-${remote.prNumber}`),
      };
    }
    const suffix = restTokens.join(" ").trim();
    const customSlug = suffix.length > 0 ? slugify(suffix) : null;
    return {
      kind: "clone_repo",
      remoteUrl: remote.remoteUrl,
      host: remote.host,
      owner,
      repo: remote.repo,
      customSlug,
      slug: customSlug ?? slugify(`${remote.ownerSegments.join("-")}-${remote.repo}`),
    };
  }

  return { kind: "search_or_create", query: input, slug: slugify(input) };
}
