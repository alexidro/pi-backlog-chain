import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The launcher script, run against a fake `pi` put first on the PATH. The fake logs its first argument, the launch
 * token and whether it runs inside tmux, then runs the body the test gives it. `script` (util-linux) gives the loop the
 * terminal it requires; tmux runs on its own socket folder, so the operator's sessions are never touched.
 */
const LAUNCHER = fileURLToPath(new URL("../bin/backlog-chain-launch", import.meta.url));
const has = (command: string) => spawnSync("sh", ["-c", `command -v ${command}`]).status === 0;
const HAS_SCRIPT = process.platform === "linux" && has("script");
const HAS_TMUX = has("tmux");
const HAS_SETSID = has("setsid");
const HAS_DASH = has("dash");
/** Set on everything a test starts, so `afterEach` finds and kills what a test left running, even when it failed. */
const TEST_MARKER = "CHAIN_LAUNCH_TEST_ROOT";

let root: string;

/** SIGKILLs every process that carries this test's marker (the launcher, the fake Pis and the commands they left). */
function killMarkedProcesses() {
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (readFileSync(`/proc/${name}/environ`, "utf8").split("\0").includes(`${TEST_MARKER}=${root}`)) process.kill(Number(name), "SIGKILL");
    } catch {
      // Gone, or not ours to read.
    }
  }
}

afterEach(() => {
  if (root && existsSync(join(root, "tmux"))) spawnSync("tmux", ["kill-server"], { env: { ...process.env, TMUX_TMPDIR: join(root, "tmux") } });
  if (root && process.platform === "linux") killMarkedProcesses();
  if (root) rmSync(root, { recursive: true, force: true });
});

const execPath = (command: string) => spawnSync("sh", ["-c", `command -v ${command}`], { encoding: "utf8" }).stdout.trim();

function sandbox(piBody: string, initialized = true) {
  root = mkdtempSync(join(tmpdir(), "chain-launch-"));
  const project = join(root, "project");
  mkdirSync(join(project, ".pi"), { recursive: true });
  if (initialized) writeFileSync(join(project, ".pi", "chain.json"), "{}\n");
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "tmux"));
  mkdirSync(join(root, "state"));
  const pi = join(root, "bin", "pi");
  writeFileSync(pi, `#!/bin/sh\nprintf '%s|%s|%s\\n' "$1" "$PI_BACKLOG_CHAIN_LAUNCH" "\${TMUX:+tmux}" >> "${join(root, "log")}"\n${piBody}\n`);
  chmodSync(pi, 0o755);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
    BACKLOG_CHAIN_RELAUNCH_DELAYS: "0",
    BACKLOG_CHAIN_MAX_FAST_EXITS: "3",
    BACKLOG_CHAIN_HEARTBEAT_CHECK_SECONDS: "1",
    TMUX_TMPDIR: join(root, "tmux"),
    [TEST_MARKER]: root,
    CHAIN_STATE: join(root, "state"),
  };
  delete env.TMUX;
  delete env.PI_BACKLOG_CHAIN_LAUNCH;
  // A command named like a tmux server, to see that a process with such a name is never stopped.
  symlinkSync(execPath("sleep"), join(root, "bin", "tmux-sleep"));
  const log = () => (existsSync(join(root, "log")) ? readFileSync(join(root, "log"), "utf8").trim().split("\n") : []);
  return { project, env, log, state: join(root, "state") };
}

/** Runs the launcher in a pseudo-terminal, as an operator would in a terminal. */
const inTerminal = (args: string, env: NodeJS.ProcessEnv, shell = "sh") =>
  spawnSync("script", ["-qec", `${shell} ${LAUNCHER} ${args}`, "/dev/null"], { env, encoding: "utf8", timeout: 30_000 });

