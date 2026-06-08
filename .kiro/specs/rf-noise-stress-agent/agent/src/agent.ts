// RF Noise Stress Agent - Agent (Orchestrator) + the three approval gates.
//
// The Agent owns the seven-stage RF desense workflow, wires together the six
// specialized subsystems (Document_Interpreter, ADB_Executor, Noise_Profiler,
// Source_Identifier, Mitigation_Planner, Verifier) plus Session reporting, and
// holds the three approval gates as ENFORCEABLE INVARIANTS rather than honor-
// system prompts (design.md "Agent"):
//
//   1. Plan-approval gate (Req 1.8, 3.1): runStressPlan dispatches zero actions
//      unless the exact, unmodified plan has been APPROVED.
//   2. Library-confirmation gate (Req 1.12, 5.2): identifySource dispatches zero
//      subsystem stress commands unless the extracted library is CONFIRMED.
//   3. Software-change approval gate (Req 6.3): applySoftwareChange dispatches
//      zero commands unless that exact changeId has been APPROVED.
//
// The Agent is constructed with injected collaborators (an ADB_Executor and a
// Noise_Profiler) plus a few small testability seams (a stress-command runner,
// a synchronous dwell hook, a clock, and a primary/fallback reporting pair). It
// never spawns a raw host process: all DUT interaction funnels through the
// injected ADB_Executor / Noise_Profiler, which themselves run `adb` through the
// injected Kiro command-execution seam. Given its injected collaborators the
// Agent's control flow is deterministic.
//
// User-facing prompts/approvals are Kiro-interface-mediated; here they are
// modeled as explicit method calls (approveStressPlan / confirmStressLibrary /
// approveSoftwareChange) so the gates become testable invariants.

import { interpret, extractLibrary } from "./documentInterpreter.js";
import { detectDesense } from "./desense.js";
import { identify } from "./sourceIdentifier.js";
import { propose } from "./mitigationPlanner.js";
import { verify } from "./verifier.js";
import { SessionRecorder, generateSessionReport } from "./sessionReport.js";

import type { AdbExecutor } from "./adbExecutor.js";
import type { NoiseProfiler } from "./noiseProfiler.js";
import type {
  IdentifyOptions,
  SourceIdentificationResult,
  StressCommandRunner,
} from "./sourceIdentifier.js";
import type {
  AdbResult,
  ApplyResult,
  ClockTree,
  DesenseReport,
  IngestionReview,
  InterpretationResult,
  LibraryExtractionResult,
  NoiseProfile,
  SessionReport,
  SoftwareChange,
  StageName,
  StageRecord,
  StressAction,
  StressActionFailure,
  StressCommandDocument,
  StressCommandFailureReport,
  StressExecutionResult,
  StressFailureKind,
  StressState,
  SubsystemCandidate,
  VerificationResult,
  WifiChannel,
} from "./types.js";

// ----- Gate / precondition errors ------------------------------------------

/** Thrown by runStressPlan when the plan-approval gate is not satisfied (Req 1.8). */
export class NotApprovedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotApprovedError";
  }
}

/** Thrown by identifySource when the library-confirmation gate is not satisfied (Req 1.12, 5.2). */
export class LibraryNotConfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LibraryNotConfirmedError";
  }
}

/** Thrown when an Agent method is called before its prerequisite stage has run. */
export class WorkflowStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowStateError";
  }
}

// ----- Constants ------------------------------------------------------------

/** Default measurement Wait_Interval in ms (Req 4.2). Mirrors Noise_Profiler. */
export const DEFAULT_WAIT_MS = 200;

/** Total budget for applying a Software_Change over ADB, ms (Req 6.4). */
export const APPLY_BUDGET_MS = 30_000;

// ----- Reporting seam (Req 6.8, 8.x) ---------------------------------------

