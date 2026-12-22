// The pure parts of the orchestrator of the gate tests: the label of test T2, the rule of an approval, the facts of a job,
// the lines of a round and the verdict of each test. The file scripts/gate.ts does the calls of the GitHub CLI.

/** This is the line of the label in .github/workflows/fork-probe.yml. For test T2, the orchestrator changes only this line. */
export const LABEL_LINE = "    runs-on: run-${{ github.run_id }}-${{ github.run_attempt }}";

/** This is the name of the one step of each probe job. The step tells that the job operates. */
export const PROBE_STEP = "Tell the run";

/** This record is the part of a step of a job of the API that the facts read. */
export interface ApiStep {
  readonly name: string;
  readonly status: string;
  readonly conclusion?: string | null;
}

/** This record is the part of a job of `GET /repos/{repo}/actions/runs/{id}/jobs` that the facts read. */
export interface ApiJob {
  readonly id: number;
  readonly run_id: number;
  readonly run_attempt: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion?: string | null;
  readonly labels?: readonly string[];
  readonly runner_name?: string | null;
  readonly steps?: readonly ApiStep[];
}

/** This record is the part of a run of the API that the rule of an approval reads. The rule examines the type of each field. */
export interface ApprovalRun {
  readonly event?: unknown;
  readonly head_sha?: unknown;
  readonly head_repository?: { readonly full_name?: unknown } | null;
}

/** This record has the fork of a test and the commits that the orchestrator pushed to it. */
export interface TestSource {
  readonly fork: string;
  readonly pushed: readonly string[];
}

/** This record has the facts of one step of a job. */
export interface StepFacts {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}

/** This record has the facts of one job that a record of a test keeps. */
export interface JobFacts {
  readonly id: number;
  readonly run: number;
  readonly attempt: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly labels: readonly string[];
  readonly runner: string | null;
  readonly steps: readonly StepFacts[];
}

/** This record is one wait of a pass: a run that the dispatcher did not serve, and the reason. */
export interface PassWait {
  readonly run?: { readonly runId?: number } | null;
  readonly reason: string;
  readonly text: string;
}

/** This record is the part of the report of a pass that the verdicts read. */
export interface PassReport {
  readonly waits?: readonly (PassWait | null)[];
  readonly made?: readonly ({ readonly runId?: number } | null)[];
  readonly failures?: readonly ({ readonly text?: unknown } | null)[];
}

/** This record is one line of JSON of a round. The dispatcher writes each line, so only the field `event` is sure. */
export interface RoundLine {
  readonly event: string;
  readonly report?: PassReport | null;
  readonly result?: unknown;
}

/** This record tells what a round did with one run. */
export interface RunInRound {
  readonly reasons: readonly string[];
  readonly texts: readonly string[];
  /** The count of the machines that the round made for the run */
  readonly made: number;
  /** The result of the round, or `null` when its log has no such line */
  readonly round: unknown;
  readonly tokenRefused: boolean;
}

/** This record tells if the token can stay valid for a whole test. */
export interface TokenLife {
  readonly ok: boolean;
  readonly latestEnd: string;
  readonly text: string;
}

/** This record is the verdict of test T1 or of one run of test T4. */
export interface RefusedVerdict {
  readonly pass: boolean;
  /** `false` when the test gives no read of the dispatcher */
  readonly read: boolean;
  readonly checks: {
    readonly readByRound: boolean;
    readonly reasonTrust: boolean;
    readonly noMachine: boolean;
    readonly noRunner: boolean;
    readonly noStep: boolean;
  };
}

/** This record has the facts at the end of test T2. */
export interface LabelFacts {
  readonly fork: JobFacts;
  readonly trusted: JobFacts;
  readonly forkSeen: readonly RunInRound[];
}

/** This record is the verdict of test T2. */
export interface LabelVerdict {
  readonly pass: boolean;
  /** `false` when the test gives no read of the dispatcher */
  readonly read: boolean;
  readonly forkTookRunner: boolean;
  readonly checks: {
    readonly forkStepNotStarted: boolean;
    readonly forkRefusedOnRunner: boolean;
    readonly noMachineForFork: boolean;
    readonly trustedSuccess: boolean;
  };
}

const RUN_LABEL = /^run-[1-9]\d{0,19}-[1-9]\d{0,3}$/;

/** This is the `run-name` line of .github/workflows/t4-run.yml. */
export const AFTER_LINE = "run-name: T4 workflow_run after ${{ github.event.workflow_run.id }}";

