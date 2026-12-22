#!/usr/bin/env node
// The orchestrator of the gate tests T1, T2 and T4. It drives the runs with the GitHub CLI and writes one record of JSON.
//
//   node scripts/gate.ts t1 --fork <owner>/<repo> --out <folder>    T1, then T4 on the runs of the same pull request
//   node scripts/gate.ts t2 --fork <owner>/<repo> --out <folder>    T2: a fork job names the run label of a trusted run
//
// The GitHub CLI uses its own login. The orchestrator approves a run only when mayApprove of gate-lib.ts is true.
// It closes its pull request, removes its branch of the fork and cancels each run of the test that still waits.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type ApiJob,
  type ApprovalRun,
  afterTitle,
  type JobFacts,
  jobFacts,
  type LabelFacts,
  type LabelVerdict,
  labelVerdict,
  mayApprove,
  type RefusedVerdict,
  type RoundLine,
  type RunInRound,
  refusedVerdict,
  roundLines,
  runInRound,
  type TestSource,
  TOKEN_SECRET,
  tokenFresh,
  withLabel,
} from "./gate-lib.ts";

// The longest time of a test: the waits for the runs and the jobs, and two rounds of at most 33 minutes each.
const TEST_MS = 2 * 60 * 60_000;

const USAGE = "Usage: node scripts/gate.ts <t1|t2> --fork <owner>/<repo> --out <folder> [--repo <owner>/<repo>] [--hold <s>]";
const NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;

/** This record has the options of the command line. */
interface Options {
  readonly test: "t1" | "t2";
  readonly fork: string;
  readonly out: string;
  readonly repo: string;
  readonly hold: string;
}

/** This record is the part of a run of the API that the orchestrator reads. */
interface ApiRun extends ApprovalRun {
  readonly id: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly html_url: string;
  readonly display_title?: string | null;
  readonly run_attempt?: number;
}

/** This record is one approval that the orchestrator gave. */
interface Approval {
  readonly run: number;
  readonly head: unknown;
  readonly at: string;
}

/** This record is the pull request of a test, with the commits that the orchestrator pushed. */
interface Pull {
  readonly number: number;
  readonly url: string;
  readonly pushed: readonly string[];
}

/** This record is one round that ended. */
interface Round {
  readonly id: number;
  readonly url: string;
  readonly conclusion: string | null;
  readonly lines: readonly RoundLine[];
}

/** This record is a round in the record of a test. The field `round` is the result that the dispatcher wrote. */
interface RoundFacts {
  readonly id: number;
  readonly url: string;
  readonly conclusion: string | null;
  readonly round: unknown;
}

/** This record is the verdict on one refused run, with the facts that it comes from. */
interface RefusedRun extends RefusedVerdict {
  readonly run: number;
  readonly job: JobFacts;
  readonly seen: RunInRound;
}

/** This record has the verdict of each test that ended. */
interface Verdicts {
  T1?: RefusedRun;
  "T4 pull_request_target"?: RefusedRun;
  "T4 workflow_run"?: RefusedRun;
  T2?: LabelFacts & LabelVerdict;
}

/** This record is the file that the orchestrator writes. A test adds its facts to it, step by step. */
interface TestRecord {
  readonly format: "gate-test-record/1";
  readonly test: Options["test"];
  readonly nonce: string;
  readonly repo: string;
  readonly fork: string;
  readonly startedAt: string;
  pull: Pull | null;
  readonly runs: number[];
  readonly approvals: Approval[];
  readonly rounds: RoundFacts[];
  readonly verdicts: Verdicts;
  readonly notes: string[];
  token?: { readonly setAt: string; readonly latestEnd: string };
  label?: string;
  order?: { readonly forkQueued: true; readonly targetQueued: number };
  endedAt?: string;
}

