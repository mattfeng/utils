/**
 * Oh My Pi: terminal deferred-message queue.
 *
 * Install in ~/.omp/agent/extensions/todo-shortcut.ts and restart omp.
 * Alt+T opens a prompt or prefixes an existing draft with /defer.
 * /defer <message> adds a message. Alt+Q (or /deferred) opens the queue manager.
 * Messages are withheld until the current run ends and the current todo list has no unfinished items.
 *
 * Uses the host native picker and selection dialogs. Queue state is in memory per session.
 */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

type RecordValue = Record<string, unknown>;

type Gate = {
  open: number;
};

type QueueState = {
  id: string;
  queue: string[];
  gate: Gate | undefined;
  running: boolean;
  dialogOpen: boolean;
  pickerActive: boolean;
  paused: boolean;
  contextChanged: boolean;
};

type QueueDraft = {
  items: string[];
  selected: number;
  undo: { items: string[]; selected: number }[];
};

type ManagerAction = "save" | "discard" | "add" | "edit";

const WIDGET = "deferred-queue";
const DEFER_COMMAND = "/defer";
const DEFER_PREFIX = /^\/defer(?=\s|$)/;
const PICKER_HELP = [
  "Deferred queue — Up/Down: select | Enter: actions",
  "Move: Alt+Up/Down | Shift+K/J | [ / ]",
  "Esc: save and close | c: discard changes",
];

/** Narrow a value read from session history without relying on internal types. */
function record(value: unknown): RecordValue | undefined {
  return typeof value === "object" && value !== null
    ? value as RecordValue
    : undefined;
}

/**
 * Read the latest complete todo snapshot in the active branch.
 *
 * The native todo tool replaces its whole checklist on each successful
 * mutation or manual edit. Removed tasks and abandoned tasks are not open.
 * A read-only view or failed mutation is not a new authoritative snapshot.
 */
function openTodoCount(ctx: ExtensionContext): number {
  const entries = ctx.sessionManager.getBranch();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = record(entries[i]);
    if (!entry) continue;

    let phases: unknown;
    if (entry.type === "custom" && entry.customType === "user_todo_edit") {
      phases = record(entry.data)?.phases;
    } else if (entry.type === "message") {
      const message = record(entry.message);
      const details = record(message?.details);
      if (
        message?.role === "toolResult" &&
        message.toolName === "todo" &&
        !message.isError &&
        details?.op !== "view"
      ) {
        phases = details?.phases;
      }
    }

    if (!Array.isArray(phases)) continue;
    let open = 0;
    let valid = true;
    for (const value of phases) {
      const phase = record(value);
      if (!phase || typeof phase.name !== "string" || !Array.isArray(phase.tasks)) {
        valid = false;
        break;
      }
      for (const value of phase.tasks) {
        const task = record(value);
        if (!task || typeof task.content !== "string" || typeof task.status !== "string") {
          valid = false;
          break;
        }
        // pending and in_progress are open. Legacy blocked tasks are
        // also unfinished. Unknown statuses conservatively block dispatch.
        if (task.status !== "completed" && task.status !== "abandoned") open++;
      }
      if (!valid) break;
    }
    if (valid) return open;
  }
  return 0;
}

/** Capture the actual open-todo count, without keeping obsolete task labels. */
function createGate(ctx: ExtensionContext): Gate {
  return { open: openTodoCount(ctx) };
}

/** Replace the previous count with the newest authoritative snapshot. */
function refreshGate(ctx: ExtensionContext, gate: Gate): void {
  gate.open = openTodoCount(ctx);
}

