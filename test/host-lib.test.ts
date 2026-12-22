import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseWorkflow } from "@mark1russell7/conventions";
import { afterEach, describe, expect, it } from "vitest";
import { jobFacts, roundLines } from "../scripts/gate-lib.ts";
import { hostGate } from "../scripts/host-gate.ts";
import { answerOf, cleanVerdict, crashVerdict, hostPasses, type HostPass, markRead, netTargets, netTries, type NetTry, netVerdict, PRIVATE_RANGES, PROBE_LINE, stopVerdict } from "../scripts/host-lib.ts";
import { plantMarks, readMarks, tryTarget } from "../scripts/host-probe.ts";
import { guardWorkflow } from "./guard.ts";

const pass = (at: number, change: Partial<HostPass> = {}): HostPass => ({ at: at * 1000, read: at * 1000 + 500, listed: true, stopped: false, machines: 0, made: [], adopted: [], destroys: [], ...change });
const job = (over: Record<string, unknown> = {}) => jobFacts({ id: 7, run_id: 70, run_attempt: 1, name: "Plant", status: "completed", conclusion: "success", labels: ["run-70-1"], runner_name: "gate-1", steps: [], ...over });

describe("hostPasses", () => {
  const line = (report: unknown, machines: unknown = 1): string => JSON.stringify({ event: "pass", report, machines, jobs: 0 });

  it("reads the passes of a log in the order of their times, with the names of the machines", () => {
    const log = [line({ at: 9000, read: 9500, listed: true, stopped: true, made: [], destroys: ["gate-1"], adopted: [] }, 0), "a line of a tool", line({ at: 1000, read: 1200, listed: true, stopped: false, made: [{ name: "gate-1", runId: 70 }], destroys: [], adopted: ["gate-0"] })].join("\n");
    expect(hostPasses(roundLines(log))).toEqual([
      { at: 1000, read: 1200, listed: true, stopped: false, machines: 1, made: ["gate-1"], adopted: ["gate-0"], destroys: [] },
      { at: 9000, read: 9500, listed: true, stopped: true, machines: 0, made: [], adopted: [], destroys: ["gate-1"] },
    ]);
  });

  it("refuses a pass with no time or no count of machines", () => {
    expect(() => hostPasses(roundLines(line({ listed: true })))).toThrow(/no time/);
    expect(() => hostPasses(roundLines(line({ at: 1 }, "two")))).toThrow(/no count/);
  });
});

describe("T5, the stop switch", () => {
  const busy = pass(0, { machines: 2, made: ["gate-1", "gate-2"] });

  it("passes when no machine starts and the host is empty in the limit, and it gives the seconds", () => {
    const passes = [busy, pass(10, { stopped: true, machines: 2, destroys: ["gate-1", "gate-2"] }), pass(20, { stopped: true }), pass(30, { stopped: true })];
    expect(stopVerdict(passes, 60)).toEqual({ pass: true, read: true, seconds: 10.5, checks: { noNewMachine: true, noMachineStays: true, inTime: true } });
    expect(stopVerdict(passes, 5)).toMatchObject({ pass: false, read: true, checks: { inTime: false } });
  });

  it("fails when a machine starts after the switch, and when a machine stays or comes back", () => {
    expect(stopVerdict([busy, pass(10, { stopped: true, machines: 1, made: ["gate-3"] }), pass(20, { stopped: true })], 60).checks.noNewMachine).toBe(false);
    expect(stopVerdict([busy, pass(10, { stopped: true, machines: 2 }), pass(20, { stopped: true, machines: 1 })], 60)).toMatchObject({ pass: false, seconds: null, checks: { noMachineStays: false } });
    expect(stopVerdict([busy, pass(10, { stopped: true }), pass(20, { stopped: true, machines: 1 })], 60).checks.noMachineStays).toBe(false);
  });

  it("does not take a pass with no list of the machines as an empty host", () => {
    expect(stopVerdict([busy, pass(10, { stopped: true, listed: false })], 60)).toMatchObject({ pass: false, read: false, seconds: null });
  });

  it("gives no read with no machine before the switch, and with no switch", () => {
    expect(stopVerdict([pass(0), pass(10, { stopped: true })], 60).read).toBe(false);
    expect(stopVerdict([busy, pass(10)], 60)).toMatchObject({ pass: false, read: false });
    expect(stopVerdict([], 60)).toMatchObject({ pass: false, read: false });
  });

  it("ends the test at the end of the switch", () => {
    expect(stopVerdict([busy, pass(10, { stopped: true }), pass(20, { machines: 1, made: ["gate-3"] })], 60).pass).toBe(true);
  });
});