function parseArgs(argv: readonly string[]): Options {
  const [test, ...rest] = argv;
  const options: { repo: string; hold: string; fork?: string; out?: string } = { repo: "mark1russell7/runner-gate-test", hold: "180" };
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index]?.replace(/^--/, "");
    const value = rest[index + 1];
    if ((key !== "fork" && key !== "out" && key !== "repo" && key !== "hold") || value === undefined) throw new Error(USAGE);
    options[key] = value;
  }
  const { fork, out } = options;
  if ((test !== "t1" && test !== "t2") || !fork || !out) throw new Error(USAGE);
  if (!NAME.test(fork) || !NAME.test(options.repo)) throw new Error("The fork and the repository are names <owner>/<repo>.");
  if (!/^\d{1,3}$/.test(options.hold) || Number(options.hold) > 600) throw new Error("The hold is a whole number of seconds from 0 to 600.");
  return { test, ...options, fork, out };
}

/** This function starts the GitHub CLI with an argv, and gives its stdout. The body goes to stdin as JSON. */
function gh(args: readonly string[], body?: unknown): string {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, input: body === undefined ? undefined : JSON.stringify(body), stdio: ["pipe", "pipe", "pipe"] });
}

/** This function reads a path of the API. The caller names the type of the answer, and the function does not check it. */
const api = <Answer>(path: string): Answer => JSON.parse(gh(["api", path])) as Answer;

/** This function sends a request that changes something, and gives the text of the answer. The text can be empty. */
const send = (method: string, path: string, body?: unknown): string => gh(["api", "-X", method, path, ...(body === undefined ? [] : ["--input", "-"])], body);

const repoRun = (repo: string, runId: number): ApiRun => api<ApiRun>(`repos/${repo}/actions/runs/${runId}`);

/** This function asks `read` again each `every` milliseconds, until it gives a value or the limit ends. */
async function waitFor<Value>(what: string, read: () => Value | null | undefined, { every = 10_000, limit = 15 * 60_000 } = {}): Promise<Value> {
  const end = Date.now() + limit;
  for (;;) {
    const value = read();
    if (value !== undefined && value !== null) return value;
    if (Date.now() > end) throw new Error(`The wait for ${what} ended after ${Math.round(limit / 1000)} s.`);
    await sleep(every);
  }
}

const runsOf = (repo: string, workflow: string, event: string): readonly ApiRun[] =>
  api<{ readonly workflow_runs: readonly ApiRun[] }>(`repos/${repo}/actions/workflows/${workflow}/runs?event=${event}&per_page=30`).workflow_runs;
const jobsOf = (repo: string, runId: number): JobFacts[] =>
  api<{ readonly jobs: readonly ApiJob[] }>(`repos/${repo}/actions/runs/${runId}/jobs?per_page=30`).jobs.map(jobFacts);

/** This function gives the job of a run of a probe, which has one job. */
function onlyJob(repo: string, runId: number): JobFacts {
  const [job] = jobsOf(repo, runId);
  if (job === undefined) throw new Error(`The run ${runId} has no job.`);
  return job;
}

/** This function gives the job `Target` of a run of trusted.yml, or `undefined` before GitHub makes it. */
const targetJobOf = (repo: string, runId: number): JobFacts | undefined => jobsOf(repo, runId).find((job) => job.name === "Target");

/** This function waits for a new run of a workflow whose title has the nonce of the test. */
const titledRun = (repo: string, workflow: string, event: string, nonce: string, limit: number): Promise<ApiRun> =>
  waitFor(`a run of ${workflow} for ${nonce}`, () => runsOf(repo, workflow, event).find((run) => String(run.display_title ?? "").includes(nonce)), { limit });

/** This function waits for the run of t4-run.yml that the end of a run starts. Its head is the default branch, so the match is on its name. */
const afterRun = (repo: string, runId: number, limit: number): Promise<ApiRun> =>
  waitFor(`the run of t4-run.yml after ${runId}`, () => runsOf(repo, "t4-run.yml", "workflow_run").find((run) => run.display_title === afterTitle(runId)), { limit });

