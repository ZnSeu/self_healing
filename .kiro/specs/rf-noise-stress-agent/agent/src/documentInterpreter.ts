// Document_Interpreter - converts a Stress_Command_Document into a reviewable,
// ordered Stress_Plan (Req 1.1-1.4, 1.6, 1.9).
//
// SCOPE (task 4.1): this file currently implements `interpret` only. The
// `render` (task 4.2) and `extractLibrary` (task 4.3) members of the
// DocumentInterpreter interface are added to this same module later; the code
// is organized so they can be appended without touching `interpret`.
//
// Hybrid model (see design.md "Document_Interpreter"): segmenting the raw
// document into ordered content items, classifying each item as literal vs
// natural-language, and the natural-language UNDERSTANDING of an instruction
// (which on-device commands it expands to, or that it is untranslatable) are
// Kiro-reasoning performed upstream and carried on each `ContentItem`. This
// module implements only the DETERMINISTIC structural contract over those
// already-segmented, already-classified items:
//   - preserve global document order (Req 1.1),
//   - classify each item as exactly one of LITERAL_COMMAND or NL_INSTRUCTION,
//     totally and mutually exclusively - guaranteed by the discriminated-union
//     shape of `ContentItem` (Req 1.4),
//   - preserve literal on-device commands byte-for-byte as a single action each
//     (Req 1.2),
//   - expand each translatable NL instruction into >= 1 ordered actions
//     positioned at the instruction's place (Req 1.3),
//   - record untranslatable instructions and mark the plan non-executable while
//     any are present (Req 1.6),
//   - return plan = null with an InterpretationError for empty/unparseable
//     input (Req 1.9).

import type {
  ContentItem,
  InterpretationError,
  InterpretationResult,
  LibraryExtractionResult,
  LowConfidenceEntry,
  RecognizedSubsystem,
  StressAction,
  StressCommandDocument,
  StressPlan,
  Subsystem,
  SubsystemStressLibrary,
  UntranslatableItem,
} from "./types.js";

// Default per-action timeout in seconds (Req 3.2: default 300, range 1-3600).
const DEFAULT_PER_ACTION_TIMEOUT_SEC = 300;

// A literal command made up of only whitespace carries no on-device command and
// cannot be preserved as a meaningful Stress_Action; such items make the
// document unparseable (Req 1.9).
function isBlank(text: string): boolean {
  return text.trim().length === 0;
}

// Determine whether a document yields zero usable content items or cannot be
// parsed into a plan (Req 1.9). Returns an InterpretationError when so.
function checkUnparseable(
  doc: StressCommandDocument
): InterpretationError | null {
  if (doc.items.length === 0) {
    return {
      reason: "EMPTY_DOCUMENT",
      detail:
        "The stress command document contains zero content items and cannot be interpreted.",
    };
  }

  // A literal command item whose command is blank is malformed: there is no
  // on-device command to preserve.
  for (const item of doc.items) {
    if (item.kind === "LITERAL_COMMAND" && isBlank(item.command)) {
      return {
        reason: "UNPARSEABLE",
        detail:
          "A literal on-device command content item is empty or whitespace-only; the document could not be interpreted.",
      };
    }
  }

  return null;
}

