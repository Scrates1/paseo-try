import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseOmniIntent, parseRemote } from "../shared/try-core/intent-parser.ts";
import {
  buildDatedName,
  formatDatePrefix,
  nextCollisionName,
  resolveUniqueName,
  slugify,
  stripDatePrefix,
} from "../shared/try-core/naming.ts";

describe("intent parser", () => {
  it("empty input browses", () => {
    assert.deepEqual(parseOmniIntent(""), { kind: "browse" });
    assert.deepEqual(parseOmniIntent("   \t "), { kind: "browse" });
  });

  it("plain words search or create with a slug", () => {
    assert.deepEqual(parseOmniIntent("kv cache"), { kind: "search_or_create", query: "kv cache", slug: "kv-cache" });
    assert.deepEqual(parseOmniIntent("s5m2_speed"), {
      kind: "search_or_create",
      query: "s5m2_speed",
      slug: "s5m2_speed",
    });
    const intent = parseOmniIntent("12-08 foo");
    assert.equal(intent.kind, "search_or_create");
  });

  it("parses https GitHub URLs", () => {
    const intent = parseOmniIntent("https://github.com/owner/repo");
    assert.deepEqual(intent, {
      kind: "clone_repo",
      remoteUrl: "https://github.com/owner/repo.git",
      host: "github.com",
      owner: "owner",
      repo: "repo",
      customSlug: null,
      slug: "owner-repo",
    });
    const withGit = parseOmniIntent("https://github.com/owner/repo.git");
    assert.equal(withGit.kind, "clone_repo");
    if (withGit.kind === "clone_repo") assert.equal(withGit.repo, "repo");
    const tree = parseOmniIntent("https://github.com/owner/repo/tree/main");
    assert.equal(tree.kind, "clone_repo");
  });

  it("parses git@ scp-style, ssh:// and gh: shorthands", () => {
    const scp = parseOmniIntent("git@github.com:owner/repo.git");
    assert.equal(scp.kind, "clone_repo");
    if (scp.kind === "clone_repo") {
      assert.equal(scp.remoteUrl, "git@github.com:owner/repo.git");
      assert.equal(scp.owner, "owner");
      assert.equal(scp.repo, "repo");
      assert.equal(scp.slug, "owner-repo");
    }
    const ssh = parseOmniIntent("ssh://git@gitlab.example.com:2222/group/sub/project.git");
    assert.equal(ssh.kind, "clone_repo");
    if (ssh.kind === "clone_repo") {
      assert.equal(ssh.host, "gitlab.example.com");
      assert.equal(ssh.owner, "group/sub");
      assert.equal(ssh.repo, "project");
      assert.equal(ssh.slug, "group-sub-project");
    }
    const gh = parseOmniIntent("gh:owner/repo");
    assert.equal(gh.kind, "clone_repo");
    if (gh.kind === "clone_repo") assert.equal(gh.remoteUrl, "https://github.com/owner/repo.git");
  });

  it("accepts an optional custom slug suffix", () => {
    const intent = parseOmniIntent("gh:owner/repo My Fork");
    assert.equal(intent.kind, "clone_repo");
    if (intent.kind === "clone_repo") {
      assert.equal(intent.customSlug, "My-Fork");
      assert.equal(intent.slug, "My-Fork");
    }
  });

  it("parses GitHub pull request URLs", () => {
    const intent = parseOmniIntent("https://github.com/owner/repo/pull/123");
    assert.deepEqual(intent, {
      kind: "checkout_pr",
      remoteUrl: "https://github.com/owner/repo.git",
      host: "github.com",
      owner: "owner",
      repo: "repo",
      prNumber: 123,
      slug: "repo-pr-123",
    });
    const files = parseOmniIntent("https://github.com/owner/repo/pull/7/files");
    assert.equal(files.kind, "checkout_pr");
  });

  it("parses wt <repo> [topic]", () => {
    assert.deepEqual(parseOmniIntent("wt fleet fix-lease"), {
      kind: "cut_worktree",
      repoQuery: "fleet",
      topic: "fix-lease",
    });
    assert.deepEqual(parseOmniIntent("WT fleet"), { kind: "cut_worktree", repoQuery: "fleet", topic: null });
    assert.deepEqual(parseOmniIntent("wt fleet fix the lease"), {
      kind: "cut_worktree",
      repoQuery: "fleet",
      topic: "fix-the-lease",
    });
    assert.equal(parseOmniIntent("wt").kind, "search_or_create");
    assert.equal(parseOmniIntent("wtf").kind, "search_or_create");
  });

  it("rejects malformed or option-injecting remotes", () => {
    assert.equal(parseRemote("--upload-pack=evil"), null);
    assert.equal(parseRemote("https://github.com/owner"), null);
    assert.equal(parseRemote("http://github.com/owner/repo"), null);
    assert.equal(parseRemote("gh:owner/re po"), null);
    assert.equal(parseRemote("gh:../etc"), null);
    assert.equal(parseOmniIntent("https://github.com/owner").kind, "search_or_create");
    assert.equal(parseOmniIntent("https://github.com/owner/repo/pull/0").kind, "search_or_create");
  });
});

describe("naming", () => {
  it("formats local date prefixes", () => {
    assert.equal(formatDatePrefix(new Date(2026, 11, 8, 23, 59)), "2026-12-08");
    assert.equal(formatDatePrefix(new Date(2026, 0, 5)), "2026-01-05");
    assert.equal(buildDatedName(new Date(2026, 11, 8), "kv cache"), "2026-12-08-kv-cache");
  });

  it("strips date prefixes", () => {
    assert.deepEqual(stripDatePrefix("2026-12-08-paseo_try"), { datePrefix: "2026-12-08", rest: "paseo_try" });
    assert.deepEqual(stripDatePrefix("paseo-fleet"), { datePrefix: null, rest: "paseo-fleet" });
  });

  it("slugifies safely", () => {
    assert.equal(slugify("  kv   cache "), "kv-cache");
    assert.equal(slugify("../../etc/passwd"), "etc-passwd");
    assert.equal(slugify("a\u0000b"), "ab");
    assert.equal(slugify(".hidden"), "hidden");
    assert.equal(slugify("!!!"), "untitled");
    assert.equal(slugify(""), "untitled");
    assert.equal(slugify("实验 一"), "实验-一");
  });

  it("increments same-day collisions", () => {
    assert.equal(nextCollisionName("2026-12-08-kv-cache"), "2026-12-08-kv-cache-2");
    assert.equal(nextCollisionName("2026-12-08-kv-cache-2"), "2026-12-08-kv-cache-3");
    assert.equal(nextCollisionName("2026-12-08-demo1"), "2026-12-08-demo2");
    assert.equal(nextCollisionName("2026-12-08-demo09"), "2026-12-08-demo10");
    assert.equal(nextCollisionName("2026-12-08-untitled"), "2026-12-08-untitled-2");
    const taken = new Set(["2026-12-08-demo1", "2026-12-08-demo2"]);
    assert.equal(resolveUniqueName("2026-12-08-demo1", (n) => taken.has(n)), "2026-12-08-demo3");
    const taken2 = new Set(["2026-12-08-kv-cache", "2026-12-08-kv-cache-2"]);
    assert.equal(resolveUniqueName("2026-12-08-kv-cache", (n) => taken2.has(n)), "2026-12-08-kv-cache-3");
    assert.equal(resolveUniqueName("free", () => false), "free");
  });
});
