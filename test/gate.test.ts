import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";

const script = fileURLToPath(new URL("../scripts/gate.ts", import.meta.url));
const fork = "gate-fork-owner/runner-gate-test";

/**
 * This function starts the orchestrator as a person does, with Node.js and no build. A false GitHub CLI comes first in
 * the path. It answers only the read of the secret, and it writes each call to a file.
 */
function start(args: readonly string[], secretSetAt: string) {
  const folder = mkdtempSync(join(tmpdir(), "gate-test-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const bin = join(folder, "bin");
  const calls = join(folder, "calls.txt");
  const out = join(folder, "out");
  mkdirSync(bin);
  writeFileSync(calls, "");
  const gh = `#!/usr/bin/env node
const path = process.argv.at(-1);
require("node:fs").appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(" ") + "\\n");
if (!path.endsWith("/actions/secrets/GATE_RUNNER_TOKEN")) process.exit(1);
process.stdout.write(${JSON.stringify(JSON.stringify({ updated_at: secretSetAt }))});
`;
  writeFileSync(join(bin, "gh"), gh);
  chmodSync(join(bin, "gh"), 0o755);
  const done = spawnSync(process.execPath, [script, ...args, "--out", out], {
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}` },
  });
  return { status: done.status, stdout: done.stdout, stderr: done.stderr, out, calls: readFileSync(calls, "utf8").split("\n").filter(Boolean) };
}

describe("the orchestrator", () => {
  it("refuses bad arguments before it calls GitHub", () => {
    const now = new Date().toISOString();
    for (const args of [["t3", "--fork", fork], ["t1"], ["t1", "--fork", fork, "--other", "x"]]) {
      const run = start(args, now);
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("Usage: node scripts/gate.ts <t1|t2>");
      expect(run.calls).toEqual([]);
    }
    expect(start(["t1", "--fork", "no-slash"], now).stderr).toContain("names <owner>/<repo>");
    expect(start(["t2", "--fork", fork, "--hold", "601"], now).stderr).toContain("from 0 to 600");
  });

  it("starts no test with a token that can end first, and writes the record", () => {
    const setAt = "2026-01-01T00:00:00Z";
    const run = start(["t1", "--fork", fork], setAt);
    expect(run.stderr).toContain("The test did not start");
    expect(run.status).toBe(2);
    expect(run.calls).toEqual(["api repos/mark1russell7/runner-gate-test/actions/secrets/GATE_RUNNER_TOKEN"]);
    const [name = ""] = readdirSync(run.out);
    expect(run.stdout.trim()).toBe(join(run.out, name));
    expect(JSON.parse(readFileSync(join(run.out, name), "utf8"))).toMatchObject({
      format: "gate-test-record/1",
      test: "t1",
      fork,
      pull: null,
      runs: [],
      verdicts: {},
      token: { setAt, latestEnd: "2026-01-08T00:00:00.000Z" },
    });
  });
});
