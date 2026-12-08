import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const RELEASE_COMMON = fileURLToPath(new URL("../../../deploy/release-common.sh", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "release-common-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** `kept_releases` on the given logs, under the options deploy.sh and rollback.sh set: its output, or the exit status. */
function keptReleases(...logs: string[]): string[] {
  const script = `set -euo pipefail; source "$1"; shift; kept=$(kept_releases "$@"); printf '%s\\n' "$kept"`;
  return execFileSync("bash", ["-c", script, "bash", RELEASE_COMMON, ...logs], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    .split("\n")
    .filter((line) => line !== "");
}

/**
 * `extract_web` for release $2 in environment directory $1, with a stand-in `docker` whose `cp` writes what the shell
 * text `image` writes into the target directory ($3): the exit status and what it said.
 */
function extractWeb(envDir: string, commit: string, image: string): { status: number | null; stderr: string } {
  const script = `set -euo pipefail; SCRIPT=test; source "$1"; dir=$2
    docker() { case $1 in create) echo container;; cp) (cd "$3" && ${image});; esac; }
    extract_web "$3" image`;
  const run = spawnSync("bash", ["-c", script, "bash", RELEASE_COMMON, envDir, commit], { encoding: "utf8" });
  return { status: run.status, stderr: run.stderr };
}

describe("extract_web (deploy/release-common.sh)", () => {
  it("copies a release's web builds into place, readable and not writable by others", () => {
    const envDir = join(dir, "plain");
    const run = extractWeb(envDir, "c1", "mkdir dashboard counter && echo app >dashboard/index.html && chmod 6777 dashboard/index.html");
    expect(run).toMatchObject({ status: 0 });
    expect(readFileSync(join(envDir, "web/releases/c1/dashboard/index.html"), "utf8")).toBe("app\n");
    // No setuid or setgid bit, and no write access for others, whatever the image set.
    expect(statSync(join(envDir, "web/releases/c1/dashboard/index.html")).mode & 0o7777).toBe(0o755);
  });

  it("refuses a release whose web builds hold a link, which Caddy would follow to its own files", () => {
    const envDir = join(dir, "linked");
    const run = extractWeb(envDir, "c2", "mkdir dashboard counter && echo app >dashboard/index.html && ln -s /data/caddy/certificates dashboard/keys");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("hold a link or a special file");
    expect(existsSync(join(envDir, "web/releases/c2"))).toBe(false);
    expect(existsSync(join(envDir, "web/releases/.c2.partial"))).toBe(false);
  });
});

const line = (n: number, what = "deploy") => `2026-11-10T00:00:00Z ${what} c${String(n)} sha256:d${String(n)}`;

// The VPS's (and CI's) GNU coreutils; macOS has no tac, so a Mac skips these.
const hasTac = spawnSync("tac", ["--version"]).status === 0;

describe.skipIf(!hasTac)("kept_releases (deploy/release-common.sh)", () => {
  it("keeps the last 5 releases that ran, newest first, once each, failed ones aside", () => {
    const log = join(dir, "small.log");
    writeFileSync(log, [line(1), line(2), line(3), line(4, "failed"), line(5), line(6), line(7), line(6, "rollback"), ""].join("\n"));
    expect(keptReleases(log)).toEqual(["c6 sha256:d6", "c7 sha256:d7", "c5 sha256:d5", "c3 sha256:d3", "c2 sha256:d2"]);
  });

  it("reads a long history to the end, so pipefail never stops the deploy with a SIGPIPE", () => {
    // Far more than a pipe holds: a pipeline that stopped reading after 5 lines would make its writer exit 141.
    const log = join(dir, "long.log");
    writeFileSync(log, `${Array.from({ length: 50_000 }, (_, n) => line(n)).join("\n")}\n`);
    expect(keptReleases(log, join(dir, "missing.log"))).toEqual(["c49999 sha256:d49999", "c49998 sha256:d49998", "c49997 sha256:d49997", "c49996 sha256:d49996", "c49995 sha256:d49995"]);
  });

  it("gives nothing, and succeeds, for an environment that never ran a release", () => {
    expect(keptReleases(join(dir, "missing.log"))).toEqual([]);
  });
});