/** Collapse line breaks/control characters for safe, compact terminal previews. */
function preview(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Clip an unstyled line to terminal width. Conservatively count non-ASCII
 * characters as two cells; host rendering also clips rows if necessary.
 */
function fit(text: string, width: number): string {
  const max = Math.max(0, Math.floor(width));
  if (!max) return "";
  const chars = [...text].map(c => ({
    c,
    size: /\p{Mark}/u.test(c) ? 0 : c.codePointAt(0)! > 127 ? 2 : 1,
  }));
  if (chars.reduce((sum, char) => sum + char.size, 0) <= max) return text;
  let used = 0;
  let output = "";
  for (const { c, size } of chars) {
    if (used + size > max - 1) break;
    output += c;
    used += size;
  }
  return output + "…";
}

/** Keep the selected index valid, including after deletion or an empty queue. */
function clampSelection(draft: QueueDraft): void {
  draft.selected = Math.max(0, Math.min(draft.selected, draft.items.length - 1));
}

/** Record a reversible queue edit. */
function remember(draft: QueueDraft): void {
  draft.undo.push({ items: [...draft.items], selected: draft.selected });
  if (draft.undo.length > 50) draft.undo.shift();
}

/** Move the selected entry by one position without altering its text. */
function move(draft: QueueDraft, direction: -1 | 1): void {
  const next = draft.selected + direction;
  if (next < 0 || next >= draft.items.length) return;
  remember(draft);
  const current = draft.selected;
  [draft.items[current], draft.items[next]] = [draft.items[next]!, draft.items[current]!];
  draft.selected = next;
}

/** Restore the most recent draft modification, if any. */
function undo(draft: QueueDraft): void {
  const previous = draft.undo.pop();
  if (previous) {
    draft.items = previous.items;
    draft.selected = previous.selected;
  }
  clampSelection(draft);
}

/** Remove the selected row and retain its previous position for undo. */
function remove(draft: QueueDraft): void {
  if (!draft.items.length) return;
  remember(draft);
  draft.items.splice(draft.selected, 1);
  clampSelection(draft);
}

type MenuItem = { id: string; label: string };
type PickerRuntime = {
  jsx: typeof import("@oh-my-pi/pi-tui/jsx-runtime").jsx;
  signal: typeof import("@oh-my-pi/pi-tui").signal;
};

/** Load native picker support lazily, retaining standard dialogs on failure. */
async function loadPicker(): Promise<PickerRuntime> {
  const [tui, runtime] = await Promise.all([
    import("@oh-my-pi/pi-tui"),
    import("@oh-my-pi/pi-tui/jsx-runtime"),
  ]);
  return { jsx: runtime.jsx, signal: tui.signal };
}

/** Build the menu rows; numeric IDs preserve distinct rows with identical text. */
function menuItems(draft: QueueDraft): MenuItem[] {
  return [
    ...draft.items.map((item, index) => ({
      id: `message:${index}`,
      label: fit(`${index + 1}. ${preview(item)}`, 100),
    })),
    { id: "add", label: "Add message" },
    ...(draft.undo.length ? [{ id: "undo", label: "Undo last change" }] : []),
    { id: "save", label: "Save and close" },
    { id: "discard", label: "Discard changes" },
  ];
}

/** Decode reordering shortcuts, including plain-key alternatives for tmux. */
function reorderDirection(key: unknown): -1 | 1 | undefined {
  const event = record(key);
  if (!event || event.kind === "release") return;
  const id = event.id;
  if (id === "alt+up" || id === "shift+k" || id === "K" || id === "[") return -1;
  if (id === "alt+down" || id === "shift+j" || id === "J" || id === "]") return 1;
}

/** Render the native picker, with direct row reordering and native navigation. */
async function pickerChoice(
  ctx: ExtensionContext,
  draft: QueueDraft,
  runtime: PickerRuntime,
): Promise<string | undefined> {
  const { jsx, signal } = runtime;
  clampSelection(draft);
  return ctx.ui.custom<string | undefined>((_ui, _theme, _keybindings, done) => {
    let closed = false;
    let selectedId = draft.items.length ? `message:${draft.selected}` : "add";
    const items = signal(menuItems(draft));
    const selected = signal(selectedId);

    /** Synchronize the highlighted row with the draft, including native mouse selection. */
    function select(id: string): void {
      selectedId = id;
      selected.set(id);
      const index = rowIndex(id);
      if (index !== undefined) draft.selected = index;
    }

    /** Resolve a current queue row; command rows cannot be reordered. */
    function rowIndex(id: string): number | undefined {
      if (!id.startsWith("message:")) return;
      const index = Number(id.slice("message:".length));
      if (Number.isInteger(index) && index >= 0 && index < draft.items.length) return index;
    }

    function close(choice: string | undefined): void {
      if (closed) return;
      closed = true;
      done(choice);
    }

    return jsx("picker", {
      items,
      selected,
      onSelect: select,
      onActivate: (id: string): void => close(id),
      onKey: (key: unknown): boolean => {
        if (closed || record(key)?.kind === "release") return true;
        const id = record(key)?.id;
        const direction = reorderDirection(key);
        if (direction !== undefined) {
          const index = rowIndex(selectedId);
          if (index !== undefined) {
            draft.selected = index;
            move(draft, direction);
            items.set(menuItems(draft));
            select(`message:${draft.selected}`);
          }
          return true;
        }
        if (id === "esc" || id === "escape" || id === "q") {
          close("save"); return true;
        }
        if (id === "c" || id === "ctrl+c") {
          close("discard"); return true;
        }
        return false; // Native picker handles navigation and Enter.
      },
    });
  });
}

/** Standard selection dialog fallback, using the same queue rows and actions. */
async function standardChoice(ctx: ExtensionContext, draft: QueueDraft): Promise<string | undefined> {
  const items = menuItems(draft);
  const choice = await ctx.ui.select(
    `Deferred queue (${draft.items.length}) — select a message to edit or move`,
    items.map(item => item.label),
    { initialIndex: draft.selected, helpText: "Up/Down: select | Enter: choose | Esc: save" },
  );
  return items.find(item => item.label === choice)?.id;
}

/** Manage the queue using Oh My Pi's native selection menus. */
async function queueMenu(
  ctx: ExtensionContext,
  draft: QueueDraft,
  choose: () => Promise<string | undefined>,
): Promise<ManagerAction> {
  while (true) {
    clampSelection(draft);
    const choice = await choose();
    if (choice === undefined || choice === "save") return "save";
    if (choice === "discard") return "discard";
    if (choice === "add") return "add";
    if (choice === "undo") { undo(draft); continue; }

    if (!choice.startsWith("message:")) return "discard";
    const index = Number(choice.slice("message:".length));
    if (!Number.isInteger(index) || index < 0 || index >= draft.items.length) return "discard";
    draft.selected = index;
    const action = await ctx.ui.select(
      `Message ${index + 1} of ${draft.items.length} — choose action`,
      [
        ...(index > 0 ? ["Move up"] : []),
        ...(index < draft.items.length - 1 ? ["Move down"] : []),
        ...(draft.items.length > 1 ? ["Move to position"] : []),
        "Edit message", "Delete message", "Back to queue",
      ],
      { helpText: "Up/Down: select | Enter: choose | Esc: back" },
    );
    if (action === "Move up") move(draft, -1);
    else if (action === "Move down") move(draft, 1);
    else if (action === "Move to position") {
      const positions = draft.items.map((_, i) => String(i + 1));
      const target = await ctx.ui.select("Move message to position", positions, {
        initialIndex: draft.selected,
      });
      const next = target === undefined ? -1 : positions.indexOf(target);
      if (next !== -1 && next !== draft.selected) {
        remember(draft);
        const [message] = draft.items.splice(draft.selected, 1);
        draft.items.splice(next, 0, message!);
        draft.selected = next;
      }
    } else if (action === "Edit message") return "edit";
    else if (action === "Delete message") remove(draft);
  }
}

/** Return true after an aborted/error assistant turn. */
function interrupted(messages: readonly unknown[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = record(messages[i]);
    if (message?.role === "assistant") {
      return message.stopReason === "aborted" || message.stopReason === "error";
    }
  }
  return false;
}

/** Register the queue manager and completion-gated dispatch lifecycle. */
export default function todoShortcut(pi: ExtensionAPI): void {
  configureDeferredQueue(pi);
}

/** Supply a replaceable picker loader for regression tests. */
export function configureDeferredQueue(
  pi: ExtensionAPI,
  loadRuntime: () => Promise<PickerRuntime | undefined> = loadPicker,
): void {
  const sessions = new Map<string, QueueState>();
  let activeSessionId: string | undefined;
  let stopPolling: (() => void) | undefined;

  /** Get the in-memory state for the current session. */
  function stateFor(ctx: ExtensionContext): QueueState {
    const id = ctx.sessionManager.getSessionId();
    let state = sessions.get(id);
    if (!state) {
      state = { id, queue: [], gate: undefined, running: !ctx.isIdle(), dialogOpen: false, pickerActive: false, paused: false, contextChanged: false };
      sessions.set(id, state);
    }
    return state;
  }

  /** Disallow stale dialog callbacks after a session/branch transition. */
  function current(ctx: ExtensionContext, state: QueueState): boolean {
    return ctx.sessionManager.getSessionId() === state.id &&
      sessions.get(state.id) === state &&
      (activeSessionId === undefined || activeSessionId === state.id);
  }

  /** Keep the queue visible above the composer without obscuring long queues. */
  function renderWidget(ctx: ExtensionContext, state: QueueState): void {
    if (!ctx.hasUI || ctx.agent.kind !== "main" || !current(ctx, state)) return;
    if (state.pickerActive) {
      ctx.ui.setWidget(WIDGET, PICKER_HELP, { placement: "aboveEditor" });
      return;
    }
    if (!state.queue.length) {
      ctx.ui.setWidget(WIDGET, undefined);
      return;
    }
    const title = `Deferred queue (${state.queue.length}) · Alt+Q to manage`;
    const rows = [
      title,
      ...state.queue.slice(0, 7).map((text, index) => `  ${index + 1}. ${preview(text)}`),
    ];
    if (state.queue.length > 7) rows.push(`  … ${state.queue.length - 7} more`);
    if (state.contextChanged) rows.push("  Context changed; review and save queue to re-arm.");
    else if (state.paused) rows.push("  Paused after interruption; resume the agent.");
    else if (state.gate?.open) {
      rows.push(`  Waiting for ${state.gate.open} unfinished todo(s)`);
    }
    ctx.ui.setWidget(WIDGET, rows, { placement: "aboveEditor" });
  }

  /** Refresh the displayed count and start one user turn once truly idle. */
  function flush(ctx: ExtensionContext, state: QueueState): void {
    if (!current(ctx, state) || !state.queue.length || state.contextChanged) return;
    const previous = state.gate?.open;
    state.gate ??= createGate(ctx);
    refreshGate(ctx, state.gate);
    if (previous !== state.gate.open) renderWidget(ctx, state);

    // A completion event can precede the host becoming idle. Also recheck
    // when the user manually edits the todo list without running the agent.
    if (
      state.running || state.dialogOpen || state.paused ||
      state.gate.open || !ctx.isIdle()
    ) return;

    // Reserve the next run before submission so a timer, dialog close or
    // lifecycle event cannot send a second message before agent_start.
    const text = state.queue[0]!;
    state.running = true;
    try {
      // Explicit followUp queues a prompt even on an idle host, where it
      // can sit indefinitely. A normal user prompt starts a fresh turn.
      pi.sendUserMessage(text);
      state.queue.shift();
      if (!state.queue.length) state.gate = undefined;
    } catch (error) {
      state.running = false;
      state.paused = true;
      ctx.ui.notify(`Could not send deferred message: ${String(error)}`, "error");
    }
    renderWidget(ctx, state);
  }

  /** Commit a draft, preserving the current todo gate if one already exists. */
  function commit(
    ctx: ExtensionContext,
    state: QueueState,
    items: string[],
    initialGate: Gate,
    acceptContextChange = false,
  ): void {
    if (!current(ctx, state)) return;
    if (
      items.length &&
      (!state.queue.length || (state.contextChanged && acceptContextChange))
    ) {
      state.gate = initialGate;
    }
    if (acceptContextChange) state.contextChanged = false;
    state.queue = [...items];
    if (!items.length) {
      state.gate = undefined;
      state.contextChanged = false;
    }
    if (state.gate) refreshGate(ctx, state.gate);
    renderWidget(ctx, state);
  }

  /** Add a nonempty message to the active session's completion-gated queue. */
  function enqueue(ctx: ExtensionContext, state: QueueState, text: string, initialGate: Gate): void {
    const message = text.trim();
    if (!message || !current(ctx, state)) return;
    commit(ctx, state, [...state.queue, message], initialGate);
  }

  /** Open the existing add-message dialog. */
  async function promptForDeferred(
    ctx: ExtensionContext,
    state: QueueState,
    flushAfter = true,
  ): Promise<void> {
    if (state.dialogOpen) return;
    state.dialogOpen = true;
    const initialGate = createGate(ctx);
    try {
      const text = await ctx.ui.input("Queue after todos complete", "Enter next task...");
      if (text !== undefined) enqueue(ctx, state, text, initialGate);
    } finally {
      state.dialogOpen = false;
      if (current(ctx, state)) {
        renderWidget(ctx, state);
        if (flushAfter) flush(ctx, state);
      }
    }
  }

  /**
   * Alt+T: prefix a nonempty composer draft exactly once; otherwise open
   * the existing one-message dialog. The user still presses Enter to queue it.
   */
  async function add(ctx: ExtensionContext): Promise<void> {
    if (!ctx.hasUI || ctx.agent.kind !== "main") return;
    const state = stateFor(ctx);
    if (state.dialogOpen) return;
    const draft = ctx.ui.getEditorText();
    if (draft.trim()) {
      const head = draft.trimStart();
      if (DEFER_PREFIX.test(head)) {
        // The command parser expects a literal space after the name. Fix
        // leading whitespace or a tab/newline delimiter, without nesting it.
        const canonical = head === DEFER_COMMAND || head.startsWith(DEFER_COMMAND + " ")
          ? head
          : DEFER_COMMAND + " " + head.slice(DEFER_COMMAND.length).trimStart();
        if (canonical !== draft) ctx.ui.setEditorText(canonical);
      } else {
        ctx.ui.setEditorText(DEFER_COMMAND + " " + draft);
      }
      return;
    }
    await promptForDeferred(ctx, state);
  }

  /** /defer <message>: consume the local command instead of sending its wrapper. */
  async function defer(args: string, ctx: ExtensionContext): Promise<void> {
    if (!ctx.hasUI || ctx.agent.kind !== "main") return;
    const state = stateFor(ctx);
    if (state.dialogOpen) return;
    let message = args.trim();
    // Protect against manually entered or previously duplicated wrappers.
    // Match the exact command token, never /deferred or /deferSomething.
    while (DEFER_PREFIX.test(message)) {
      message = message.slice(DEFER_COMMAND.length).trimStart();
    }
    if (!message) {
      await promptForDeferred(ctx, state, false);
      return;
    }
    enqueue(ctx, state, message, createGate(ctx));
    // The existing reconciliation timer dispatches a ready message after
    // the host finishes processing this slash command, avoiding reentrancy.
  }

  /** Alt+Q or /deferred: manage a staged queue, then save or discard. */
  async function manage(ctx: ExtensionContext): Promise<void> {
    if (!ctx.hasUI || ctx.agent.kind !== "main") return;
    const state = stateFor(ctx);
    if (state.dialogOpen) return;
    state.dialogOpen = true;
    const initialGate = createGate(ctx);
    const draft: QueueDraft = { items: [...state.queue], selected: 0, undo: [] };

    try {
      let runtime: PickerRuntime | undefined;
      try {
        runtime = await loadRuntime();
        if (runtime && (typeof runtime.jsx !== "function" || typeof runtime.signal !== "function")) {
          runtime = undefined;
        }
      } catch {
        ctx.ui.notify("Native picker unavailable; use the explicit Move up/down menu actions.", "warning");
      }
      const choose = async (): Promise<string | undefined> => {
        if (runtime) {
          state.pickerActive = true;
          renderWidget(ctx, state);
          try {
            return await pickerChoice(ctx, draft, runtime);
          } catch {
            runtime = undefined;
            ctx.ui.notify("Native picker unavailable; use the explicit Move up/down menu actions.", "warning");
          } finally {
            state.pickerActive = false;
            renderWidget(ctx, state);
          }
        }
        if (!current(ctx, state)) return "discard";
        return standardChoice(ctx, draft);
      };

      while (current(ctx, state)) {
        const action = await queueMenu(ctx, draft, choose);
        if (!current(ctx, state)) break;

        if (action === "save") {
          commit(ctx, state, draft.items, initialGate, true);
          break;
        }
        if (action === "discard") break;

        if (action === "add") {
          const text = await ctx.ui.input("Add deferred message", "Enter next task...");
          if (text?.trim()) {
            remember(draft);
            draft.items.push(text.trim());
            draft.selected = draft.items.length - 1;
          }
        } else if (action === "edit" && draft.items.length) {
          const text = await ctx.ui.editor(
            `Edit deferred message ${draft.selected + 1}`,
            draft.items[draft.selected],
            undefined,
            { promptStyle: true },
          );
          if (text?.trim() && text.trim() !== draft.items[draft.selected]) {
            remember(draft);
            draft.items[draft.selected] = text.trim();
          }
        }
      }
    } finally {
      state.dialogOpen = false;
      state.pickerActive = false;
      if (current(ctx, state)) {
        renderWidget(ctx, state);
        flush(ctx, state);
      }
    }
  }

  /** Restore the appropriate widget when omp attaches a different session. */
  function attach(ctx: ExtensionContext): void {
    if (ctx.agent.kind !== "main") return;
    activeSessionId = ctx.sessionManager.getSessionId();
    const state = stateFor(ctx);
    state.running = !ctx.isIdle();
    if (state.gate) refreshGate(ctx, state.gate);
    renderWidget(ctx, state);

    // /todo edits may not emit an agent lifecycle event. Reconcile while
    // idle as well as during a run, and retry after the host settles.
    stopPolling?.();
    const tick = (): void => flush(ctx, state);
    if (typeof ctx.setInterval === "function" && typeof ctx.clearTimer === "function") {
      const timer = ctx.setInterval(tick, 1000);
      stopPolling = () => ctx.clearTimer(timer);
    } else {
      // Compatibility with hosts without managed extension timers.
      const timer = setInterval(() => {
        try { tick(); } catch (error) {
          try { ctx.ui.notify(`Deferred queue refresh failed: ${String(error)}`, "error"); } catch {}
        }
      }, 1000);
      timer.unref?.();
      stopPolling = () => clearInterval(timer);
    }
  }

  /** Preserve the queue after an in-place context change, but require review. */
  function reset(ctx: ExtensionContext): void {
    if (ctx.agent.kind !== "main") return;
    const id = ctx.sessionManager.getSessionId();
    const queue = [...(sessions.get(id)?.queue ?? [])];
    sessions.set(id, {
      id, queue, gate: undefined, running: !ctx.isIdle(),
      dialogOpen: false, pickerActive: false, paused: false, contextChanged: queue.length > 0,
    });
    attach(ctx);
    if (queue.length) {
      ctx.ui.notify("Context changed. Review and save the deferred queue before it can send.", "warning");
    }
  }

  pi.registerShortcut("alt+t", { description: "Defer composer draft or add deferred message", handler: add });
  pi.registerShortcut("alt+q", { description: "Manage deferred queue", handler: manage });
  pi.registerCommand("defer", {
    description: "Queue a message after todos complete: /defer <message>",
    handler: defer,
  });
  pi.registerCommand("deferred", {
    description: "Manage deferred queue",
    handler: async (_args, ctx): Promise<void> => manage(ctx),
  });

  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.agent.kind !== "main" || ctx.sessionManager.getSessionId() !== activeSessionId) return;
    stopPolling?.();
    stopPolling = undefined;
    activeSessionId = undefined;
  });
  pi.on("session_start", (_event, ctx) => attach(ctx));
  pi.on("session_switch", (_event, ctx) => attach(ctx));
  pi.on("session_clear", (_event, ctx) => reset(ctx));
  pi.on("session_branch", (_event, ctx) => reset(ctx));
  pi.on("session_tree", (_event, ctx) => reset(ctx));

  pi.on("agent_start", (_event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    const state = stateFor(ctx);
    state.running = true;
    state.paused = false;
    renderWidget(ctx, state);
  });

  pi.on("agent_end", (event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    const state = stateFor(ctx);
    if (state.gate) refreshGate(ctx, state.gate);
    if (event.willContinue) {
      state.running = true;
      renderWidget(ctx, state);
      return;
    }

    state.running = false;
    state.paused = interrupted(event.messages);
    renderWidget(ctx, state);
    flush(ctx, state);
  });
}
