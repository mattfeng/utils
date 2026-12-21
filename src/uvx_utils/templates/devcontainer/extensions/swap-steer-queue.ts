import type {
  ExtensionAPI,
  ExtensionContext,
} from "@oh-my-pi/pi-coding-agent";

type DeliveryMode = "steer" | "followUp";

/**
 * Identify drafts that need Oh My Pi's native submission pipeline.
 *
 * Commands, explicit delivery prefixes, file references and attachment/paste
 * placeholders must be interpreted by the host, not sent as literal text.
 */
function requiresNativeSubmission(text: string): boolean {
  return (
    /^(?:[\/!$]|=>)/.test(text) ||
    /^(?:\.|c)$/.test(text) ||
    /(?:^|\s)@\S/.test(text) ||
    /\[(?:Image|Paste)\s*#?\d+[^\]]*\]/i.test(text)
  );
}

/**
 * Swap submission keys for ordinary text while the main agent is working.
 *
 * Enter queues a follow-up; Ctrl+Enter steers. Idle submissions, all other
 * chords, native commands, attachment drafts, and approval dialogs retain
 * their native behavior. Requires the modern composer extension interface.
 */
export default function swapSteerQueue(pi: ExtensionAPI): void {
  let removeKeyHandler: (() => void) | undefined;
  let warned = false;

  /** Install a single handler for the current interactive session. */
  function install(ctx: ExtensionContext): void {
    removeKeyHandler?.();
    removeKeyHandler = undefined;

    const composer = ctx.ui.composer;
    if (!composer) {
      if (ctx.hasUI && ctx.mode === "tui" && !warned) {
        warned = true;
        ctx.ui.notify(
          "Swap steer/queue requires a newer Oh My Pi with composer hooks.",
          "warning",
        );
      }
      return;
    }

    removeKeyHandler = composer.addKeyHandler((key): boolean => {
      const deliverAs: DeliveryMode | undefined =
        key.id === "enter" ? "followUp" :
        key.id === "ctrl+enter" ? "steer" :
        undefined;

      if (!deliverAs || ctx.isIdle()) return false;

      // Never steal a confirmation key from a pending approval or plan review.
      if (
        ctx.getPendingPlanReview?.() ||
        (ctx.getPendingToolApprovals?.().length ?? 0) > 0
      ) return false;

      const draft = ctx.ui.getEditorText().trim();
      if (!draft || requiresNativeSubmission(draft)) return false;

      try {
        // Use the agent's supported delivery API rather than global key
        // injection, synthetic keystrokes or a private editor subclass.
        pi.sendUserMessage(draft, { deliverAs });
      } catch (error: unknown) {
        // If dispatch throws synchronously, preserve the original draft.
        ctx.ui.notify(
          `Could not submit prompt: ${String(error)}`,
          "error",
        );
        return true;
      }

      ctx.ui.setEditorText("");
      return true;
    });
  }

  pi.on("session_start", (_event, ctx): void => install(ctx));
  pi.on("session_switch", (_event, ctx): void => install(ctx));

  pi.on("session_shutdown", (): void => {
    removeKeyHandler?.();
    removeKeyHandler = undefined;
  });
}
