import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerFlag("chain", { description: "Chain session", type: "boolean", default: false });
  pi.registerFlag("analyst", { description: "Analysis session on the backlog", type: "boolean", default: false });

  const modeTitle = () =>
    pi.getFlag("chain") ? "π Chain" : pi.getFlag("analyst") ? "π Analyst" : undefined;

  const applyTitle = (ctx: ExtensionContext) => {
    const title = modeTitle();
    if (title && ctx.hasUI) ctx.ui.setTitle(title);
  };

  pi.on("session_start", async (_e, ctx) => applyTitle(ctx));
  pi.on("session_info_changed", async (_e, ctx) => applyTitle(ctx));
}