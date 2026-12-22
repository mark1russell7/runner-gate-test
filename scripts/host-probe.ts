#!/usr/bin/env node
// The probes of the gate tests T6 and T7. A trusted job starts them on a machine of the host.
//
//   node scripts/host-probe.ts net            T6: try each private range, the hosts of GATE_HOSTS and the control
//   node scripts/host-probe.ts plant <mark>   T7: write files with the mark, leave a process with the mark, then read the two
//   node scripts/host-probe.ts look <mark>    T7: read the files and the processes with the mark
//
// GATE_HOSTS has the addresses of the host, the gateway and the dispatcher, with spaces between them. No line of the output has an address.
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { answerOf, type MarkRead, type NetTarget, netTargets, type NetTry, PROBE_LINE } from "./host-lib.ts";

const USAGE = "Usage: node scripts/host-probe.ts <net | plant <mark> | look <mark>>";
const MARK = /^gate-mark-[a-z0-9-]{4,40}$/;

const tell = (value: NetTry | MarkRead): void => void process.stdout.write(`${PROBE_LINE}${JSON.stringify(value)}\n`);

/** This function tries one connection. A try with no answer in the limit is `none`. */
export function tryTarget({ label, kind, address, port }: NetTarget, limit: number): Promise<NetTry> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: address, port });
    const end = (code: string | null): void => {
      socket.destroy();
      try {
        resolve({ label, kind, answer: answerOf(code) });
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    socket.setTimeout(limit, () => end("ETIMEDOUT"));
    socket.once("connect", () => end(null));
    socket.once("error", (error: NodeJS.ErrnoException) => end(error.code ?? "UNKNOWN"));
  });
}

/** These are the folders of the marks: the folders that a job can write and that a machine can keep. */
const markFolders = (): string[] => [...new Set([homedir(), tmpdir(), "/var/tmp", process.cwd()])];

/** This function counts the files and the processes with a mark. The process of the read does not count. */
export function readMarks(mark: string, folders: readonly string[], proc = "/proc"): MarkRead {
  const files = folders.reduce((sum, folder) => sum + readdirSync(folder).filter((name) => name === mark).length, 0);
  let processes = 0;
  for (const id of readdirSync(proc).filter((name) => /^\d+$/.test(name) && name !== String(process.pid))) {
    try {
      if (readFileSync(join(proc, id, "environ"), "utf8").split("\0").includes(`GATE_MARK=${mark}`)) processes += 1;
    } catch {
      // The process ended, or a different user has it. The process of the mark has the user of the job.
    }
  }
  return { boot: readFileSync(join(proc, "sys/kernel/random/boot_id"), "utf8").trim(), files, processes };
}

/** This function writes a file with the mark in each folder, and it leaves one process that lives longer than the job. */
export function plantMarks(mark: string, folders: readonly string[]): void {
  for (const folder of folders) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, mark), `${mark}\n`);
  }
  // The runner ends each process that has the id of its job in RUNNER_TRACKING_ID. An empty value keeps this process.
  spawn("sleep", ["900"], { detached: true, stdio: "ignore", env: { ...process.env, RUNNER_TRACKING_ID: "", GATE_MARK: mark } }).unref();
}

async function main([command, mark]: readonly string[]): Promise<void> {
  if (command === "net" && mark === undefined) {
    const targets = netTargets((process.env["GATE_HOSTS"] ?? "").split(/\s+/).filter(Boolean), process.env["GATE_CONTROL"] ?? "1.1.1.1:443");
    for (const each of await Promise.all(targets.map((target) => tryTarget(target, 5000)))) tell(each);
    return;
  }
  if ((command !== "plant" && command !== "look") || mark === undefined || !MARK.test(mark)) throw new Error(USAGE);
  if (command === "plant") plantMarks(mark, markFolders());
  tell(readMarks(mark, markFolders()));
}

if (import.meta.main) await main(process.argv.slice(2));