// Expand a single content item into zero or more Stress_Actions, recording any
// untranslatable instruction. `sourceItemIndex` is the item's position in the
// document; `nextActionIndex` is the next free 0-based execution position.
//
// Returns the produced actions (in order) plus an optional untranslatable item.
// Literal items always produce exactly one action (Req 1.2). Translatable NL
// items produce one or more actions positioned here (Req 1.3). Untranslatable NL
// items produce zero actions and are recorded for the caller (Req 1.6).
function expandItem(
  item: ContentItem,
  sourceItemIndex: number,
  nextActionIndex: number
): { actions: StressAction[]; untranslatable?: UntranslatableItem } {
  if (item.kind === "LITERAL_COMMAND") {
    // Preserve the on-device command string byte-for-byte (Req 1.2).
    const action: StressAction = {
      id: `a${nextActionIndex}`,
      index: nextActionIndex,
      sourceItemIndex,
      kind: "LITERAL_COMMAND",
      command: item.command,
      description: item.command,
      perActionTimeoutSec: DEFAULT_PER_ACTION_TIMEOUT_SEC,
      status: "PENDING",
    };
    return { actions: [action] };
  }

  // NL_INSTRUCTION: translation is Kiro-reasoning carried on the item.
  if (item.untranslatable === true) {
    // Record the untranslatable instruction; produce no actions (Req 1.6).
    return {
      actions: [],
      untranslatable: { sourceItemIndex, text: item.text },
    };
  }

  const expanded = item.expandedCommands ?? [];
  if (expanded.length === 0) {
    // No expansion and not explicitly flagged: treat as untranslatable so the
    // instruction is surfaced rather than silently dropped (Req 1.6).
    return {
      actions: [],
      untranslatable: { sourceItemIndex, text: item.text },
    };
  }

  // Translatable: expand into one or more ordered actions positioned at this
  // instruction's place (Req 1.3), so global order matches the document (Req 1.1).
  const actions: StressAction[] = expanded.map((command, offset) => ({
    id: `a${nextActionIndex + offset}`,
    index: nextActionIndex + offset,
    sourceItemIndex,
    kind: "NL_INSTRUCTION",
    command,
    description: `${item.text} -> ${command}`,
    perActionTimeoutSec: DEFAULT_PER_ACTION_TIMEOUT_SEC,
    status: "PENDING",
  }));
  return { actions };
}

// Interpret a Stress_Command_Document into a reviewable Stress_Plan.
//
// The plan's actions, read in execution order, have non-decreasing originating
// item positions (Req 1.1). Each content item is classified as exactly one of
// LITERAL_COMMAND or NL_INSTRUCTION (Req 1.4). Literal commands are preserved
// unchanged (Req 1.2); translatable NL instructions expand to >= 1 action
// (Req 1.3); untranslatable instructions are retained and make the plan
// non-executable (Req 1.6). Empty/unparseable documents yield plan = null and an
// error (Req 1.9). The produced plan starts in PENDING approval status (Req 1.5).
export function interpret(doc: StressCommandDocument): InterpretationResult {
  const error = checkUnparseable(doc);
  if (error !== null) {
    // No plan is produced for empty/unparseable input (Req 1.9).
    return { plan: null, untranslatable: [], error };
  }

  const actions: StressAction[] = [];
  const untranslatable: UntranslatableItem[] = [];

  // Walk items in document order, assigning contiguous execution indices so the
  // plan's global order matches the document (Req 1.1).
  doc.items.forEach((item, sourceItemIndex) => {
    const result = expandItem(item, sourceItemIndex, actions.length);
    actions.push(...result.actions);
    if (result.untranslatable !== undefined) {
      untranslatable.push(result.untranslatable);
    }
  });

  const plan: StressPlan = {
    id: `plan-${doc.ref}`,
    sourceDocumentRef: doc.ref,
    actions,
    untranslatable,
    approvalStatus: "PENDING", // presented for review before execution (Req 1.5)
    // Plan is executable only when no untranslatable instruction remains (Req 1.6).
    executable: untranslatable.length === 0,
    createdAt: Date.now(),
  };

  return { plan, untranslatable };
}

