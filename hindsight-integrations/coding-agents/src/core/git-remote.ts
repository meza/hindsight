import { execFileSync } from "node:child_process";

interface RepositoryRemote {
  owner: string | null;
  fullName: string | null;
  url: string;
}

function parseRemote(value: string): RepositoryRemote | null {
  // Git also accepts SCP-style SSH addresses, which are not URLs.
  const scp = value.includes("://") || /^[a-z]:/i.test(value)
    ? null
    : /^(?:[^@/:\s]+@)?(\[[0-9a-f:]+\]|[\w.-]+):\/?([^/\\].*)$/i.exec(value);
  const url = new URL(scp ? `ssh://${scp[1]}/${scp[2]}` : value);
  if (!url.hostname || !["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return null;

  const path = url.pathname.replace(/^\/|\/+$/g, "");
  const fullName = path.replace(/\.git$/, "");
  const names = fullName.split("/");
  if (names.some((name) => !/^[\w.-]+$/.test(name) || /^\.{1,2}$/.test(name))) {
    return null;
  }

  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  url.pathname = `/${path}`;
  const owner = names.slice(0, -1).join("/") || null;
  return { owner, fullName: owner ? fullName : null, url: url.href };
}

/** Read the fetch URL for origin locally. Only the sanitized result leaves this module. */
export function gitOrigin(commonDir: string): RepositoryRemote | null {
  try {
    const remote = execFileSync("git", ["--git-dir", commonDir, "remote", "get-url", "origin"], {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_COMMON_DIR: undefined,
      },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 2000,
      windowsHide: true,
    });
    return parseRemote(remote.trim());
  } catch {
    return null;
  }
}