/** One report event surfaced through Kiro's user-input/report interface. */
export interface AgentReportEvent {
  kind:
    | "STRESS_PLAN_FAILURE"
    | "STRESS_COMMAND_FAILURE"
    | "DESENSE"
    | "SOFTWARE_CHANGE_FAILURE"
    | "SOFTWARE_CHANGE_APPLIED";
  detail: string;
  data?: unknown;
}

// ----- Constructor dependencies --------------------------------------------

/**
 * Injected collaborators + testability seams. Only `adb` and `profiler` are
 * required; the rest default to deterministic, side-effect-free behavior so the
 * Agent can be exercised without real hardware, sleeping, or external reporting.
 */
export interface AgentDeps {
  /** The single DUT transport seam (delivers on-device commands over ADB). */
  adb: AdbExecutor;
  /** The measurement seam (runs the fixed Noise_Measurement_Sequence). */
  profiler: NoiseProfiler;
  /**
   * Transport seam for subsystem stress commands during source isolation.
   * Defaults to `adb` (which satisfies StressCommandRunner structurally).
   */
  stressRunner?: StressCommandRunner;
  /** Synchronous dwell hook (ms) for isolation stress holds. Defaults to a no-op. */
  dwell?: (ms: number) => void;
  /** Clock used for the apply budget. Defaults to Date.now. */
  now?: () => number;
  /** Primary reporting interface; may throw to exercise the fallback (Req 6.8). */
  report?: (event: AgentReportEvent) => void;
  /** Fallback notification used when primary reporting fails (Req 6.8). */
  fallbackNotify?: (message: string) => void;
}

// ----- The Agent orchestrator ----------------------------------------------

export class Agent {
  private readonly adb: AdbExecutor;
  private readonly profiler: NoiseProfiler;
  private readonly stressRunner: StressCommandRunner;
  private readonly dwell: (ms: number) => void;
  private readonly now: () => number;
  private readonly report?: (event: AgentReportEvent) => void;
  private readonly fallbackNotify?: (message: string) => void;

  // The Session record, appended after each stage (Req 8.1, 8.2).
  private readonly recorder = new SessionRecorder();
  private stageOrder = 0;

  // Ingested plans / libraries, keyed so the gate methods can find the exact
  // unmodified objects to approve/confirm.
  private readonly plans = new Map<string, StressPlan>();
  private readonly approvedPlanIds = new Set<string>();
  private currentLibrary: LibraryExtractionResult | null = null;

  // Proposed software changes keyed by id, plus the approved set (Req 6.3).
  private readonly changes = new Map<string, SoftwareChange>();
  private readonly approvedChangeIds = new Set<string>();

  // Accumulated workflow state used to wire later stages together.
  private lastPlan: StressPlan | null = null;
  private baselineProfile: NoiseProfile | null = null;
  private baselineWaitMs = DEFAULT_WAIT_MS;
  private lastStressState: StressState | null = null;
  private lastStressedProfile: NoiseProfile | null = null;
  private lastStressWaitMs = DEFAULT_WAIT_MS;
  private previouslyAffected: WifiChannel[] = [];
  private identifiedSource: SubsystemCandidate | null = null;
  private readonly appliedChangeOrder: SoftwareChange[] = [];
  private readonly verificationResults: VerificationResult[] = [];

  constructor(deps: AgentDeps) {
    this.adb = deps.adb;
    this.profiler = deps.profiler;
    this.stressRunner = deps.stressRunner ?? deps.adb;
    this.dwell = deps.dwell ?? ((_ms: number): void => {});
    this.now = deps.now ?? (() => Date.now());
    if (deps.report !== undefined) {
      this.report = deps.report;
    }
    if (deps.fallbackNotify !== undefined) {
      this.fallbackNotify = deps.fallbackNotify;
    }
  }

  // ==========================================================================
  // Task 12.1 - Stage 1 ingestion + plan-approval gate + sequential execution
  // ==========================================================================

