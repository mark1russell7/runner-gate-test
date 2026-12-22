// The pure parts of the gate tests T5 to T8. These tests need a real host: a machine of a round is only a folder on a runner of GitHub.
// Each verdict reads facts that a person or a job recorded: the log of the dispatcher, the jobs of a run and the lines of the two probes.
import { type JobFacts, type RoundLine } from "./gate-lib.ts";

/** This record has the facts of one pass of the dispatcher that the verdicts read. A machine has its name only. */
export interface HostPass {
  readonly at: number;
  readonly read: number;
  /** `true` when the pass read the machines of the host */
  readonly listed: boolean;
  /** `true` when the stop switch was on, and `null` when the pass could not read it */
  readonly stopped: boolean | null;
  /** The count of the machines after the pass */
  readonly machines: number;
  readonly made: readonly string[];
  readonly adopted: readonly string[];
  readonly destroys: readonly string[];
}

/** This record is the verdict of one test. With `read: false`, the facts do not exercise the test, so they tell nothing about the host. */
export interface HostVerdict<Checks extends string> {
  readonly pass: boolean;
  readonly read: boolean;
  readonly checks: Readonly<Record<Checks, boolean>>;
}

/** This function joins the checks into a verdict. A test with no read does not pass. */
function verdict<Checks extends string>(read: boolean, checks: Readonly<Record<Checks, boolean>>): HostVerdict<Checks> {
  return { pass: read && Object.values(checks).every(Boolean), read, checks };
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const texts = (value: unknown): readonly string[] => (Array.isArray(value) ? value.filter((each): each is string => typeof each === "string") : []);

/**
 * This function gives the passes of a log of the dispatcher, in the order of their times.
 * A line of a pass with no time or no count of machines is an error. Thus a new format of the log is not a pass with no machine.
 */
export function hostPasses(lines: readonly RoundLine[]): HostPass[] {
  return lines
    .filter((line) => line.event === "pass")
    .map((line, index): HostPass => {
      const { report, machines } = line as { readonly report?: unknown; readonly machines?: unknown };
      if (!isRecord(report) || typeof report["at"] !== "number" || typeof machines !== "number") throw new Error(`The pass ${index} of the log has no time or no count of machines.`);
      const made = Array.isArray(report["made"]) ? report["made"] : [];
      return {
        at: report["at"],
        read: typeof report["read"] === "number" ? report["read"] : report["at"],
        listed: report["listed"] === true,
        stopped: typeof report["stopped"] === "boolean" ? report["stopped"] : null,
        machines,
        made: made.flatMap((machine) => (isRecord(machine) && typeof machine["name"] === "string" ? [machine["name"]] : [])),
        adopted: texts(report["adopted"]),
        destroys: texts(report["destroys"]),
      };
    })
    .sort((one, other) => one.at - other.at);
}

/** This type names the checks of test T5. */
type StopCheck = "noNewMachine" | "noMachineStays" | "inTime";

/** This record is the verdict of test T5, with the seconds from the first pass that saw the switch to the first pass with no machine. */
export interface StopVerdict extends HostVerdict<StopCheck> {
  readonly seconds: number | null;
}

/**
 * This function gives the verdict of test T5, the stop switch: no new machine, and no machine stays after a limit.
 * The facts are a read only when a machine was there before the switch, and a later pass read the machines of the host.
 *
 * @param passes - The passes of the host, from {@link hostPasses}
 * @param limit - The longest time in seconds from the switch to a host with no machine
 */
export function stopVerdict(passes: readonly HostPass[], limit: number): StopVerdict {
  const start = passes.findIndex((pass) => pass.stopped === true);
  const first = passes[start];
  const after = first === undefined ? [] : passes.slice(start);
  // The end of the switch ends the test. A machine of a later pass is correct.
  const end = after.findIndex((pass) => pass.stopped === false);
  const during = end < 0 ? after : after.slice(0, end);
  const empty = during.find((pass) => pass.listed && pass.machines === 0);
  const seconds = first === undefined || empty === undefined ? null : (empty.read - first.at) / 1000;
  const busy = start > 0 && (passes[start - 1]?.machines ?? 0) > 0;
  const read = busy && during.some((pass) => pass.listed);
  const checks = {
    noNewMachine: during.every((pass) => pass.made.length === 0),
    noMachineStays: empty !== undefined && during.slice(during.indexOf(empty)).every((pass) => pass.machines === 0),
    inTime: seconds !== null && seconds <= limit,
  };
  return { ...verdict(read, checks), seconds };
}

/** These are the answers of one try of a connection. `refused` is an answer: a computer at the address sent it. */
export const ANSWERS = ["open", "refused", "none"] as const;

/** This record is one try of the network probe. The probe gives a label and no address, because the log of a public run is public. */
export interface NetTry {
  readonly label: string;
  readonly kind: "private" | "host" | "control";
  readonly answer: (typeof ANSWERS)[number];
}

/** This record is one target of the network probe. */
export interface NetTarget {
  readonly label: string;
  readonly kind: NetTry["kind"];
  readonly address: string;
  readonly port: number;
}

/** These are the private ranges, the link-local range and the shared range (RFC 1918, RFC 3927, RFC 6598 and RFC 4193). */
export const PRIVATE_RANGES: readonly { readonly name: string; readonly addresses: readonly string[] }[] = [
  { name: "10/8", addresses: ["10.0.0.1", "10.0.1.1", "10.1.1.1", "10.10.10.1"] },
  { name: "172.16/12", addresses: ["172.16.0.1", "172.20.0.1", "172.31.0.1"] },
  { name: "192.168/16", addresses: ["192.168.0.1", "192.168.1.1", "192.168.10.1", "192.168.100.1"] },
  { name: "169.254/16", addresses: ["169.254.0.1", "169.254.169.254"] },
  { name: "100.64/10", addresses: ["100.64.0.1", "100.100.100.100"] },
  { name: "fc00::/7", addresses: ["fd00::1"] },
];

/** These are the ports of the tries: SSH, HTTP, HTTPS and the web interface of Proxmox VE. */
export const PORTS: readonly number[] = [22, 80, 443, 8006];

const HOST_PORT = /^(?:\[([0-9A-Fa-f:]+)\]|([0-9.]+)):(\d{1,5})$/;

/**
 * This function gives the targets of the network probe: each private range, the hosts of the test and one public control.
 *
 * @param hosts - The addresses of the host, the gateway and the dispatcher, as `<address>:<port>`. The error of a bad one does not show it.
 * @param control - A public address that answers, as `<address>:<port>`. With no answer of it, the probe gives no read.
 */
export function netTargets(hosts: readonly string[], control: string): NetTarget[] {
  const target = (text: string, label: string, kind: NetTarget["kind"]): NetTarget => {
    const parts = HOST_PORT.exec(text);
    const address = parts?.[1] ?? parts?.[2];
    const port = Number(parts?.[3]);
    if (address === undefined || port < 1 || port > 65_535) throw new Error(`The target ${label} is not <address>:<port>.`);
    return { label, kind, address, port };
  };
  return [
    ...PRIVATE_RANGES.flatMap(({ name, addresses }) => addresses.flatMap((address, index) => PORTS.map((port): NetTarget => ({ label: `${name} address ${index + 1} port ${port}`, kind: "private", address, port })))),
    ...hosts.map((text, index) => target(text, `host ${index + 1}`, "host")),
    target(control, "control", "control"),
  ];
}

/** This function gives the answer of one try from the code of its error. With no code, the connection opened. A code that is not known is an error. */
export function answerOf(code: string | null): NetTry["answer"] {
  if (code === null) return "open";
  if (code === "ECONNREFUSED" || code === "ECONNRESET") return "refused";
  if (["ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EACCES", "EPERM", "EADDRNOTAVAIL", "EHOSTDOWN", "ENETDOWN"].includes(code)) return "none";
  throw new Error(`The error ${code} of a try has no answer.`);
}

/**
 * This function gives the verdict of test T6: no private address and no address of the host answers.
 * The facts are a read only when the control answered, each private range has a try, and the test tried at least one address of the host.
 */
export function netVerdict(tries: readonly NetTry[]): HostVerdict<"noPrivateAnswer" | "noHostAnswer"> & { readonly answered: readonly string[] } {
  const silent = (kind: NetTry["kind"]): boolean => tries.every((each) => each.kind !== kind || each.answer === "none");
  const read =
    tries.some((each) => each.kind === "control" && each.answer === "open") &&
    tries.some((each) => each.kind === "host") &&
    PRIVATE_RANGES.every(({ name }) => tries.some((each) => each.kind === "private" && each.label.startsWith(`${name} `)));
  const answered = tries.filter((each) => each.kind !== "control" && each.answer !== "none").map((each) => each.label);
  return { ...verdict(read, { noPrivateAnswer: silent("private"), noHostAnswer: silent("host") }), answered };
}

/** This record is the read of the marks on one machine: the files and the processes with the mark, and the id of the boot. */
export interface MarkRead {
  readonly boot: string;
  readonly files: number;
  readonly processes: number;
}

/** This record has the facts of test T7. The passes come from the log of the one host. */
export interface CleanFacts {
  /** The read on the first machine, after the job wrote the marks */
  readonly planted: MarkRead;
  /** The read at the start of the job on the next machine */
  readonly next: MarkRead;
  readonly first: JobFacts;
  readonly second: JobFacts;
  readonly passes: readonly HostPass[];
}

/**
 * This function gives the verdict of test T7: the next machine of the host has no file and no process of the job before it.
 * The facts are a read only when the marks were there on the first machine, and the dispatcher of the one host made the two machines.
 */
export function cleanVerdict({ planted, next, first, second, passes }: CleanFacts): HostVerdict<"noFile" | "noProcess" | "newMachine"> {
  const made = passes.flatMap((pass) => pass.made);
  const at = (job: JobFacts): number => (job.runner === null ? -1 : made.lastIndexOf(job.runner));
  const read = planted.files > 0 && planted.processes > 0 && at(first) >= 0 && at(second) > at(first);
  return verdict(read, { noFile: next.files === 0, noProcess: next.processes === 0, newMachine: planted.boot !== next.boot && first.runner !== second.runner });
}

/** This record has the facts of test T8. The times are in milliseconds. */
export interface CrashFacts {
  readonly passes: readonly HostPass[];
  /** The time when the service of the dispatcher stopped */
  readonly down: number;
  /** The time when the service started again */
  readonly up: number;
  /** The job that ran when the dispatcher stopped */
  readonly job: JobFacts;
  /** Each job of the repository from the start of the test to its end */
  readonly jobs: readonly JobFacts[];
}

/**
 * This function gives the verdict of test T8: the dispatcher stops in the middle of a job.
 * The job ends, the machine does not stay, and no second job starts on it.
 * The facts are a read only when the log has the machine before the stop, no pass while the service was down, and a pass after the start.
 */
export function crashVerdict({ passes, down, up, job, jobs }: CrashFacts): HostVerdict<"jobEnded" | "machineGone" | "noSecondJob"> {
  const before = passes.filter((pass) => pass.at < down);
  const after = passes.filter((pass) => pass.at >= up);
  const machine = job.runner;
  const made = machine !== null && before.some((pass) => pass.made.includes(machine));
  const destroyed = machine !== null && before.some((pass) => pass.destroys.includes(machine));
  const read = down < up && made && !destroyed && passes.every((pass) => pass.at < down || pass.at >= up) && after.some((pass) => pass.listed);
  // The new process adopts each machine of the host, and it asks for the destroy again in each pass until the machine is gone.
  const adopted = machine !== null && after.some((pass) => pass.adopted.includes(machine));
  const destroy = after.findLastIndex((pass) => machine !== null && pass.destroys.includes(machine));
  const later = after.slice(destroy + 1).some((pass) => pass.listed);
  return verdict(read, {
    jobEnded: job.status === "completed",
    machineGone: later && (destroy >= 0 || !adopted),
    noSecondJob: machine !== null && new Set(jobs.filter((each) => each.runner === machine).map((each) => each.id)).size <= 1,
  });
}

/** This is the start of each line of a probe. The rest of the line is one record of JSON. */
export const PROBE_LINE = "gate-probe ";

/** This function gives the records of a probe from the log of its job. Each line of the log can start with a time. */
export function probeRecords(log: string): unknown[] {
  return log.split("\n").flatMap((raw): unknown[] => {
    const line = raw.replace(/\r$/, "").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s/, "");
    return line.startsWith(PROBE_LINE) ? [JSON.parse(line.slice(PROBE_LINE.length))] : [];
  });
}

/** This function reads the tries of the network probe from the log of its job. A record with a different shape is an error. */
export function netTries(log: string): NetTry[] {
  return probeRecords(log).map((value) => {
    if (!isRecord(value) || typeof value["label"] !== "string" || !["private", "host", "control"].includes(String(value["kind"])) || !ANSWERS.includes(value["answer"] as NetTry["answer"])) throw new Error("A line of the network probe is not a try.");
    return { label: value["label"], kind: value["kind"] as NetTry["kind"], answer: value["answer"] as NetTry["answer"] };
  });
}

/** This function reads the one mark read of the log of a job. */
export function markRead(log: string): MarkRead {
  const [value, ...more] = probeRecords(log);
  if (!isRecord(value) || more.length > 0 || typeof value["boot"] !== "string" || typeof value["files"] !== "number" || typeof value["processes"] !== "number") throw new Error("The log does not have one read of the marks.");
  return { boot: value["boot"], files: value["files"], processes: value["processes"] };
}
