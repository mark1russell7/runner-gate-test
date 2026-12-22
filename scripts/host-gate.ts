#!/usr/bin/env node
// The verdicts of the gate tests T5 to T8 from files. The script calls no service and changes no host.
//
//   node scripts/host-gate.ts t5 --log <file> [--limit <s>]
//   node scripts/host-gate.ts t6 --probe <file>
//   node scripts/host-gate.ts t7 --log <file> --first <file> --second <file> --jobs <file>
//   node scripts/host-gate.ts t8 --log <file> --jobs <file> --job <id> --down <time> --up <time>
//
// --log is the log of the dispatcher of one host, one line of JSON for each event (`journalctl -o cat`). --probe, --first and --second are logs of jobs. --jobs is the answer of the jobs of a run.
import { readFileSync } from "node:fs";
import { type ApiJob, type JobFacts, jobFacts, roundLines } from "./gate-lib.ts";
import { cleanVerdict, crashVerdict, type HostPass, hostPasses, type HostVerdict, markRead, netTries, netVerdict, stopVerdict } from "./host-lib.ts";

const USAGE = "Usage: node scripts/host-gate.ts <t5|t6|t7|t8> [--log|--probe|--first|--second|--jobs <file>] [--job <id>] [--down|--up <time>] [--limit <s>]";
const KEYS = ["log", "probe", "first", "second", "jobs", "job", "down", "up", "limit"] as const;
type Key = (typeof KEYS)[number];

/** This function reads the options, each with one value. */
function parseArgs(argv: readonly string[]): ReadonlyMap<Key, string> {
  const options = new Map<Key, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = KEYS.find((each) => `--${each}` === argv[index]);
    const value = argv[index + 1];
    if (key === undefined || value === undefined || options.has(key)) throw new Error(USAGE);
    options.set(key, value);
  }
  return options;
}

/** This function gives the verdict of one test from its options. */
export function hostGate([test, ...rest]: readonly string[], read = (path: string): string => readFileSync(path, "utf8")): HostVerdict<string> {
  const options = parseArgs(rest);
  const need = (key: Key): string => {
    const value = options.get(key);
    if (value === undefined) throw new Error(`The test ${String(test)} needs --${key}. ${USAGE}`);
    return value;
  };
  const passes = (): HostPass[] => hostPasses(roundLines(read(need("log"))));
  const jobs = (): JobFacts[] => (JSON.parse(read(need("jobs"))) as { readonly jobs: readonly ApiJob[] }).jobs.map(jobFacts);
  const time = (key: Key): number => {
    const value = Date.parse(need(key));
    if (Number.isNaN(value)) throw new Error(`The value of --${key} is not a time.`);
    return value;
  };
  const only = (found: JobFacts | undefined, name: string): JobFacts => {
    if (found === undefined) throw new Error(`The file of the jobs has no job ${name}.`);
    return found;
  };
  if (test === "t5") {
    const limit = Number(options.get("limit") ?? "120");
    if (!(limit > 0)) throw new Error("The limit is not a number of seconds more than 0.");
    return stopVerdict(passes(), limit);
  }
  if (test === "t6") return netVerdict(netTries(read(need("probe"))));
  if (test === "t7") {
    const all = jobs();
    const named = (name: string): JobFacts => only(all.find((job) => job.name === name), name);
    return cleanVerdict({ planted: markRead(read(need("first"))), next: markRead(read(need("second"))), first: named("Plant"), second: named("Look"), passes: passes() });
  }
  if (test === "t8") {
    const all = jobs();
    const id = need("job");
    return crashVerdict({ passes: passes(), down: time("down"), up: time("up"), job: only(all.find((job) => String(job.id) === id), id), jobs: all });
  }
  throw new Error(USAGE);
}

if (import.meta.main) {
  const result = hostGate(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  // The exit code 2 tells a test with no read, so a script does not take it as a failure of the host.
  process.exitCode = result.pass ? 0 : result.read ? 1 : 2;
}
