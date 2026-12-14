import * as fsp from "node:fs/promises";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { nodeFileSystem, prepareChain, type Notice } from "../../src/files.ts";

export default function (pi: ExtensionAPI) {
  pi.registerFlag("chain", { description: "Chain session", type: "boolean", default: false });
  pi.registerFlag("analyst", { description: "Analysis session on the backlog", type: "boolean", default: false });

  const modeTitle = () =>
    pi.getFlag("chain") ? "π Chain" : pi.getFlag("analyst") ? "π Analyst" : undefined;

  const applyTitle = (ctx: ExtensionContext) => {
    const title = modeTitle();
    if (title && ctx.hasUI) ctx.ui.setTitle(title);
  };

  const report = (ctx: ExtensionContext, notice: Notice) => {
    if (ctx.hasUI) ctx.ui.notify(notice.message, notice.level);
    else console.error(`pi-backlog-chain: ${notice.message}`);
  };

  const loadChainFiles = async (ctx: ExtensionContext) => {
    if (!(pi.getFlag("chain") || pi.getFlag("analyst"))) return;
    if (!ctx.isProjectTrusted()) {
      report(ctx, { level: "warning", message: "Chain not started: the project is not trusted, chain files not read" });
      return;
    }
    const { notices } = await prepareChain(nodeFileSystem(fsp), { root: ctx.cwd, configDir: CONFIG_DIR_NAME });
    for (const notice of notices) report(ctx, notice);
  };

  pi.on("session_start", async (_e, ctx) => {
    applyTitle(ctx);
    await loadChainFiles(ctx);
  });
  pi.on("session_info_changed", async (_e, ctx) => applyTitle(ctx));
}