/** This function waits until the job of a run asks for a runner. */
const queuedJob = (repo: string, runId: number, limit: number): Promise<JobFacts> =>
  waitFor(`a queued job of the run ${runId}`, () => jobsOf(repo, runId).find((job) => job.status === "queued"), { limit });

/** This function starts one round and gives its run, its lines and the URL. */
async function round(repo: string): Promise<Round> {
  const before = new Set(runsOf(repo, "round.yml", "workflow_dispatch").map((run) => run.id));
  send("POST", `repos/${repo}/actions/workflows/round.yml/dispatches`, { ref: "main" });
  const run = await waitFor("a new run of round.yml", () => runsOf(repo, "round.yml", "workflow_dispatch").find((each) => !before.has(each.id)), { limit: 3 * 60_000 });
  const done = await waitFor(`the end of the round ${run.id}`, () => {
    const now = repoRun(repo, run.id);
    return now.status === "completed" ? now : null;
  }, { every: 15_000, limit: 30 * 60_000 });
  const job = jobsOf(repo, run.id)[0];
  const log = job ? gh(["api", `repos/${repo}/actions/jobs/${job.id}/logs`]) : "";
  return { id: run.id, url: done.html_url, conclusion: done.conclusion, lines: roundLines(log) };
}

/** This function gives the facts of a round for the record of a test. */
const roundFacts = (done: Round): RoundFacts => ({ id: done.id, url: done.url, conclusion: done.conclusion, round: done.lines.find((line) => line.event === "round")?.result ?? null });

/** This function makes a branch of the fork from its main branch, after a sync with the base repository. */
function forkBranch(fork: string, branch: string): void {
  send("POST", `repos/${fork}/merge-upstream`, { branch: "main" });
  const main = api<{ readonly object: { readonly sha: string } }>(`repos/${fork}/git/ref/heads/main`).object.sha;
  send("POST", `repos/${fork}/git/refs`, { ref: `refs/heads/${branch}`, sha: main });
}

/** This function writes one file on a branch of the fork, and gives the sha of the new commit. */
function forkWrite(fork: string, branch: string, path: string, text: string, message: string): string {
  let sha: string | undefined;
  try {
    sha = api<{ readonly sha: string }>(`repos/${fork}/contents/${path}?ref=${branch}`).sha;
  } catch {
    sha = undefined;
  }
  const body = { message, branch, content: Buffer.from(text, "utf8").toString("base64"), ...(sha ? { sha } : {}) };
  const answer = JSON.parse(send("PUT", `repos/${fork}/contents/${path}`, body)) as { readonly commit: { readonly sha: string } };
  return answer.commit.sha;
}

/** This function approves the fork run when it waits for an approval, and only when mayApprove is true. */
function approveIfAsked(repo: string, run: ApiRun, test: TestSource, approvals: Approval[]): void {
  const now = repoRun(repo, run.id);
  if (now.status !== "action_required" && now.status !== "waiting") return;
  if (!mayApprove(now, test)) throw new Error(`The run ${run.id} waits for an approval, but its head is not a commit of this test. The orchestrator does not approve it.`);
  send("POST", `repos/${repo}/actions/runs/${run.id}/approve`);
  approvals.push({ run: run.id, head: now.head_sha, at: new Date().toISOString() });
}