// Render a Stress_Plan as a human-readable textual listing (Req 1.7).
//
// SCOPE (task 4.2): appended to the same module as `interpret` (task 4.1)
// without modifying it. This is the deterministic structural surface for
// design Property 5; the property TEST lives in task 4.8, not here.
//
// Contract (Req 1.7): produce a textual listing that shows, for each
// Stress_Action in execution order, its ordinal position in the execution
// sequence and the On_Device_Command (or action description) it will perform.
//
// Determinism & totality:
//   - The function iterates `plan.actions` in their stored order, which the
//     interpreter assigns to match document/execution order (Req 1.1). One line
//     is emitted per action, so every action appears EXACTLY ONCE and in
//     execution order - the invariant design Property 5 verifies.
//   - It is a pure, total function of its input: no I/O, no mutation, no
//     dependence on external state, and it is defined for every StressPlan
//     (including one with zero actions, which renders as an empty string).
//
// Position convention: ordinal positions are 1-BASED (the first action to
// execute is "1.") for human readability, independent of the 0-based
// `StressAction.index` used internally. The ordinal is derived from the
// action's position in the iteration sequence, so positions are always
// contiguous (1..N) regardless of the stored `index` values.
//
// Per action the line shows its 1-based ordinal followed by the On_Device_Command
// it will perform. When an action carries a `description` that differs from the
// bare `command` (for example, an NL-expanded action whose description records
// the originating instruction), the description is appended so the listing
// reflects "the On_Device_Command or action it will perform" (Req 1.7).
export function render(plan: StressPlan): string {
  return plan.actions
    .map((action, position) => {
      const ordinal = position + 1; // 1-based execution position (Req 1.7)
      const command = action.command;
      // Show the richer description only when it adds information beyond the
      // bare command, so literal commands render cleanly while NL-expanded
      // actions still surface the action they perform.
      const detail =
        action.description !== "" && action.description !== command
          ? ` (${action.description})`
          : "";
      return `${ordinal}. ${command}${detail}`;
    })
    .join("\n");
}

// Extract the per-project Subsystem_Stress_Library from the SAME user-provided
// Stress_Command_Document (Req 1.10-1.13).
//
// SCOPE (task 4.3): appended to the same module as `interpret` (task 4.1) and
// `render` (task 4.2) without modifying either. This is the deterministic
// structural surface for design Property 41; the property TEST lives in task
// 4.10, not here.
//
// Hybrid model (see design.md "Document_Interpreter" and the
// SubsystemExtractionInput comment in types.ts): recognizing which Subsystems a
// messy real document names, reading each subsystem's command shape from the
// document's own (project-specific) names/spellings, and judging which on-device
// command goes with which subsystem is KIRO-REASONING performed upstream and
// carried on `doc.extraction`. This function performs ONLY the deterministic
// structural contract over those already-recognized entries:
//   - the library is EXTRACTED from the document's own names/spellings, never from
//     any fixed or example library (Req 1.10, 1.11),
//   - each command shape is preserved exactly as given - a start/stop pair, a
//     multi-command setup-and-play sequence (sequenceBased=true, no stop command),
//     or a baseline/idle entry with no command (isBaseline=true) - in document
//     order (Req 1.10, 1.11),
//   - every low-confidence item is recorded in `needsClarification` and EXCLUDED
//     from the confidently-extracted entries until clarified: a named subsystem
//     with no associated on-device command (SUBSYSTEM_WITHOUT_COMMAND), or an
//     on-device command whose subsystem association is ambiguous - zero
//     (COMMAND_WITHOUT_SUBSYSTEM) or more than one (COMMAND_AMBIGUOUS_SUBSYSTEM)
//     (Req 1.13),
//   - the extraction is presented with confirmationStatus = "PENDING"; isolation
//     is gated on CONFIRMED elsewhere (Req 1.12).
//
// Determinism & totality: pure, total function of its input. A document with no
// `extraction` signal yields an empty (PENDING) library with no clarifications.

// Classify whether a recognized entry is the idle/baseline (Power On) entry, which
// legitimately carries no on-device command (Req 5.2). Only an explicit baseline
// flag marks it; a non-baseline entry without a command is low-confidence.
function isBaselineEntry(recognized: RecognizedSubsystem): boolean {
  return recognized.isBaseline === true;
}