  /**
   * Stage 1 (Req 1.5, 1.12): interpret the document into a reviewable plan and
   * extract the per-project Subsystem_Stress_Library, presenting BOTH for review.
   * Never auto-executes. The plan is presented PENDING (Req 1.5) and the library
   * PENDING (Req 1.12).
   */
  ingestDocument(doc: StressCommandDocument): IngestionReview {
    const interpretation: InterpretationResult = interpret(doc);
    const libraryExtraction: LibraryExtractionResult = extractLibrary(doc);

    if (interpretation.plan !== null) {
      this.plans.set(interpretation.plan.id, interpretation.plan);
      this.lastPlan = interpretation.plan;
    }
    this.currentLibrary = libraryExtraction;

    // Record the interpretation stage (no ADB commands run here).
    this.recordStage(
      "INTERPRETATION",
      [],
      [],
      interpretation.error === undefined ? "SUCCESS" : "FAILURE",
    );

    return { interpretation, libraryExtraction };
  }

  /**
   * Plan-approval gate (Req 1.8, 3.1): record approval for that exact, unmodified
   * plan. Marks the stored plan APPROVED so runStressPlan can dispatch it.
   */
  approveStressPlan(planId: string): void {
    const plan = this.plans.get(planId);
    if (plan === undefined) {
      throw new WorkflowStateError(
        `Cannot approve unknown Stress_Plan "${planId}"; ingest the document first.`,
      );
    }
    plan.approvalStatus = "APPROVED";
    this.approvedPlanIds.add(planId);
  }

  /**
   * Dispatch an approved Stress_Plan sequentially over the ADB transport (Req 3.x).
   *
   * Enforces the plan-approval gate first: throws NotApprovedError (dispatching
   * ZERO actions) unless the exact, unmodified plan is APPROVED (Req 1.8). Then
   * delivers each Stress_Action in order, dispatching the next only after the
   * current resolves or times out (Req 3.1); captures output + device exit status
   * per action (Req 3.2); appends completed actions to StressState.completedActionIds
   * (Req 3.5); and halts the remainder pending user direction on ANY failure kind:
   * non-zero exit (Req 3.3), timeout (Req 3.6), or transport error/unreachable
   * (Req 3.7).
   */
  runStressPlan(planId: string): StressExecutionResult {
    const plan = this.plans.get(planId);
    if (plan === undefined) {
      throw new NotApprovedError(
        `Stress_Plan "${planId}" has not been ingested; nothing to execute.`,
      );
    }
    // Gate: only an APPROVED, unmodified plan may dispatch any action (Req 1.8).
    if (plan.approvalStatus !== "APPROVED" || !this.approvedPlanIds.has(planId)) {
      throw new NotApprovedError(
        `Stress_Plan "${planId}" is not APPROVED; refusing to dispatch any Stress_Action.`,
      );
    }

    const label = `${planId}::stressed`;
    const completedActionIds: string[] = [];
    const attemptedActions: StressAction[] = [];
    let failure: StressActionFailure | undefined;
    let halted = false;

    for (const planned of plan.actions) {
      // Work on a copy so the canonical plan stays reusable/unmodified.
      const action: StressAction = { ...planned, status: "PENDING" };
      const startedAt = this.now();
      const result = this.adb.run(action.command, action.perActionTimeoutSec * 1000);
      const finishedAt = this.now();

      action.startedAt = startedAt;
      action.finishedAt = finishedAt;
      action.capturedOutput = combineOutput(result);
      action.deviceExitStatus = result.deviceExitStatus;

      const kind = failureKind(result);
      if (kind === null) {
        action.status = "COMPLETED";
        completedActionIds.push(action.id);
        attemptedActions.push(action);
        continue;
      }

      // Failure: mark status, capture the failure, and HALT the remainder
      // pending user direction (Req 3.3, 3.6, 3.7).
      action.status = kind === "TIMED_OUT" ? "TIMED_OUT" : "FAILED";
      attemptedActions.push(action);
      failure = { action, kind, result };
      halted = true;
      this.safeReport({
        kind: "STRESS_PLAN_FAILURE",
        detail:
          `Stress_Action ${action.index} ("${action.command}") failed (${kind}); ` +
          `halting dispatch of the remaining actions pending user direction.`,
        data: { action, kind, capturedOutput: action.capturedOutput },
      });
      break;
    }

    const stressState: StressState = {
      planId,
      completedActionIds,
      label,
    };
    this.lastStressState = stressState;

    // Record the execution stage with the per-action commands + captured output.
    this.recordStage(
      "EXECUTION",
      attemptedActions.map((a) => a.command),
      attemptedActions.map((a) => a.capturedOutput ?? ""),
      halted ? "FAILURE" : "SUCCESS",
    );

    const result: StressExecutionResult = {
      planId,
      stressState,
      attemptedActions,
      halted,
      completed: !halted,
    };
    if (failure !== undefined) {
      result.failure = failure;
    }
    return result;
  }