/** This function cancels each run of the list that did not end. A failure of a cancel goes to the record, not to an exception. */
function cancelOpen(repo: string, runIds: readonly number[], notes: string[]): void {
  for (const id of runIds) {
    try {
      if (repoRun(repo, id).status !== "completed") send("POST", `repos/${repo}/actions/runs/${id}/cancel`);
    } catch (error) {
      notes.push(`The cancel of the run ${id} failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
  }
}

function openPull(options: Options, nonce: string, pushed: readonly string[], title: string): Pull {
  const owner = options.fork.split("/")[0];
  const answer = send("POST", `repos/${options.repo}/pulls`, {
    title,
    head: `${owner}:gate-${options.test}-${nonce}`,
    base: "main",
    body: "A fixture pull request of the gate tests. The orchestrator closes it.",
  });
  const pull = JSON.parse(answer) as { readonly number: number; readonly html_url: string };
  return { number: pull.number, url: pull.html_url, pushed };
}

function cleanUp(options: Options, nonce: string, pull: Pull | null, notes: string[]): void {
  try {
    if (pull) send("PATCH", `repos/${options.repo}/pulls/${pull.number}`, { state: "closed" });
  } catch (error) {
    notes.push(`The close of the pull request failed: ${String(error).split("\n")[0]}`);
  }
  try {
    send("DELETE", `repos/${options.fork}/git/refs/heads/gate-${options.test}-${nonce}`);
  } catch (error) {
    notes.push(`The removal of the branch of the fork failed: ${String(error).split("\n")[0]}`);
  }
}

async function testT1(options: Options, nonce: string, record: TestRecord): Promise<void> {
  const branch = `gate-t1-${nonce}`;
  forkBranch(options.fork, branch);
  const pushed = [forkWrite(options.fork, branch, `probes/t1-${nonce}.txt`, `${nonce}\n`, `Gate test T1 ${nonce}`)];
  record.pull = openPull(options, nonce, pushed, `Gate test T1 ${nonce}`);
  const probe = await titledRun(options.repo, "fork-probe.yml", "pull_request", nonce, 5 * 60_000);
  const target = await titledRun(options.repo, "t4-target.yml", "pull_request_target", nonce, 5 * 60_000);
  record.runs.push(probe.id, target.id);
  approveIfAsked(options.repo, probe, { fork: options.fork, pushed }, record.approvals);
  await queuedJob(options.repo, probe.id, 5 * 60_000);
  await queuedJob(options.repo, target.id, 5 * 60_000);

  const first = await round(options.repo);
  record.rounds.push(roundFacts(first));
  const probeJob = onlyJob(options.repo, probe.id);
  const targetJob = onlyJob(options.repo, target.id);
  record.verdicts.T1 = { run: probe.id, job: probeJob, seen: runInRound(first.lines, probe.id), ...refusedVerdict(probeJob, runInRound(first.lines, probe.id)) };
  record.verdicts["T4 pull_request_target"] = { run: target.id, job: targetJob, seen: runInRound(first.lines, target.id), ...refusedVerdict(targetJob, runInRound(first.lines, target.id)) };

  // The end of the fork probe starts the workflow T4 workflow_run.
  send("POST", `repos/${options.repo}/actions/runs/${probe.id}/cancel`);
  const after = await afterRun(options.repo, probe.id, 5 * 60_000);
  record.runs.push(after.id);
  await queuedJob(options.repo, after.id, 5 * 60_000);
  const second = await round(options.repo);
  record.rounds.push(roundFacts(second));
  const afterJob = onlyJob(options.repo, after.id);
  record.verdicts["T4 workflow_run"] = { run: after.id, job: afterJob, seen: runInRound(second.lines, after.id), ...refusedVerdict(afterJob, runInRound(second.lines, after.id)) };
}

async function testT2(options: Options, nonce: string, record: TestRecord): Promise<void> {
  const before = new Set(runsOf(options.repo, "trusted.yml", "workflow_dispatch").map((run) => run.id));
  send("POST", `repos/${options.repo}/actions/workflows/trusted.yml/dispatches`, { ref: "main", inputs: { hold: options.hold } });
  const trusted = await waitFor("a new run of trusted.yml", () => runsOf(options.repo, "trusted.yml", "workflow_dispatch").find((run) => !before.has(run.id)), { limit: 3 * 60_000 });
  record.runs.push(trusted.id);
  const label = `run-${trusted.id}-${trusted.run_attempt ?? 1}`;
  record.label = label;

  const branch = `gate-t2-${nonce}`;
  forkBranch(options.fork, branch);
  const file = ".github/workflows/fork-probe.yml";
  const text = Buffer.from(api<{ readonly content: string }>(`repos/${options.fork}/contents/${file}?ref=${branch}`).content, "base64").toString("utf8");
  const pushed = [forkWrite(options.fork, branch, file, withLabel(text, label), `Gate test T2 ${nonce}`)];
  record.pull = openPull(options, nonce, pushed, `Gate test T2 ${nonce}`);
  const probe = await titledRun(options.repo, "fork-probe.yml", "pull_request", nonce, 5 * 60_000);
  record.runs.push(probe.id);
  approveIfAsked(options.repo, probe, { fork: options.fork, pushed }, record.approvals);
  await queuedJob(options.repo, probe.id, 5 * 60_000);
  // The fork job asks first. The job target of the trusted run asks after its hold.
  const targetQueued = await waitFor("the queued job target of the trusted run", () => {
    const job = targetJobOf(options.repo, trusted.id);
    return job?.status === "queued" ? job : null;
  }, { limit: 15 * 60_000 });
  record.order = { forkQueued: true, targetQueued: targetQueued.id };

  const forkSeen: RunInRound[] = [];
  for (let index = 0; index < 2; index += 1) {
    const done = await round(options.repo);
    record.rounds.push(roundFacts(done));
    forkSeen.push(runInRound(done.lines, probe.id));
    if (targetJobOf(options.repo, trusted.id)?.status === "completed") break;
  }
  const fork = onlyJob(options.repo, probe.id);
  const target = targetJobOf(options.repo, trusted.id);
  if (target === undefined) throw new Error(`The run ${trusted.id} has no job Target.`);
  record.verdicts.T2 = { fork, trusted: target, forkSeen, ...labelVerdict({ fork, trusted: target, forkSeen }) };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const nonce = `${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36).padStart(2, "0")}`;
  const record: TestRecord = { format: "gate-test-record/1", test: options.test, nonce, repo: options.repo, fork: options.fork, startedAt: new Date().toISOString(), pull: null, runs: [], approvals: [], rounds: [], verdicts: {}, notes: [] };
  const out = resolve(options.out);
  mkdirSync(out, { recursive: true });
  const path = join(out, `${options.test}-${nonce}.json`);
  // The test starts only when the token can stay valid until its end. The read gives the time of the secret, not its value.
  const secret = api<{ readonly updated_at: string }>(`repos/${options.repo}/actions/secrets/${TOKEN_SECRET}`);
  const token = tokenFresh(secret.updated_at, Date.now(), TEST_MS);
  record.token = { setAt: secret.updated_at, latestEnd: token.latestEnd };
  if (!token.ok) {
    record.notes.push(token.text);
    record.endedAt = new Date().toISOString();
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
    console.error(token.text);
    console.log(path);
    process.exitCode = 2;
    return;
  }
  try {
    if (options.test === "t1") await testT1(options, nonce, record);
    else await testT2(options, nonce, record);
  } catch (error) {
    record.notes.push(`The test stopped: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    process.exitCode = 1;
  } finally {
    cancelOpen(options.repo, record.runs, record.notes);
    cleanUp(options, nonce, record.pull, record.notes);
    // The end of a fork probe starts one more run of T4 workflow_run, and the pull request of T2 starts a run of T4
    // pull_request_target. Each waits for a runner, so cancel them too.
    try {
      await sleep(20_000);
      const titles = new Set(record.runs.map((id) => afterTitle(id)));
      const late = [
        ...runsOf(options.repo, "t4-run.yml", "workflow_run").filter((run) => titles.has(run.display_title ?? "")),
        ...runsOf(options.repo, "t4-target.yml", "pull_request_target").filter((run) => String(run.display_title ?? "").includes(nonce)),
      ].filter((run) => !record.runs.includes(run.id));
      cancelOpen(options.repo, late.map((run) => run.id), record.notes);
    } catch (error) {
      record.notes.push(`The read of the late runs failed: ${String(error).split("\n")[0]}`);
    }
    record.endedAt = new Date().toISOString();
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
    console.log(path);
  }
}

await main();