// Determine whether a recognized non-baseline subsystem actually carries at least
// one on-device command. A blank-only command does not count.
function hasCommand(recognized: RecognizedSubsystem): boolean {
  if (recognized.startCommands.some((c) => !isBlank(c))) {
    return true;
  }
  return (
    typeof recognized.stopCommand === "string" && !isBlank(recognized.stopCommand)
  );
}

// Convert a confidently-recognized subsystem into a library Subsystem entry,
// preserving the document's own names/spellings and command shape exactly as given
// (Req 1.10, 1.11). The shape (start/stop pair, sequence-based, or baseline) is
// taken from the recognized flags - never inferred from a fixed/example library.
function toSubsystem(
  recognized: RecognizedSubsystem,
  index: number,
  docRef: string
): Subsystem {
  const baseline = isBaselineEntry(recognized);
  const sequenceBased = recognized.sequenceBased === true;
  return {
    id: `${docRef}-sub${index}`,
    name: recognized.name,
    // Preserve the extracted command(s) byte-for-byte and in order. The baseline
    // entry carries no start command; everything else keeps what was recognized.
    startCommands: baseline ? [] : [...recognized.startCommands],
    // A stop command exists only for a start/stop pair: not for baseline and not
    // for a sequence-based subsystem (which has no stop argument).
    stopCommand:
      baseline || sequenceBased
        ? null
        : typeof recognized.stopCommand === "string"
          ? recognized.stopCommand
          : null,
    sequenceBased: baseline ? false : sequenceBased,
    isBaseline: baseline,
  };
}

export function extractLibrary(
  doc: StressCommandDocument
): LibraryExtractionResult {
  const recognized = doc.extraction?.subsystems ?? [];
  const associations = doc.extraction?.commandAssociations ?? [];

  const entries: Subsystem[] = [];
  const needsClarification: LowConfidenceEntry[] = [];

  // Walk recognized subsystems in document order (Req 1.10). A named subsystem
  // with no on-device command (and not the baseline entry) is low-confidence and
  // excluded from the confidently-extracted entries (Req 1.13).
  recognized.forEach((sub, index) => {
    if (isBaselineEntry(sub) || hasCommand(sub)) {
      entries.push(toSubsystem(sub, index, doc.ref));
      return;
    }
    needsClarification.push({
      reason: "SUBSYSTEM_WITHOUT_COMMAND",
      subsystemName: sub.name,
      detail: `Subsystem "${sub.name}" was named in the document but has no associated on-device command; it cannot be used for isolation until clarified.`,
    });
  });

  // Flag on-device commands whose subsystem association is ambiguous: associated
  // with zero subsystems, or with more than one (Req 1.13). These are excluded
  // from the confidently-extracted entries (they are not added to `entries`).
  associations.forEach((assoc) => {
    const count = assoc.subsystemNames.length;
    if (count === 0) {
      needsClarification.push({
        reason: "COMMAND_WITHOUT_SUBSYSTEM",
        command: assoc.command,
        detail: `On-device command "${assoc.command}" could not be associated with any subsystem; it cannot be used for isolation until clarified.`,
      });
    } else if (count > 1) {
      needsClarification.push({
        reason: "COMMAND_AMBIGUOUS_SUBSYSTEM",
        command: assoc.command,
        detail: `On-device command "${assoc.command}" is ambiguously associated with multiple subsystems (${assoc.subsystemNames.join(
          ", "
        )}); it cannot be used for isolation until clarified.`,
      });
    }
  });

  const library: SubsystemStressLibrary = {
    id: `lib-${doc.ref}`,
    entries,
    confirmationStatus: "PENDING", // gated on CONFIRMED before isolation (Req 1.12)
    sourceDocumentRef: doc.ref,
  };

  return {
    library,
    needsClarification,
    confirmationStatus: "PENDING", // presented for confirmation before isolation (Req 1.12)
  };
}
