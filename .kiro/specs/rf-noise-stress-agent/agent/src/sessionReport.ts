// Session reporting (Req 8.1-8.4; design "Session Reporting"; Properties 38, 39, 40).
//
// SCOPE (task 11.1): this module provides two things:
//   1. `SessionRecorder` - the `Session record` abstraction. It is appended to
//      after each stage with a `StageRecord` (stage name, execution order, the
//      executed ADB commands, per-command captured output, and a stage-level
//      SUCCESS/FAILURE status). The recorder accumulates these records
//      independent of whether a final summary has ever been generated (Req 8.2).
//   2. `generateSessionReport(...)` - assembles a `SessionReport` that lists the
//      recorded stages in EXECUTION ORDER (Req 8.2), includes the summary fields
//      (stress plan, baseline profile, identified source, applied software
//      changes in ATTEMPT ORDER with their target + verification result,
//      post-change profile, and verification results) (Req 8.1, 8.3), and ALWAYS
//      produces a summary even when items are missing, explicitly marking each
//      absent item as "NOT_AVAILABLE" per the SessionReport type (Req 8.4).
//
// Determinism: report assembly is pure and deterministic given its inputs. The
// recorder may accumulate state, but `generateSessionReport` reflects exactly
// what was recorded/passed in: stages are ordered deterministically by their
// recorded execution `order` (stable for equal orders), and the summary
// collections (software changes, verification results) preserve the order in
// which they are supplied (attempt order).

import type {
  NoiseProfile,
  SessionReport,
  SoftwareChange,
  StageRecord,
  StressPlan,
  SubsystemCandidate,
  VerificationResult,
} from "./types.js";

// The summary inputs for a session report. Every field is optional: any field
// that is absent (undefined or null) is reported as "NOT_AVAILABLE" where the
// SessionReport type allows it, or as an empty collection / null otherwise, so a
// summary is ALWAYS produced even mid-cycle (Req 8.1, 8.4).
export interface SessionSummaryInputs {
  // The interpreted Stress_Plan, or null when none was produced (Req 8.1).
  stressPlan?: StressPlan | null;
  // The idle Baseline_Noise_Profile (Req 8.1); marked NOT_AVAILABLE when absent (Req 8.4).
  baselineProfile?: NoiseProfile | null;
  // The identified candidate noise source (Req 8.1); NOT_AVAILABLE when none (Req 8.4).
  identifiedSource?: SubsystemCandidate | null;
  // Applied Software_Changes in ATTEMPT ORDER, each carrying its target (Req 8.3).
  softwareChanges?: SoftwareChange[];
  // The post-change Noise_Profile (Req 8.1); NOT_AVAILABLE when absent (Req 8.4).
  postChangeProfile?: NoiseProfile | null;
  // Verification results, in attempt order, aligned with the software changes (Req 8.3).
  verificationResults?: VerificationResult[];
}

// The Session record: accumulates one StageRecord per executed stage. Appending
// is independent of report generation - a record can be appended at any time and
// the summary can be generated repeatedly without disturbing accumulated state
// (Req 8.2).
export class SessionRecorder {
  private readonly stages: StageRecord[] = [];

  // Append the record for one completed stage (Req 8.2). The record carries the
  // stage name, its execution order index, the executed ADB commands, the
  // per-command captured output (parallel to the commands), and the stage-level
  // SUCCESS/FAILURE status. Records are stored as appended; ordering for the
  // report is derived deterministically from each record's `order`.
  appendStage(record: StageRecord): void {
    this.stages.push(record);
  }

  // A defensive copy of the recorded stages in append order. Callers that want
  // execution order should use `generateSessionReport`, which sorts by `order`.
  getStages(): StageRecord[] {
    return this.stages.slice();
  }

  // Convenience: assemble the SessionReport from the currently recorded stages
  // plus the supplied summary inputs. Pure with respect to the recorder's
  // state - calling it does not mutate accumulated records (Req 8.2).
  generateReport(summary: SessionSummaryInputs = {}): SessionReport {
    return generateSessionReport(this.stages, summary);
  }
}

// Order the recorded stages by their execution `order` index, breaking ties
// stably by their original recorded position so the result is deterministic
// even if two records share an order value (Req 8.2).
function stagesInExecutionOrder(stages: StageRecord[]): StageRecord[] {
  return stages
    .map((record, recordedAt) => ({ record, recordedAt }))
    .sort((a, b) =>
      a.record.order !== b.record.order
        ? a.record.order - b.record.order
        : a.recordedAt - b.recordedAt
    )
    .map((entry) => entry.record);
}

// Assemble a SessionReport from the recorded stages and the summary inputs.
//
// - Stages are listed in EXECUTION ORDER (sorted by their recorded `order`),
//   each retaining its executed ADB commands, per-command captured output, and
//   SUCCESS/FAILURE status (Req 8.2).
// - The summary always includes the stress plan, baseline profile, identified
//   source, applied software changes (in attempt order, each with its target),
//   post-change profile, and verification results (Req 8.1, 8.3).
// - A summary is ALWAYS produced: an absent baselineProfile, identifiedSource,
//   or postChangeProfile is marked "NOT_AVAILABLE"; an absent stress plan is
//   null; absent software changes / verification results are empty arrays (Req 8.4).
//
// Pure and deterministic: it reflects exactly the stages recorded and the inputs
// supplied, and never mutates them.
export function generateSessionReport(
  stages: StageRecord[],
  summary: SessionSummaryInputs = {}
): SessionReport {
  return {
    stages: stagesInExecutionOrder(stages),
    stressPlan: summary.stressPlan ?? null,
    baselineProfile: summary.baselineProfile ?? "NOT_AVAILABLE",
    identifiedSource: summary.identifiedSource ?? "NOT_AVAILABLE",
    // Preserve attempt order exactly as supplied; each change carries its target
    // subsystem id (Req 8.3).
    softwareChanges: summary.softwareChanges ?? [],
    postChangeProfile: summary.postChangeProfile ?? "NOT_AVAILABLE",
    verificationResults: summary.verificationResults ?? [],
  };
}