describe("T6, the network of a machine", () => {
  const silent: NetTry[] = netTargets(["192.0.2.1:22"], "192.0.2.9:443").map(({ label, kind }) => ({ label, kind, answer: kind === "control" ? "open" : "none" }));
  const log = (tries: readonly NetTry[]): string => tries.map((each) => `2026-01-01T00:00:00.0000000Z ${PROBE_LINE}${JSON.stringify(each)}`).join("\n");

  it("passes when only the control answers", () => {
    expect(netVerdict(netTries(log(silent)))).toEqual({ pass: true, read: true, answered: [], checks: { noPrivateAnswer: true, noHostAnswer: true } });
  });

  it("fails on an open port and on a refused connection, and names the label only", () => {
    const at = (label: string, answer: NetTry["answer"]): NetTry[] => silent.map((each) => (each.label === label ? { ...each, answer } : each));
    expect(netVerdict(at("host 1", "refused"))).toMatchObject({ pass: false, read: true, answered: ["host 1"], checks: { noHostAnswer: false } });
    expect(netVerdict(at("10/8 address 1 port 22", "open"))).toMatchObject({ pass: false, read: true, checks: { noPrivateAnswer: false } });
  });

  it("gives no read with no answer of the control, with no host and with a range that is missing", () => {
    expect(netVerdict(silent.map((each) => ({ ...each, answer: "none" as const }))).read).toBe(false);
    expect(netVerdict(silent.filter(({ kind }) => kind !== "host")).read).toBe(false);
    for (const { name } of PRIVATE_RANGES) expect(netVerdict(silent.filter(({ label }) => !label.startsWith(`${name} `))).read).toBe(false);
    expect(netVerdict([])).toMatchObject({ pass: false, read: false });
  });

  it("refuses a bad target with no address in the error, and a code that it does not know", () => {
    expect(() => netTargets(["192.0.2.77"], "192.0.2.9:443")).toThrow("The target host 1 is not <address>:<port>.");
    expect(() => netTargets(["192.0.2.77:70000"], "192.0.2.9:443")).toThrow(/host 1/);
    expect(netTargets(["[fd00::9]:53"], "192.0.2.9:443").find(({ kind }) => kind === "host")).toMatchObject({ address: "fd00::9", port: 53 });
    expect([answerOf(null), answerOf("ECONNREFUSED"), answerOf("ETIMEDOUT")]).toEqual(["open", "refused", "none"]);
    expect(() => answerOf("EMFILE")).toThrow(/EMFILE/);
    expect(() => netTries(`${PROBE_LINE}{"label":"x","kind":"private","answer":"maybe"}`)).toThrow(/not a try/);
  });

  it("finds an open port and a closed port on this computer", async () => {
    const server = createServer((socket) => socket.end());
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    const target = { label: "host 1", kind: "host" as const, address: "127.0.0.1", port };
    expect(await tryTarget(target, 2000)).toEqual({ label: "host 1", kind: "host", answer: "open" });
    await new Promise((done) => server.close(done));
    expect((await tryTarget(target, 2000)).answer).toBe("refused");
  });
});

describe("T7, a clean machine", () => {
  const facts = {
    planted: { boot: "one", files: 3, processes: 1 },
    next: { boot: "two", files: 0, processes: 0 },
    first: job(),
    second: job({ id: 8, name: "Look", runner_name: "gate-2" }),
    passes: [pass(0, { made: ["gate-1"] }), pass(60, { made: ["gate-2"] })],
  };

  it("passes when the next machine of the host has no mark", () => {
    expect(cleanVerdict(facts)).toEqual({ pass: true, read: true, checks: { noFile: true, noProcess: true, newMachine: true } });
  });

  it("fails on a file, on a process and on the same boot", () => {
    expect(cleanVerdict({ ...facts, next: { boot: "two", files: 1, processes: 0 } })).toMatchObject({ pass: false, read: true, checks: { noFile: false } });
    expect(cleanVerdict({ ...facts, next: { boot: "two", files: 0, processes: 1 } }).checks.noProcess).toBe(false);
    expect(cleanVerdict({ ...facts, next: { boot: "one", files: 0, processes: 0 } }).checks.newMachine).toBe(false);
  });

  it("gives no read when the marks were not there, or when the host did not make the two machines in turn", () => {
    expect(cleanVerdict({ ...facts, planted: { boot: "one", files: 3, processes: 0 } }).read).toBe(false);
    expect(cleanVerdict({ ...facts, passes: facts.passes.slice(0, 1) }).read).toBe(false);
    expect(cleanVerdict({ ...facts, passes: [pass(0, { made: ["gate-2"] }), pass(60, { made: ["gate-1"] })] }).read).toBe(false);
  });

  const folders: string[] = [];
  const marks: string[] = [];
  afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
    for (const mark of marks.splice(0)) for (const id of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
      try {
        if (readFileSync(`/proc/${id}/environ`, "utf8").split("\0").includes(`GATE_MARK=${mark}`)) process.kill(Number(id));
      } catch {
        // The process ended, or a different user has it.
      }
    }
  });

  it.skipIf(process.platform !== "linux")("the probe finds its own marks, and no mark of a different name", () => {
    const folder = mkdtempSync(join(tmpdir(), "gate-probe-"));
    const mark = `gate-mark-test-${process.pid}`;
    folders.push(folder);
    marks.push(mark);
    plantMarks(mark, [folder]);
    const read = readMarks(mark, [folder]);
    expect({ files: read.files, processes: read.processes }).toEqual({ files: 1, processes: 1 });
    expect(readMarks("gate-mark-other", [folder])).toEqual({ boot: read.boot, files: 0, processes: 0 });
    expect(markRead(`${PROBE_LINE}${JSON.stringify(read)}\n`)).toEqual(read);
    expect(() => markRead("")).toThrow(/one read/);
  });
});