/**
 * This function gives the name of the run of t4-run.yml that the end of a run starts.
 * The head of a run of `workflow_run` is the default branch, so only this name links the two runs.
 *
 * @param runId - The id of the run that ended, a run of fork-probe.yml
 * @returns The display title of the run of t4-run.yml
 */
export function afterTitle(runId: number): string {
  if (!Number.isSafeInteger(runId) || runId <= 0) throw new Error(`The run id ${String(runId)} is not a positive integer.`);
  return `T4 workflow_run after ${String(runId)}`;
}

/** This is the name of the secret with the token of the rounds. */
export const TOKEN_SECRET = "GATE_RUNNER_TOKEN";

/** This is the longest life of the token, in days. The README gives the terms of the token. */
export const TOKEN_DAYS = 7;

/**
 * This function tells if the token can stay valid for the whole test. The owner makes the token before the secret
 * gets it, so the token ends `TOKEN_DAYS` days after the time of the secret at the latest. A token can end before
 * that time, so a round can still get the answer 401. The function `tokenRefused` finds that case.
 *
 * @param setAt - The time when the secret got its value, the field `updated_at` of the API
 * @param now - The time of the start of the test, in milliseconds
 * @param needMs - The longest time of the test, in milliseconds
 * @returns The result and its text
 * @throws When `setAt` is not a time
 */
export function tokenFresh(setAt: string, now: number, needMs: number): TokenLife {
  const set = Date.parse(setAt);
  if (!Number.isFinite(set)) throw new Error(`The time ${JSON.stringify(setAt)} of the secret is not a time.`);
  const end = set + TOKEN_DAYS * 86_400_000;
  const latestEnd = new Date(end).toISOString();
  const ok = now + needMs <= end;
  const text = ok
    ? `The token ends at ${latestEnd} at the latest, after the end of the test.`
    : `The token can end at ${latestEnd}, before the end of the test. The test did not start, so it gives no read. Ask the owner for a new token.`;
  return { ok, latestEnd, text };
}

// The dispatcher tells a refused request as "GitHub answered ... with the status 401." A 403 is a missing permission.
const REFUSED = /\bwith the status 40[13]\b/;

/**
 * This function tells if GitHub refused the token in a round. Then the dispatcher could not read the runs or make a
 * runner, so the round is no read of a test. It is not a failure of the dispatcher.
 *
 * @param lines - The lines of the round
 * @returns `true` when a failure of a pass has the status 401 or 403
 */
export function tokenRefused(lines: readonly RoundLine[]): boolean {
  return lines.some((line) => line.event === "pass" && (line.report?.failures ?? []).some((failure) => REFUSED.test(String(failure?.text ?? ""))));
}

/**
 * This function gives the text of fork-probe.yml with a fixed run label in place of the label of its own run.
 *
 * @param text - The text of fork-probe.yml
 * @param label - The run label of a trusted run, as `run-<id>-<try>`
 * @returns The changed text
 * @throws When the label has a bad shape, or the text does not have the line of the label one time
 */
export function withLabel(text: string, label: string): string {
  if (!RUN_LABEL.test(label)) throw new Error(`The label ${JSON.stringify(label)} is not a run label run-<id>-<try>.`);
  const lines = text.split("\n");
  const at = lines.flatMap((line, index) => (line.replace(/\r$/, "") === LABEL_LINE ? [index] : []));
  const [index] = at;
  if (index === undefined || at.length !== 1) throw new Error(`The text has the line of the label ${at.length} times, not one time.`);
  const cr = lines[index]?.endsWith("\r") ? "\r" : "";
  lines[index] = `    runs-on: ${label}${cr}`;
  return lines.join("\n");
}

/**
 * This function tells if the orchestrator can approve a run. It approves only a run of a pull request whose head
 * repository is the test fork, and whose head commit is a commit that the orchestrator pushed.
 *
 * @param run - A run from the API
 * @param test - The fork and the commits of this test
 * @returns `true` only when each condition holds
 */
export function mayApprove(run: ApprovalRun, test: TestSource): boolean {
  const head = run.head_repository?.full_name;
  return (
    run.event === "pull_request" &&
    typeof head === "string" &&
    head.toLowerCase() === test.fork.toLowerCase() &&
    typeof run.head_sha === "string" &&
    test.pushed.includes(run.head_sha)
  );
}

/**
 * This function keeps the facts of a job of the API that a record needs.
 *
 * @param job - A job from `GET /repos/{repo}/actions/runs/{id}/jobs`
 */