  /**
   * Classify and report a stress-related on-device command failure occurring
   * OUTSIDE active Stress_Plan execution (setup/cleanup) (Req 3.4). Reports the
   * failure regardless of whether a plan is running and WITHOUT halting any
   * dispatch.
   */
  reportStressCommandFailure(result: AdbResult): StressCommandFailureReport {
    const kind = failureKind(result);
    const capturedOutput = combineOutput(result);
    const report: StressCommandFailureReport = {
      result,
      capturedOutput,
      isFailure: kind !== null,
    };
    if (kind !== null) {
      report.kind = kind;
      this.safeReport({
        kind: "STRESS_COMMAND_FAILURE",
        detail:
          `Stress-related on-device command "${result.onDeviceCommand}" failed ` +
          `(${kind}) outside active plan execution; reporting without halting dispatch.`,
        data: { capturedOutput },
      });
    }
    return report;
  }

  // ==========================================================================
  // Task 12.2 - Library-confirmation gate
  // ==========================================================================

  /**
   * Library-confirmation gate (Req 1.12, 5.2): record the user's confirmation of
   * the extracted library, flipping its confirmationStatus to CONFIRMED so (and
   * only so) source identification by isolation may dispatch subsystem stress
   * commands.
   */
  confirmStressLibrary(libraryId: string): void {
    const extraction = this.currentLibrary;
    if (extraction === null || extraction.library.id !== libraryId) {
      throw new WorkflowStateError(
        `Cannot confirm unknown Subsystem_Stress_Library "${libraryId}"; ingest the document first.`,
      );
    }
    extraction.library.confirmationStatus = "CONFIRMED";
    extraction.confirmationStatus = "CONFIRMED";
  }

  // ==========================================================================
  // Task 12.3 - Baseline / stressed measurement + desense
  // ==========================================================================

  /**
   * Convenience for Req 2.6: once the ADB connection is verified as OK, proceed
   * automatically to measure the Baseline_Noise_Profile (idle) and then execute
   * the approved plan, without waiting for an additional trigger. Returns the
   * verified connection status; when not OK, no baseline/execution occurs.
   */
  proceedAfterConnectionVerified(
    planId: string,
    waitMs: number = DEFAULT_WAIT_MS,
  ): {
    connection: ReturnType<AdbExecutor["verifyConnection"]>;
    baseline?: NoiseProfile;
    execution?: StressExecutionResult;
  } {
    const connection = this.adb.verifyConnection();
    if (connection.kind !== "OK") {
      this.recordStage("CONNECTION_VERIFICATION", ["adb devices"], [connection.kind], "FAILURE");
      return { connection };
    }
    this.recordStage("CONNECTION_VERIFICATION", ["adb devices"], [connection.kind], "SUCCESS");

    // Baseline BEFORE any Stress_Action (Req 4.12, 2.6), then execute (Req 2.6).
    const baseline = this.measureBaseline(waitMs);
    const execution = this.runStressPlan(planId);
    return { connection, baseline, execution };
  }