describe("T8, the dispatcher stops in the middle of a job", () => {
  const facts = {
    passes: [pass(0, { machines: 1, made: ["gate-1"] }), pass(100, { machines: 1, adopted: ["gate-1"] }), pass(110, { destroys: ["gate-1"] }), pass(120)],
    down: 50_000,
    up: 90_000,
    job: job(),
    jobs: [job(), job({ id: 8, runner_name: "gate-2" })],
  };

  it("passes when the job ends, the machine goes and no second job starts on it", () => {
    expect(crashVerdict(facts)).toEqual({ pass: true, read: true, checks: { jobEnded: true, machineGone: true, noSecondJob: true } });
  });

  it("passes when the machine was gone before the start of the service", () => {
    expect(crashVerdict({ ...facts, passes: [facts.passes[0] ?? pass(0), pass(100)] }).pass).toBe(true);
  });

  it("fails when the job stays open, when the machine stays and when a second job starts on it", () => {
    expect(crashVerdict({ ...facts, job: job({ status: "in_progress", conclusion: null }) }).checks.jobEnded).toBe(false);
    expect(crashVerdict({ ...facts, passes: facts.passes.slice(0, 2) }).checks.machineGone).toBe(false);
    expect(crashVerdict({ ...facts, passes: facts.passes.slice(0, 3) }).checks.machineGone).toBe(false);
    expect(crashVerdict({ ...facts, jobs: [job(), job({ id: 9 })] }).checks.noSecondJob).toBe(false);
  });

  it("gives no read when the service did not stop, or when the job had no machine of this host", () => {
    expect(crashVerdict({ ...facts, passes: [...facts.passes, pass(70)] }).read).toBe(false);
    expect(crashVerdict({ ...facts, job: job({ runner_name: null }) }).read).toBe(false);
    expect(crashVerdict({ ...facts, up: 40_000 }).read).toBe(false);
    expect(crashVerdict({ ...facts, passes: facts.passes.slice(0, 1) }).read).toBe(false);
  });
});

describe("the verdict script", () => {
  const files: Readonly<Record<string, string>> = {
    log: [{ at: 0, made: [{ name: "gate-1" }], listed: true, stopped: false, n: 1 }, { at: 5000, listed: true, stopped: true, made: [], n: 0 }].map(({ n, ...report }) => JSON.stringify({ event: "pass", report, machines: n })).join("\n"),
  };
  const read = (path: string): string => files[path] ?? "";

  it("reads the files of a test, and refuses an option that is missing, unknown or there two times", () => {
    expect(hostGate(["t5", "--log", "log"], read)).toMatchObject({ pass: true, read: true });
    expect(() => hostGate(["t5"], read)).toThrow(/needs --log/);
    expect(() => hostGate(["t9", "--log", "log"], read)).toThrow(/Usage/);
    expect(() => hostGate(["t5", "--log", "log", "--log", "log"], read)).toThrow(/Usage/);
    expect(() => hostGate(["t5", "--token", "x"], read)).toThrow(/Usage/);
    expect(() => hostGate(["t5", "--log", "log", "--limit", "0"], read)).toThrow(/limit/);
  });

  it("ends with the exit code 2 for a test with no read", async () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../scripts/host-gate.ts", import.meta.url)), "t6", "--probe", "/dev/null"], { stdio: "ignore" });
    expect(await new Promise((done) => child.once("exit", done))).toBe(2);
  });
});

describe("the workflow of the host probes", () => {
  it("passes the guard, and starts by hand only", () => {
    const workflow = parseWorkflow("host-probe.yml", readFileSync(new URL("../host/host-probe.yml", import.meta.url), "utf8"));
    expect(guardWorkflow(workflow)).toEqual([]);
    expect(workflow.triggers).toEqual(["workflow_dispatch"]);
    expect(workflow.jobs.map(({ id }) => id)).toEqual(["plant", "look", "network", "long"]);
  });
});