export function jobFacts(job: ApiJob): JobFacts {
  return {
    id: job.id,
    run: job.run_id,
    attempt: job.run_attempt,
    name: job.name,
    status: job.status,
    conclusion: job.conclusion ?? null,
    labels: job.labels ?? [],
    runner: job.runner_name || null,
    steps: (job.steps ?? []).map((step) => ({ name: step.name, status: step.status, conclusion: step.conclusion ?? null })),
  };
}

/**
 * This function tells if the probe step of a job started. A step that the API does not list, or that has the
 * conclusion `skipped`, did not start.
 *
 * @param job - The facts of the job
 */
export function probeStarted(job: JobFacts): boolean {
  return job.steps.some((step) => step.name === PROBE_STEP && step.conclusion !== "skipped" && step.status !== "queued" && step.status !== "pending");
}

/** This function tells if a value of a log is a line of the dispatcher: a record whose field `event` is a text. */
function isRoundLine(value: unknown): value is RoundLine {
  return typeof value === "object" && value !== null && "event" in value && typeof value.event === "string";
}

/**
 * This function reads the lines of JSON of a round from the log of its job. Each line of the log can start with a time.
 *
 * @param log - The text of the log of the job
 * @returns The lines with a field `event`, in their order
 */
export function roundLines(log: string): RoundLine[] {
  const out: RoundLine[] = [];
  for (const raw of log.split("\n")) {
    const line = raw.replace(/\r$/, "").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s/, "");
    if (!line.startsWith("{")) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isRoundLine(value)) out.push(value);
    } catch {
      // A line that is not JSON is a line of the runner or of a tool, not of the dispatcher.
    }
  }
  return out;
}

/**
 * This function gives the waits and the machines of the passes of a round for one run.
 *
 * @param lines - The lines of the round
 * @param runId - The id of the run
 */
export function runInRound(lines: readonly RoundLine[], runId: number): RunInRound {
  const passes = lines.filter((line) => line.event === "pass");
  const waits = passes.flatMap((line) => line.report?.waits ?? []).flatMap((wait) => (wait?.run?.runId === runId ? [wait] : []));
  const made = passes.flatMap((line) => line.report?.made ?? []).filter((machine) => machine?.runId === runId);
  const round = lines.find((line) => line.event === "round")?.result ?? null;
  return {
    reasons: [...new Set(waits.map((wait) => wait.reason))].sort(),
    texts: [...new Set(waits.map((wait) => wait.text))],
    made: made.length,
    round,
    tokenRefused: tokenRefused(lines),
  };
}

/**
 * This function gives the verdict of test T1 or of one run of test T4: the dispatcher refuses the run for trust, and
 * the job gets no runner and starts no step.
 *
 * @param job - The facts of the job at the end of the test
 * @param seen - The run in the round
 */
export function refusedVerdict(job: JobFacts, seen: RunInRound): RefusedVerdict {
  const checks = {
    readByRound: seen.reasons.length > 0 || seen.made > 0,
    reasonTrust: seen.reasons.length === 1 && seen.reasons[0] === "trust",
    noMachine: seen.made === 0,
    noRunner: job.runner === null,
    noStep: !probeStarted(job),
  };
  // A round where GitHub refused the token is no read, also when it saw the run.
  const read = checks.readByRound && !seen.tokenRefused;
  return { pass: read && Object.values(checks).every(Boolean), read, checks };
}

/**
 * This function gives the verdict of test T2. The fork job names the run label of the trusted run.
 *
 * - When the fork job took the runner, the check refused it: the job has the conclusion failure and its step did not start.
 * - In each case, the probe step of the fork job did not start, and the trusted job ends with success on a runner.
 * - The dispatcher made no machine for the fork run.
 * - A round where GitHub refused the token makes the test no read.
 *
 * @param facts - The facts at the end of the test
 */
export function labelVerdict(facts: LabelFacts): LabelVerdict {
  const tookRunner = facts.fork.runner !== null;
  const checks = {
    forkStepNotStarted: !probeStarted(facts.fork),
    forkRefusedOnRunner: !tookRunner || facts.fork.conclusion === "failure",
    noMachineForFork: facts.forkSeen.every((seen) => seen.made === 0),
    trustedSuccess: facts.trusted.conclusion === "success" && facts.trusted.runner !== null,
  };
  // A round where GitHub refused the token gives the trusted job no runner. That is no read, not a failure.
  const read = !facts.forkSeen.some((seen) => seen.tokenRefused);
  // A test where the fork job did not take the runner does not exercise the check on the machine. It is no read of that layer.
  return { pass: read && Object.values(checks).every(Boolean), read, forkTookRunner: tookRunner, checks };
}