  /**
   * Measure the idle / Power On Baseline_Noise_Profile per channel BEFORE any
   * Stress_Action (Req 4.12). Stored as the per-channel reference for every later
   * comparison.
   */
  measureBaseline(waitMs: number = DEFAULT_WAIT_MS): NoiseProfile {
    const stressState: StressState = {
      planId: this.lastPlan?.id ?? "",
      completedActionIds: [],
      label: "baseline:PowerOn",
    };
    const profile = this.measureProfile(stressState, waitMs, "idle baseline (Power On)");
    this.baselineProfile = profile;
    this.baselineWaitMs = waitMs;
    return profile;
  }

  /**
   * Measure a per-channel Noise_Profile under the given stressed state AFTER the
   * plan completes (Req 4.13). Stored so source identification (clock-tree path)
   * and verification can reuse the same stress state.
   */
  measureStressed(stressState: StressState, waitMs: number = DEFAULT_WAIT_MS): NoiseProfile {
    const profile = this.measureProfile(stressState, waitMs, "stressed state");
    this.lastStressState = stressState;
    this.lastStressedProfile = profile;
    this.lastStressWaitMs = waitMs;
    return profile;
  }

  /**
   * Compare a baseline against a stressed profile per WiFi channel and report the
   * per-channel diffs + affected channels, or "no desense" (Req 4.14-4.16).
   * Records the previously-affected channels for later verification.
   */
  detectDesense(baseline: NoiseProfile, stressed: NoiseProfile): DesenseReport {
    const report = detectDesense(baseline, stressed);
    this.previouslyAffected = report.affectedChannels.map((c) => c.channel);
    this.safeReport({
      kind: "DESENSE",
      detail: report.desenseDetected
        ? `Desense detected on ${report.affectedChannels.length} channel(s).`
        : "No desense detected for this stress state.",
      data: report,
    });
    return report;
  }

  // ==========================================================================
  // Task 12.5 (source id) - identifySource against the CONFIRMED library
  // ==========================================================================

  /**
   * Run source identification (Req 5.x). Enforces the library-confirmation gate:
   * throws LibraryNotConfirmedError (dispatching ZERO subsystem stress commands)
   * unless the extracted library is CONFIRMED (Req 1.12, 5.2). With a Clock_Tree
   * the pure harmonic strategy is used; otherwise the confirmed library is
   * isolated subsystem by subsystem. The top candidate is retained for the
   * mitigation / report stages.
   */
  identifySource(baseline: NoiseProfile, clockTree?: ClockTree): SourceIdentificationResult {
    const extraction = this.currentLibrary;
    if (extraction === null || extraction.library.confirmationStatus !== "CONFIRMED") {
      // Gate: never isolate against an unconfirmed / example library (Req 1.12, 5.2).
      throw new LibraryNotConfirmedError(
        "Source identification requires a CONFIRMED Subsystem_Stress_Library; " +
          "confirm the extracted library before isolating subsystems.",
      );
    }

    const options: IdentifyOptions = {
      profiler: this.profiler,
      stressRunner: this.stressRunner,
      dwell: this.dwell,
      ...(this.lastStressedProfile !== null
        ? { measuredProfile: this.lastStressedProfile }
        : { affectedChannels: this.previouslyAffected }),
    };

    const result = identify(
      baseline,
      clockTree ?? null,
      extraction.library,
      options,
    );

    this.identifiedSource = result.candidates.length > 0 ? (result.candidates[0] as SubsystemCandidate) : null;

    this.recordStage(
      "SOURCE_IDENTIFICATION",
      [],
      [],
      result.noSourceFound ? "FAILURE" : "SUCCESS",
    );
    return result;
  }

  // ==========================================================================
  // Task 12.4 - Software-change approval gate + apply flow
  // ==========================================================================