/** Waits for a condition, up to a limit. */
async function until(condition: () => boolean, timeoutMs = 20_000) {
  for (let waited = 0; !condition() && waited < timeoutMs; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  return condition();
}

/** The same as `inTerminal`, without waiting for the launcher to end, so a test can signal it. */
function inTerminalAsync(args: string, env: NodeJS.ProcessEnv, shell = "sh") {
  const child = spawn("script", ["-qec", `${shell} ${LAUNCHER} ${args}`, "/dev/null"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const ended = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  return { output: () => output, ended };
}

/** A process that is running: one that is dead but not yet reaped does not count. */
function isRunning(pid: number) {
  try {
    return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

/** The pids of the direct children of a process. */
function childrenOf(parent: number) {
  const children: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      // The fields after the command name, which is in parentheses and may hold spaces: state, then the parent pid.
      const [, parentPid] = readFileSync(`/proc/${name}/stat`, "utf8").replace(/^.*\) /, "").split(" ");
      if (Number(parentPid) === parent) children.push(Number(name));
    } catch {
      // Gone while scanning.
    }
  }
  return children;
}

/** The pid a command wrote into `file` (see `LEAVE_COMMAND`). */
const pidOf = (file: string) => Number(readFileSync(file, "utf8").trim());

/**
 * Shell for a fake Pi: `leave <name> <command...>` starts a command in the background that writes its own pid to
 * `$STATE/<name>` and then becomes the command (always a `sleep`); `leaving_ready` waits until every one is running it.
 */
const LEAVE_COMMAND = `
STATE="\${CHAIN_STATE:?}"
leave() {
  name=$1
  shift
  # Ignoring SIGHUP keeps the command alive when the pseudo-terminal of the test closes after the launcher.
  sh -c 'trap "" HUP; echo $$ > "$0.tmp" && mv "$0.tmp" "$0"; exec "$@"' "$STATE/$name" "$@" >/dev/null 2>&1 </dev/null &
  expected="$expected $name"
}
leaving_ready() {
  for name in $expected; do
    while [ ! -s "$STATE/$name" ]; do sleep 0.05; done
    # Every command ends as a sleep: wait until it has done its last exec, so a SIGTERM cannot catch it as the shell.
    while :; do
      case $(cat "/proc/$(cat "$STATE/$name")/comm" 2>/dev/null) in *sleep) break ;; esac
      sleep 0.05
    done
  done
}
expected=
`;

const runs = (lines: readonly string[]) => lines.map((line) => line.split("|"));

describe.skipIf(!HAS_SCRIPT)("backlog-chain-launch --no-tmux", { timeout: 30_000 }, () => {
  it("starts the chain, relaunches Pi on every exit with --relaunch, and gives up after quick exits in a row", () => {
    const { project, env, log } = sandbox("exit 3");

    const result = inTerminal(`--no-tmux ${project}`, env);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Pi exited (code 3). Relaunching it in 0 seconds; press Ctrl+C to stop the launcher.");
    expect(result.stdout).toContain("Pi exited 3 times in a row within 60 seconds of starting (last exit code 3): giving up");
    const [first, second, third] = runs(log());
    expect(first?.[0]).toBe("/backlog-chain-start");
    expect(second?.[0]).toBe("/backlog-chain-start --relaunch");
    expect(third?.[0]).toBe("/backlog-chain-start --relaunch");
    // One launch token per Pi, so a heartbeat of an earlier Pi never gets the new one killed.
    expect(new Set([first?.[1], second?.[1], third?.[1]]).size).toBe(3);
    expect(existsSync(join(project, ".pi", "chain", "launcher.pid"))).toBe(false);
  });

  it("kills a Pi whose run heartbeat is stale, then relaunches it", () => {
    const { project, env, log } = sandbox(`
if [ "$1" = "/backlog-chain-start" ]; then
  mkdir -p .pi/chain
  printf 'pid=%s\\nlaunch=%s\\nbeatAt=x\\nstaleAfter=%s\\n' "$$" "$PI_BACKLOG_CHAIN_LAUNCH" "$(($(date +%s) - 5))" > .pi/chain/heartbeat
  exec sleep 20
fi
exit 0`);

    const started = Date.now();
    const result = inTerminal(`--no-tmux ${project}`, env);

    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.stdout).toContain("heartbeat stale): stopping Pi");
    expect(runs(log()).map(([message]) => message)).toEqual([
      "/backlog-chain-start",
      "/backlog-chain-start --relaunch",
      "/backlog-chain-start --relaunch",
    ]);
  });

  it("never kills a Pi for a heartbeat that is fresh or written under another launch", () => {
    const { project, env, log } = sandbox(`
if [ "$1" = "/backlog-chain-start" ]; then
  mkdir -p .pi/chain
  printf 'pid=%s\\nlaunch=other\\nbeatAt=x\\nstaleAfter=1\\n' "$$" > .pi/chain/heartbeat
  sleep 2
  printf 'pid=%s\\nlaunch=%s\\nbeatAt=x\\nstaleAfter=%s\\n' "$$" "$PI_BACKLOG_CHAIN_LAUNCH" "$(($(date +%s) + 600))" > .pi/chain/heartbeat
  sleep 2
  echo survived >> "${"$"}LOG_FILE"
fi
exit 0`);

    const result = inTerminal(`--no-tmux ${project}`, { ...env, LOG_FILE: join(project, "survived") });

    expect(result.stdout).not.toContain("stopping Pi");
    expect(readFileSync(join(project, "survived"), "utf8")).toBe("survived\n");
    expect(log()[0]?.startsWith("/backlog-chain-start|")).toBe(true);
  });

  it("puts the terminal back in normal mode after a Pi that left it raw, so Ctrl+C works during the wait", () => {
    const { project, env, log } = sandbox(`
if [ "$1" = "/backlog-chain-start" ]; then
  stty raw -echo -isig
  kill -9 $$
fi
stty -a | tr '\n' ' ' >> "${"$"}LOG_FILE"
exit 0`);

    const result = inTerminal(`--no-tmux ${project}`, { ...env, LOG_FILE: join(project, "stty") });

    expect(log().length).toBeGreaterThanOrEqual(2);
    const modes = readFileSync(join(project, "stty"), "utf8");
    expect(modes).toMatch(/(^|\s)isig(\s|$)/);
    expect(modes).toMatch(/(^|\s)icanon(\s|$)/);
    // The TUI modes are switched off and the cursor shown again after every exit.
    expect(result.stdout).toContain("\u001b[?2004l");
    expect(result.stdout).toContain("\u001b[?25h");
  });

  it("never signals process 0 or 1 from a heartbeat", () => {
    const { project, env } = sandbox(`
if [ "$1" = "/backlog-chain-start" ]; then
  mkdir -p .pi/chain
  printf 'pid=1\nlaunch=%s\nbeatAt=x\nstaleAfter=1\n' "$PI_BACKLOG_CHAIN_LAUNCH" > .pi/chain/heartbeat
  sleep 2
fi
exit 0`);

    const result = inTerminal(`--no-tmux ${project}`, env);

    expect(result.stdout).not.toContain("stopping Pi");
  });

  it("refuses to run a second loop for the same project", () => {
    const { project, env } = sandbox("exit 0");
    mkdirSync(join(project, ".pi", "chain"), { recursive: true });
    writeFileSync(join(project, ".pi", "chain", "launcher.pid"), `${process.pid}\n`);

    const result = inTerminal(`--no-tmux ${project}`, env);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`another launcher (PID ${process.pid}) already runs for`);
  });
});

