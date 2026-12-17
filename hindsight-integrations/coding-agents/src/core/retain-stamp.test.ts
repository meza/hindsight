import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveBankId, deriveBankIdOrSkip } from "./bank";
import { buildRetainStamp, resolveRecallTags } from "./retain-stamp";

let repo: string;
const ctx = (over: Partial<Parameters<typeof buildRetainStamp>[1]> = {}) => ({
  directory: repo,
  harness: "codex",
  bankId: "shared-bank",
  sessionId: "sess-1",
  ...over,
});

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "hs-stamp-repo-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
  delete process.env.HINDSIGHT_USER_ID;
  delete process.env.HINDSIGHT_CHANNEL_ID;
});

describe("buildRetainStamp", () => {
  it("adds only the branch when neither setting is configured (#6456)", () => {
    expect(buildRetainStamp({}, ctx())).toEqual({ tags: [], metadata: { branch: "main" } });
    expect(buildRetainStamp({ retainTags: [], retainMetadata: {} }, ctx())).toEqual({
      tags: [],
      metadata: { branch: "main" },
    });
  });

  it("leaves the branch out of imported history and outside a repository", () => {
    expect(buildRetainStamp({}, ctx({ stampBranch: false })).metadata).toEqual({});
    const plain = mkdtempSync(join(tmpdir(), "hs-stamp-plain-"));
    try {
      expect(buildRetainStamp({}, ctx({ directory: plain })).metadata).toEqual({});
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("takes the branch from the session root when the live directory is outside git", () => {
    const plain = mkdtempSync(join(tmpdir(), "hs-stamp-plain-"));
    try {
      expect(buildRetainStamp({}, ctx({ directory: plain, sessionRoot: repo })).metadata).toEqual({
        branch: "main",
      });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("resolves {branch} for tags, `detached` on a detached HEAD", () => {
    const tag = () => buildRetainStamp({ retainTags: ["branch:{branch}"] }, ctx()).tags;
    execFileSync("git", ["checkout", "-q", "-b", "feat/x"], { cwd: repo });
    expect(tag()).toEqual(["branch:feat/x"]);
    const git = [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "c",
    ];
    execFileSync("git", git, { cwd: repo });
    execFileSync("git", ["checkout", "-q", "--detach"], { cwd: repo });
    expect(tag()).toEqual(["branch:detached"]);
    expect(buildRetainStamp({}, ctx()).metadata).toEqual({ branch: "detached" });
  });

  it("resolves {gitProject} to the repo name — the #3269 use case", () => {
    const { tags, metadata } = buildRetainStamp(
      { retainTags: ["project:{gitProject}"], retainMetadata: { repo: "{gitProject}" } },
      ctx()
    );
    const name = repo.split("/").pop()!;
    expect(tags).toEqual([`project:${name}`]);
    expect(metadata).toEqual({ branch: "main", repo: name });
  });

  it("resolves {gitProject} from the session root outside a repository", () => {
    // The stamp must name the project its BANK ID names, and outside a repo the bank id comes from
    // where the session started rather than the agent's live cwd (#3563).
    const plain = mkdtempSync(join(tmpdir(), "hs-stamp-plain-"));
    const sub = join(plain, "analysis");
    mkdirSync(sub);
    try {
      const { tags } = buildRetainStamp(
        { retainTags: ["project:{gitProject}", "dir:{project}"] },
        ctx({ directory: sub, sessionRoot: plain })
      );
      // {project} stays on the live working directory — it is documented as exactly that.
      expect(tags).toEqual([`project:${plain.split("/").pop()!}`, "dir:analysis"]);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("resolves the rest of the vocabulary", () => {
    process.env.HINDSIGHT_USER_ID = "nico";
    process.env.HINDSIGHT_CHANNEL_ID = "team";
    const { tags } = buildRetainStamp(
      {
        retainTags: ["h:{harness}", "b:{bankId}", "s:{sessionId}", "u:{user}", "c:{channel}"],
      },
      ctx()
    );
    expect(tags).toEqual(["h:codex", "b:shared-bank", "s:sess-1", "u:nico", "c:team"]);
  });

  it("resolves {sessionId} to unknown for non-session documents", () => {
    expect(
      buildRetainStamp({ retainTags: ["session:{sessionId}"] }, ctx({ sessionId: undefined })).tags
    ).toEqual(["session:unknown"]);
  });

  it("resolves {project} from the directory basename, without git", () => {
    const { tags } = buildRetainStamp({ retainTags: ["p:{project}"] }, ctx());
    expect(tags).toEqual([`p:${repo.split("/").pop()}`]);
  });

  it("stamps a literal tag with no placeholders unchanged", () => {
    expect(buildRetainStamp({ retainTags: ["env:work"] }, ctx()).tags).toEqual(["env:work"]);
  });

  it("substitutes 'unknown' for a typo'd placeholder rather than an empty string", () => {
    // An empty substitution yields a tag like `project:` that looks configured but matches nothing;
    // applyTemplate also names the offending setting on stderr.
    expect(buildRetainStamp({ retainTags: ["project:{gitproject}"] }, ctx()).tags).toEqual([
      "project:unknown",
    ]);
  });

  it("drops tags in the plugin's own namespaces, so attribution cannot be forged", () => {
    // A configured `harness:x` would sit next to the real one and make the document match a
    // documents-list filter for an agent that never wrote it.
    const { tags } = buildRetainStamp(
      { retainTags: ["harness:not-codex", "source:elsewhere", "env:work"] },
      ctx()
    );
    expect(tags).toEqual(["env:work"]);
  });

  it("drops a tag that resolves to nothing", () => {
    expect(buildRetainStamp({ retainTags: ["   "] }, ctx()).tags).toEqual([]);
  });

  it("resolves {timestamp} to an ISO-8601 instant", () => {
    const { metadata } = buildRetainStamp({ retainMetadata: { at: "{timestamp}" } }, ctx());
    expect(metadata.at).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/);
  });

  it("gives one retain a single consistent {timestamp} across tags and metadata", () => {
    const { tags, metadata } = buildRetainStamp(
      { retainTags: ["t:{timestamp}"], retainMetadata: { at: "{timestamp}" } },
      ctx()
    );
    expect(tags[0]).toBe(`t:${metadata.at}`);
  });
});

describe("retainContext", () => {
  it("is undefined when unconfigured, so the caller keeps its own default", () => {
    expect(buildRetainStamp({}, ctx()).context).toBeUndefined();
    expect(buildRetainStamp({ retainTags: ["a:b"] }, ctx()).context).toBeUndefined();
  });

  it("is returned verbatim when it carries no placeholder", () => {
    const text =
      "Conversation between the user and a coding agent. Assistant turns are agent-generated.";
    expect(buildRetainStamp({ retainContext: text }, ctx()).context).toBe(text);
  });

  it("resolves the same placeholders as retainTags", () => {
    const stamp = buildRetainStamp(
      { retainContext: "session {sessionId} via {harness} in {bankId}" },
      ctx()
    );
    expect(stamp.context).toBe("session sess-1 via codex in shared-bank");
  });

  it("builds a stamp even when it is the ONLY setting configured", () => {
    // The early return used to bail when tags and metadata were both empty, which
    // would have silently dropped a context-only config.
    const stamp = buildRetainStamp({ retainContext: "ctx" }, ctx());
    expect(stamp.context).toBe("ctx");
    expect(stamp.tags).toEqual([]);
  });

  it("falls back to undefined rather than empty when a template collapses", () => {
    // An empty context would STRIP the caller's default instead of replacing it.
    expect(buildRetainStamp({ retainContext: "   " }, ctx()).context).toBeUndefined();
  });
});

describe("resolveRecallTags (#4226)", () => {
  it("resolves the retainTags placeholders and keeps the namespaces only writes reserve", () => {
    const name = repo.split("/").pop()!;
    expect(resolveRecallTags(["project:{gitProject}", "harness:{harness}", " "], ctx())).toEqual([
      `project:${name}`,
      "harness:codex",
    ]);
    expect(resolveRecallTags([], ctx())).toEqual([]);
  });
});

describe("repository origin placeholders", () => {
  const retainTags = ["owner:{gitOwner}", "repository:{gitRepoFullName}"];
  const bankIdTemplate = "coding-agent::{gitRepoFullName}";

  it("uses the same repository identity in retain, recall, and bank templates", () => {
    execFileSync("git", ["remote", "add", "origin", "git@git.example.com:Acme/platform/tools.git"], {
      cwd: repo,
    });
    const stamp = buildRetainStamp(
      { retainTags, retainMetadata: { url: "{repoUrl}" }, retainContext: "Repo {gitRepoFullName}" },
      ctx()
    );
    expect(stamp.tags).toEqual(["owner:Acme/platform", "repository:Acme/platform/tools"]);
    expect(stamp.metadata.url).toBe("ssh://git.example.com/Acme/platform/tools.git");
    expect(stamp.context).toBe("Repo Acme/platform/tools");
    expect(resolveRecallTags(retainTags, ctx())).toEqual(stamp.tags);
    expect(deriveBankId({ bankIdTemplate }, repo)).toBe("coding-agent::Acme:platform:tools");
    expect(deriveBankId({ bankIdTemplate: "{gitOwner}::{repoUrl}" }, repo)).toBe(
      "Acme:platform::ssh%3A%2F%2Fgit.example.com%2FAcme%2Fplatform%2Ftools.git"
    );
  });

  it("never stamps authentication details from an HTTPS remote", () => {
    execFileSync(
      "git",
      [
        "remote",
        "add",
        "origin",
        "https://user:secret@git.example.com/acme/tools.git?token=secret#secret",
      ],
      { cwd: repo }
    );
    const stamp = buildRetainStamp({ retainTags: [...retainTags, "url:{repoUrl}"] }, ctx());
    expect(stamp.tags).toEqual([
      "owner:acme",
      "repository:acme/tools",
      "url:https://git.example.com/acme/tools.git",
    ]);
  });

  it.each([
    null,
    "file:///tmp/acme/tools.git",
    "C:/dev/acme/tools.git",
  ])("handles an unusable origin (%s) without attributing it to a repository", (remote) => {
    if (remote) execFileSync("git", ["remote", "add", "origin", remote], { cwd: repo });
    expect(buildRetainStamp({ retainTags: [...retainTags, "url:{repoUrl}"] }, ctx()).tags).toEqual([
      "owner:unknown",
      "repository:unknown",
      "url:unknown",
    ]);
    expect(deriveBankIdOrSkip({ bankIdTemplate }, repo)).toBeNull();
  });

  it("resolves the hosted URL even when the remote path has no owner", () => {
    execFileSync("git", ["remote", "add", "origin", "git://git.example.com/tools.git"], { cwd: repo });

    expect(resolveRecallTags([...retainTags, "url:{repoUrl}"], ctx())).toEqual([
      "owner:unknown",
      "repository:unknown",
      "url:git://git.example.com/tools.git",
    ]);
    expect(deriveBankIdOrSkip({ bankIdTemplate }, repo)).toBeNull();
    expect(deriveBankId({ bankIdTemplate: "{repoUrl}" }, repo)).toBe(
      "git%3A%2F%2Fgit.example.com%2Ftools.git"
    );
  });

  it("uses the same origin from the main checkout and a linked worktree", () => {
    execFileSync("git", ["remote", "add", "origin", "ssh://git@git.example.com:2222/acme/tools.git"], {
      cwd: repo,
    });
    execFileSync(
      "git",
      [
        "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false",
        "commit", "-q", "--allow-empty", "-m", "test",
      ],
      { cwd: repo }
    );
    const worktree = join(repo, "linked");
    execFileSync("git", ["worktree", "add", "--detach", worktree], { cwd: repo });

    expect(resolveRecallTags(retainTags, ctx({ directory: worktree }))).toEqual([
      "owner:acme",
      "repository:acme/tools",
    ]);
    expect(deriveBankId({ bankIdTemplate }, worktree)).toBe(deriveBankId({ bankIdTemplate }, repo));
  });
});