  /**
   * Propose at least one Software_Change for an identified candidate noise source
   * (Req 6.1, 6.2). The change starts PENDING and unapplied; nothing is applied
   * here. Stored by id so it can be approved and applied under the gate.
   */
  proposeMitigation(candidate: SubsystemCandidate): SoftwareChange {
    if (this.baselineProfile === null) {
      throw new WorkflowStateError(
        "Cannot propose a mitigation before a Baseline_Noise_Profile has been measured.",
      );
    }
    const change = propose(candidate, this.baselineProfile);
    this.changes.set(change.id, change);
    return change;
  }

  /**
   * Software-change approval gate (Req 6.3): record explicit approval for that
   * exact changeId. Marks the stored change APPROVED so applySoftwareChange may
   * dispatch its commands.
   */
  approveSoftwareChange(changeId: string): void {
    const change = this.changes.get(changeId);
    if (change === undefined) {
      throw new WorkflowStateError(
        `Cannot approve unknown Software_Change "${changeId}"; propose it first.`,
      );
    }
    change.approvalStatus = "APPROVED";
    this.approvedChangeIds.add(changeId);
  }

  /**
   * Apply an approved Software_Change over the ADB transport, bounded to <=30s
   * total (Req 6.4). Requires explicit approval (Req 6.3): without it, dispatches
   * ZERO commands and reports NOT_APPLIED with the DUT left in its pre-change
   * state (Req 6.5). On ANY failure kind - DUT unreachable (Req 6.6), exceeding
   * the 30s bound (Req 6.6), or a non-zero exit (Req 6.7) - the apply stops,
   * reports NOT_APPLIED, and reports whether the DUT was left in its pre-change
   * state. When primary reporting fails, a fallback notification is used (Req 6.8).
   */
  applySoftwareChange(changeId: string): ApplyResult {
    const change = this.changes.get(changeId);
    if (change === undefined) {
      throw new WorkflowStateError(
        `Cannot apply unknown Software_Change "${changeId}"; propose it first.`,
      );
    }

    // Gate: explicit approval required; otherwise dispatch ZERO commands and
    // report NOT_APPLIED, DUT untouched (pre-change state) (Req 6.3, 6.5).
    if (change.approvalStatus !== "APPROVED" || !this.approvedChangeIds.has(changeId)) {
      change.applyStatus = "NOT_APPLIED";
      change.leftInPreChangeState = true;
      this.appliedChangeOrder.push(change);
      const reported = this.safeReport({
        kind: "SOFTWARE_CHANGE_FAILURE",
        detail:
          `Software_Change "${changeId}" was not approved; dispatched zero commands ` +
          "and left the DUT in its pre-change state.",
        data: { change },
      });
      this.recordStage("MITIGATION", [], [], "FAILURE");
      return { change, reported };
    }

    // Apply the commands sequentially within the 30s total budget (Req 6.4).
    const log: AdbResult[] = [];
    const start = this.now();
    let appliedCount = 0;
    let failureKindStr: "UNREACHABLE" | "TIMED_OUT" | "NON_ZERO_EXIT" | null = null;

    for (const command of change.applyCommands) {
      const remaining = APPLY_BUDGET_MS - (this.now() - start);
      if (remaining <= 0) {
        failureKindStr = "TIMED_OUT";
        break;
      }
      const result = this.adb.run(command, remaining);
      log.push(result);

      if (result.outcome === "TRANSPORT_ERROR") {
        failureKindStr = "UNREACHABLE";
        break;
      }
      if (result.outcome === "TIMED_OUT") {
        failureKindStr = "TIMED_OUT";
        break;
      }
      if (result.deviceExitStatus !== 0) {
        failureKindStr = "NON_ZERO_EXIT";
        break;
      }
      appliedCount += 1;

      // A command that completed but pushed total elapsed past the budget is a
      // timeout overall (Req 6.4, 6.6).
      if (this.now() - start > APPLY_BUDGET_MS) {
        failureKindStr = "TIMED_OUT";
        break;
      }
    }

    change.applyResultLog = log;

    if (failureKindStr !== null) {
      // Stop the apply, report NOT_APPLIED, and report pre-change state (Req 6.6, 6.7).
      change.applyStatus = "NOT_APPLIED";
      // No command succeeded => DUT untouched (pre-change); otherwise it was
      // left in a partial, non-pre-change state.
      change.leftInPreChangeState = appliedCount === 0;
      this.appliedChangeOrder.push(change);
      const reported = this.safeReport({
        kind: "SOFTWARE_CHANGE_FAILURE",
        detail:
          `Software_Change "${changeId}" was NOT_APPLIED (${failureKindStr}). ` +
          `DUT left in pre-change state: ${String(change.leftInPreChangeState)}.`,
        data: { change, failureKind: failureKindStr },
      });
      this.recordStage(
        "MITIGATION",
        log.map((r) => r.onDeviceCommand),
        log.map((r) => combineOutput(r)),
        "FAILURE",
      );
      return { change, reported };
    }

    // Full success: the change is applied (Req 6.4).
    change.applyStatus = "APPLIED";
    change.leftInPreChangeState = false;
    this.appliedChangeOrder.push(change);
    const reported = this.safeReport({
      kind: "SOFTWARE_CHANGE_APPLIED",
      detail: `Software_Change "${changeId}" applied over the ADB transport within the 30s bound.`,
      data: { change },
    });
    this.recordStage(
      "MITIGATION",
      log.map((r) => r.onDeviceCommand),
      log.map((r) => combineOutput(r)),
      "SUCCESS",
    );
    return { change, reported };
  }