/**
 * The launcher stops what a dead Pi left running. The fake Pi leaves commands (see `LEAVE_COMMAND`) and kills itself;
 * the first run is the only one that does, so the launcher then gives up after two quick exits. `BACKLOG_CHAIN_KILL_GRACE_SECONDS`
 * is short so the commands that ignore SIGTERM do not slow the tests down.
 */
describe.skipIf(!HAS_SCRIPT)("backlog-chain-launch stops the commands a dead Pi left", { timeout: 60_000 }, () => {
  const killSelf = `${LEAVE_COMMAND}
if [ "$1" = "/backlog-chain-start" ]; then
  leave plain sleep 300
  ${HAS_SETSID ? "leave own-session setsid sleep 300" : ""}
  leave ignores-sigterm sh -c 'trap "" TERM; exec sleep 300'
  leave named-like-tmux tmux-sleep 300
  leave without-value env -u PI_BACKLOG_CHAIN_LAUNCH sleep 300
  leave other-run env PI_BACKLOG_CHAIN_LAUNCH=other-1 sleep 300
  leave same-prefix env PI_BACKLOG_CHAIN_LAUNCH="\${PI_BACKLOG_CHAIN_LAUNCH}0" sleep 300
  leaving_ready
  kill -9 $$
fi
exit 0`;

  for (const shell of ["sh", "dash"]) {
    it.skipIf(shell === "dash" && !HAS_DASH)(`stops them after Pi exits, leaves every other process alone (${shell})`, () => {
      const { project, env, state } = sandbox(killSelf);

      const result = inTerminal(`--no-tmux ${project}`, { ...env, BACKLOG_CHAIN_MAX_FAST_EXITS: "2", BACKLOG_CHAIN_KILL_GRACE_SECONDS: "1" }, shell);

      expect(result.status).toBe(1);
      const stopped = ["plain", "ignores-sigterm", ...(HAS_SETSID ? ["own-session"] : [])];
      for (const name of stopped) expect(isRunning(pidOf(join(state, name))), `${name} is still running`).toBe(false);
      for (const name of ["named-like-tmux", "without-value", "other-run", "same-prefix"]) {
        expect(isRunning(pidOf(join(state, name))), `${name} was stopped`).toBe(true);
      }
      expect(result.stdout).toContain(`stopping ${stopped.length} processes left running by the Pi that exited: sleep`);
      // Only the name of each command is shown, never its environment or its arguments.
      const messages = result.stdout.split("\n").filter((line) => line.includes("stopping "));
      expect(messages).toHaveLength(1);
      expect(messages[0]).not.toMatch(/PI_BACKLOG_CHAIN_LAUNCH|300/);
    });
  }

  it("says nothing when the Pi left nothing running", () => {
    const { project, env } = sandbox("exit 0");

    const result = inTerminal(`--no-tmux ${project}`, env);

    expect(result.stdout).not.toContain("stopping");
  });

  it("does not wait for the whole grace period when the commands stop at once", () => {
    const { project, env, state } = sandbox(`${LEAVE_COMMAND}
leave plain sleep 300
leaving_ready
exit 0`);

    const started = Date.now();
    const result = inTerminal(`--no-tmux ${project}`, { ...env, BACKLOG_CHAIN_MAX_FAST_EXITS: "1", BACKLOG_CHAIN_KILL_GRACE_SECONDS: "60" });

    expect(Date.now() - started).toBeLessThan(15_000);
    expect(isRunning(pidOf(join(state, "plain")))).toBe(false);
    expect(result.stdout).toContain("stopping 1 process left running by the Pi that exited: sleep");
  });

  it("does not count the grace period as the time Pi ran, so quick exits still make the launcher give up", () => {
    const { project, env } = sandbox(`${LEAVE_COMMAND}
leave "ignores-sigterm-$(date +%s%N)" sh -c 'trap "" TERM; exec sleep 300'
leaving_ready
exit 0`);

    const result = inTerminal(`--no-tmux ${project}`, {
      ...env,
      BACKLOG_CHAIN_MAX_FAST_EXITS: "2",
      BACKLOG_CHAIN_FAST_EXIT_SECONDS: "2",
      BACKLOG_CHAIN_KILL_GRACE_SECONDS: "3",
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Pi exited 2 times in a row within 2 seconds of starting");
  });

  it("does not carry the value of an outer run: the loop starts again without it, with its arguments", () => {
    const { project, env, state, log } = sandbox(`tr '\\0' '\\n' </proc/$PPID/environ | grep -c '^PI_BACKLOG_CHAIN_LAUNCH=' > "${"$"}CHAIN_STATE/loop-values"
exit 0`);

    const result = inTerminal(`--no-tmux ${project}`, { ...env, PI_BACKLOG_CHAIN_LAUNCH: "outer-5", BACKLOG_CHAIN_MAX_FAST_EXITS: "1" });

    expect(result.status).toBe(1);
    expect(readFileSync(join(state, "loop-values"), "utf8").trim()).toBe("0");
    expect(runs(log())[0]?.[1]).toMatch(/^\d+-1$/);
  });

  for (const [signal, status] of [
    ["TERM", 143],
    ["HUP", 129],
    ["INT", 130],
  ] as const) {
    it(`stops them when the launcher is stopped with ${signal} while Pi runs, and relaunches nothing`, async () => {
      const { project, env, state, log } = sandbox(`${LEAVE_COMMAND}
leave plain sleep 300
leaving_ready
touch "$STATE/ready"
sleep 2
exit 0`);
      const launcher = inTerminalAsync(`--no-tmux ${project}`, { ...env, BACKLOG_CHAIN_KILL_GRACE_SECONDS: "1" });

      expect(await until(() => existsSync(join(state, "ready")))).toBe(true);
      process.kill(Number(readFileSync(join(project, ".pi", "chain", "launcher.pid"), "utf8")), `SIG${signal}`);

      expect(await launcher.ended).toBe(status);
      expect(isRunning(pidOf(join(state, "plain")))).toBe(false);
      expect(launcher.output()).toContain("stopping 1 process left running by the Pi that exited: sleep");
      expect(launcher.output()).toContain("backlog-chain-launch: stopped");
      expect(log()).toHaveLength(1);
      expect(existsSync(join(project, ".pi", "chain", "launcher.pid"))).toBe(false);
    });
  }

  for (const signal of ["TERM", "HUP", "INT"] as const) {
    // Run in a session of its own: with the terminal of `script` as its controlling one, the hangup that follows the
    // launcher's exit would kill the watcher too and hide the bug.
    it.skipIf(!HAS_SETSID)(`leaves no heartbeat watcher behind when the launcher is stopped with ${signal} while Pi runs`, async () => {
      const { project, env, state } = sandbox(`touch "\${CHAIN_STATE:?}/ready"
sleep 2
exit 0`);
      const launcher = inTerminalAsync(`--no-tmux ${project}`, env, "setsid -w sh");
      expect(await until(() => existsSync(join(state, "ready")))).toBe(true);
      const loop = Number(readFileSync(join(project, ".pi", "chain", "launcher.pid"), "utf8"));
      // The watcher is the only child of the loop that is another copy of the launcher script (Pi is `sh .../pi`).
      const watchers = childrenOf(loop).filter((pid) => readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(LAUNCHER));
      expect(watchers).toHaveLength(1);

      process.kill(loop, `SIG${signal}`);
      await launcher.ended;

      expect(await until(() => !isRunning(watchers[0] as number), 5_000), "the heartbeat watcher is still running").toBe(true);
    });
  }

  it("finishes the cleanup when it is asked to stop again while it runs", async () => {
    const { project, env, state } = sandbox(`${LEAVE_COMMAND}
leave ignores-sigterm sh -c 'trap "" TERM; exec sleep 300'
leaving_ready
touch "$STATE/ready"
sleep 2
exit 0`);
    const launcher = inTerminalAsync(`--no-tmux ${project}`, { ...env, BACKLOG_CHAIN_KILL_GRACE_SECONDS: "3" });
    expect(await until(() => existsSync(join(state, "ready")))).toBe(true);
    const loop = Number(readFileSync(join(project, ".pi", "chain", "launcher.pid"), "utf8"));
    process.kill(loop, "SIGTERM");
    expect(await until(() => launcher.output().includes("stopping 1 process"))).toBe(true);

    process.kill(loop, "SIGINT");
    process.kill(loop, "SIGTERM");
    process.kill(loop, "SIGHUP");

    expect(await launcher.ended).toBe(143);
    expect(isRunning(pidOf(join(state, "ignores-sigterm")))).toBe(false);
    expect(launcher.output().match(/backlog-chain-launch: stopped/g)).toHaveLength(1);
  });

  it("also stops the commands of a Pi killed for a stale heartbeat", () => {
    const { project, env, state } = sandbox(`${LEAVE_COMMAND}
if [ "$1" = "/backlog-chain-start" ]; then
  leave plain sleep 300
  leaving_ready
  mkdir -p .pi/chain
  printf 'pid=%s\\nlaunch=%s\\nbeatAt=x\\nstaleAfter=%s\\n' "$$" "$PI_BACKLOG_CHAIN_LAUNCH" "$(($(date +%s) - 5))" > .pi/chain/heartbeat
  exec sleep 20
fi
exit 0`);

    const result = inTerminal(`--no-tmux ${project}`, { ...env, BACKLOG_CHAIN_MAX_FAST_EXITS: "2", BACKLOG_CHAIN_KILL_GRACE_SECONDS: "1" });

    expect(result.stdout).toContain("heartbeat stale): stopping Pi");
    expect(isRunning(pidOf(join(state, "plain")))).toBe(false);
    expect(result.stdout).toContain("stopping 1 process left running by the Pi that exited");
  });
});

describe("backlog-chain-launch checks", () => {
  it("refuses a project that is not initialized", () => {
    const { project, env } = sandbox("exit 0", false);
    const result = spawnSync("sh", [LAUNCHER, "--no-tmux", project], { env, encoding: "utf8" });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("is not initialized for the backlog chain");
  });

  it("refuses to loop without a terminal and without tmux", () => {
    const { project, env, log } = sandbox("exit 0");
    const result = spawnSync("sh", [LAUNCHER, "--no-tmux", project], { env, encoding: "utf8" });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Pi needs a terminal");
    expect(log()).toEqual([]);
  });

  it("rejects unknown options", () => {
    const { project, env } = sandbox("exit 0");
    const result = spawnSync("sh", [LAUNCHER, "--fast", project], { env, encoding: "utf8" });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("unknown option --fast");
  });
});

describe.skipIf(!HAS_TMUX)("backlog-chain-launch with tmux", () => {
  it("runs the loop in a detached tmux session named after the project, and never starts a second one", async () => {
    const { project, env, log } = sandbox("exit 0");

    const first = spawnSync("sh", [LAUNCHER, project], { env, encoding: "utf8", input: "" });
    expect(first.status).toBe(0);
    const session = /started the launcher in the tmux session (\S+)/.exec(first.stderr)?.[1];
    expect(session).toMatch(/^backlog-chain-project-\d+$/);
    expect(first.stderr).toContain(`attach to it with: tmux attach -t ${session}`);

    for (let waited = 0; log().length < 2 && waited < 10_000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runs(log()).slice(0, 2)).toEqual([
      ["/backlog-chain-start", expect.any(String), "tmux"],
      ["/backlog-chain-start --relaunch", expect.any(String), "tmux"],
    ]);

    const second = spawnSync("sh", [LAUNCHER, project], { env, encoding: "utf8", input: "" });
    expect(second.status).toBe(0);
    expect(second.stderr).toContain(`the launcher already runs in the tmux session ${session}`);
    const sessions = spawnSync("tmux", ["list-sessions", "-F", "#{session_name}"], { env, encoding: "utf8" });
    expect(sessions.stdout.trim().split("\n")).toEqual([session]);
  });
  it.skipIf(process.platform !== "linux")("stops the commands a killed Pi left, keeps the tmux server, and relaunches Pi", async () => {
    const { project, env, log, state } = sandbox(`${LEAVE_COMMAND}
if [ "$1" = "/backlog-chain-start" ]; then
  leave plain sleep 300
  leaving_ready
  kill -9 $$
fi
exit 0`);

    const started = spawnSync("sh", [LAUNCHER, project], { env: { ...env, BACKLOG_CHAIN_KILL_GRACE_SECONDS: "1" }, encoding: "utf8", input: "" });
    expect(started.status).toBe(0);
    const session = /started the launcher in the tmux session (\S+)/.exec(started.stderr)?.[1];

    expect(await until(() => log().length >= 2)).toBe(true);
    expect(isRunning(pidOf(join(state, "plain")))).toBe(false);
    const sessions = spawnSync("tmux", ["list-sessions", "-F", "#{session_name}"], { env, encoding: "utf8" });
    expect(sessions.stdout.trim().split("\n")).toEqual([session]);
  });
});
