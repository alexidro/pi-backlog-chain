import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

let root: string;

afterEach(() => {
  if (root && existsSync(join(root, "tmux"))) spawnSync("tmux", ["kill-server"], { env: { ...process.env, TMUX_TMPDIR: join(root, "tmux") } });
  if (root) rmSync(root, { recursive: true, force: true });
});

function sandbox(piBody: string, initialized = true) {
  root = mkdtempSync(join(tmpdir(), "chain-launch-"));
  const project = join(root, "project");
  mkdirSync(join(project, ".pi"), { recursive: true });
  if (initialized) writeFileSync(join(project, ".pi", "chain.json"), "{}\n");
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "tmux"));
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
  };
  delete env.TMUX;
  const log = () => (existsSync(join(root, "log")) ? readFileSync(join(root, "log"), "utf8").trim().split("\n") : []);
  return { project, env, log };
}

/** Runs the launcher in a pseudo-terminal, as an operator would in a terminal. */
const inTerminal = (args: string, env: NodeJS.ProcessEnv) =>
  spawnSync("script", ["-qec", `sh ${LAUNCHER} ${args}`, "/dev/null"], { env, encoding: "utf8", timeout: 30_000 });

const runs = (lines: readonly string[]) => lines.map((line) => line.split("|"));

describe.skipIf(!HAS_SCRIPT)("backlog-chain-launch --no-tmux", () => {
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
});