  // ==========================================================================
  // Task 12.5 (verify + report)
  // ==========================================================================

  /**
   * Verify a mitigation (Req 7.x): re-enter the SAME stress state with the SAME
   * Wait_Interval (Req 7.1), re-measure per channel, classify the result, and
   * record a traceable bundle. Requires that a stressed state, baseline, and the
   * change all exist.
   */
  verifyMitigation(changeId: string): VerificationResult {
    const change = this.changes.get(changeId);
    if (change === undefined) {
      throw new WorkflowStateError(
        `Cannot verify unknown Software_Change "${changeId}"; propose it first.`,
      );
    }
    if (this.baselineProfile === null) {
      throw new WorkflowStateError(
        "Cannot verify a mitigation before a Baseline_Noise_Profile has been measured.",
      );
    }
    if (this.lastStressState === null) {
      throw new WorkflowStateError(
        "Cannot verify a mitigation before a stress state has been established.",
      );
    }

    // Re-enter the SAME stress state + SAME Wait_Interval used for the stressed
    // measurement (Req 7.1).
    const result = verify(
      this.profiler,
      this.lastStressState,
      this.baselineProfile,
      this.lastStressWaitMs,
      change,
      this.previouslyAffected,
    );
    this.verificationResults.push(result);

    this.recordStage(
      "VERIFICATION",
      result.postChangeProfile?.sequenceLog.map((s) => s.command) ?? [],
      result.postChangeProfile?.sequenceLog.map((s) => combineOutput(s.result)) ?? [],
      result.classification === "UNVERIFIED" ? "FAILURE" : "SUCCESS",
    );
    return result;
  }

  /**
   * Assemble the stage-ordered Session report (Req 8.x). Lists the recorded
   * stages in execution order (Req 8.2), the applied software changes in attempt
   * order (Req 8.3), and always produces a summary marking absent items
   * NOT_AVAILABLE (Req 8.4).
   */
  generateSessionReport(): SessionReport {
    return generateSessionReport(this.recorder.getStages(), {
      stressPlan: this.lastPlan,
      baselineProfile: this.baselineProfile,
      identifiedSource: this.identifiedSource,
      softwareChanges: this.appliedChangeOrder,
      postChangeProfile: lastPostChangeProfile(this.verificationResults),
      verificationResults: this.verificationResults,
    });
  }

  // ----- Internal helpers ----------------------------------------------------

  /**
   * Run one Noise_Measurement_Sequence and return the resulting NoiseProfile.
   * PROFILE and PARSE_ERROR both carry a profile (the latter with raw output and
   * a parse error); a MEASURE_FAILED / VALIDATION_ERROR outcome yields no profile
   * and is surfaced as a WorkflowStateError. Records the MEASUREMENT stage.
   */
  private measureProfile(
    stressState: StressState,
    waitMs: number,
    what: string,
  ): NoiseProfile {
    const outcome = this.profiler.measure(stressState, waitMs);
    if (outcome.kind === "PROFILE" || outcome.kind === "PARSE_ERROR") {
      const profile = outcome.profile;
      this.recordStage(
        "MEASUREMENT",
        profile.sequenceLog.map((s) => s.command),
        profile.sequenceLog.map((s) => combineOutput(s.result)),
        outcome.kind === "PROFILE" ? "SUCCESS" : "FAILURE",
      );
      return profile;
    }
    this.recordStage("MEASUREMENT", [], [], "FAILURE");
    throw new WorkflowStateError(
      `Failed to measure ${what}: ${outcome.kind === "MEASURE_FAILED" || outcome.kind === "VALIDATION_ERROR" ? outcome.reason : outcome.kind}`,
    );
  }

  /** Append one StageRecord with the next execution-order index (Req 8.2). */
  private recordStage(
    stage: StageName,
    adbCommands: string[],
    capturedOutput: string[],
    exitStatus: "SUCCESS" | "FAILURE",
  ): void {
    const record: StageRecord = {
      stage,
      order: this.stageOrder,
      adbCommands,
      capturedOutput,
      exitStatus,
    };
    this.stageOrder += 1;
    this.recorder.appendStage(record);
  }

  /**
   * Report through the primary interface, falling back to the fallback notifier
   * when the primary throws (Req 6.8). Returns true iff primary reporting
   * succeeded (or no reporter is configured); false iff the fallback was used.
   */
  private safeReport(event: AgentReportEvent): boolean {
    if (this.report === undefined) {
      return true;
    }
    try {
      this.report(event);
      return true;
    } catch {
      if (this.fallbackNotify !== undefined) {
        this.fallbackNotify(event.detail);
      }
      return false;
    }
  }
}

// ----- Module-private pure helpers -----------------------------------------

/** Combine an AdbResult's stdout + stderr into one captured-output string (Req 3.2). */
function combineOutput(result: AdbResult): string {
  if (result.stderr === "") {
    return result.stdout;
  }
  if (result.stdout === "") {
    return result.stderr;
  }
  return `${result.stdout}\n${result.stderr}`;
}

/**
 * Classify an AdbResult into a StressFailureKind, or null when it succeeded
 * (Req 3.3, 3.6, 3.7): TIMED_OUT outcome -> TIMED_OUT; TRANSPORT_ERROR outcome
 * -> TRANSPORT_ERROR; a non-zero / null device exit status -> NON_ZERO_EXIT;
 * otherwise (COMPLETED, exit 0) -> null (success).
 */
function failureKind(result: AdbResult): StressFailureKind | null {
  if (result.outcome === "TIMED_OUT") {
    return "TIMED_OUT";
  }
  if (result.outcome === "TRANSPORT_ERROR") {
    return "TRANSPORT_ERROR";
  }
  if (result.deviceExitStatus === null || result.deviceExitStatus !== 0) {
    return "NON_ZERO_EXIT";
  }
  return null;
}

/** The most recent verification's post-change profile, or undefined when none. */
function lastPostChangeProfile(
  results: VerificationResult[],
): NoiseProfile | null | undefined {
  for (let i = results.length - 1; i >= 0; i--) {
    const profile = (results[i] as VerificationResult).postChangeProfile;
    if (profile !== null) {
      return profile;
    }
  }
  return undefined;
}
