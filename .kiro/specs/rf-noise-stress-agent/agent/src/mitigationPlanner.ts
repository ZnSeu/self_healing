// Mitigation_Planner - proposes a concrete Software_Change intended to reduce
// the measured noise for an identified candidate noise source (Req 6.1, 6.2).
//
// SCOPE (task 8.1): this module implements ONLY `propose`, the STRUCTURAL
// contract of the proposal. The planner is pure and NEVER applies anything -
// applying a Software_Change goes through Agent -> ADB_Executor behind the
// explicit approval gate (Req 6.3, 6.4), implemented in later tasks.
//
// Hybrid model (see design.md "Mitigation_Planner"): the real-world EFFICACY of
// a mitigation - what concrete on-device change would actually reduce the noise
// for this subsystem, and the precise apply commands - is KIRO-REASONING. This
// deterministic module produces only a well-formed `Software_Change` object that
// satisfies the structural guarantees the spec requires:
//   - at least one Software_Change is returned, targeting the candidate
//     subsystem (Req 6.1) - this function returns a single SoftwareChange, which
//     satisfies the "at least one" contract,
//   - the returned change carries a NON-EMPTY `targetSubsystemId` equal to the
//     candidate's subsystem id, and a NON-EMPTY `expectedEffect` string
//     describing the expected effect on the Noise_Profile (Req 6.2),
//   - `applyCommands` is a structurally present, non-empty array (its concrete
//     content is Kiro-reasoning; here it is a deterministic, descriptive
//     placeholder derived from the candidate),
//   - the change starts ungated and unapplied: approvalStatus = "PENDING"
//     (Req 6.3) and applyStatus = "NOT_APPLIED" (Req 6.5-6.7).
//
// Determinism & totality: `propose` is a pure, total function of its inputs. The
// generated id and the expectedEffect text are derived deterministically from
// the candidate (its subsystem id and affected channels / margin), so the same
// candidate always yields the same proposal.

import type { NoiseProfile, SoftwareChange, SubsystemCandidate } from "./types.js";

// Build a deterministic, human-readable summary of the WiFi channels the
// candidate affects, used inside the expectedEffect text so the proposal is
// meaningful (and not a constant). Falls back to a generic phrase when the
// candidate records no affected channels.
function describeAffectedChannels(candidate: SubsystemCandidate): string {
  const channels = candidate.affectedChannels;
  if (channels.length === 0) {
    return "the affected WiFi channels";
  }
  const list = channels
    .map((c) => `channel ${c.channel} (+${c.marginDb} dB)`)
    .join(", ");
  return `the affected WiFi channels [${list}]`;
}

// Propose a Software_Change for an identified candidate noise source.
//
// Returns a single, structurally valid SoftwareChange that targets the
// candidate's subsystem (Req 6.1) and carries a non-empty target subsystem id
// and a non-empty expected effect on the Noise_Profile (Req 6.2). The planner
// never applies the change; the returned object is presented to the user for
// approval by the Agent (Req 6.2, 6.3).
export function propose(
  candidate: SubsystemCandidate,
  baseline: NoiseProfile
): SoftwareChange {
  const targetSubsystemId = candidate.subsystem.id;
  const subsystemName = candidate.subsystem.name;

  // Deterministic, descriptive expected effect on the Noise_Profile (Req 6.2).
  // Derived from the candidate's subsystem, its margin, and its affected
  // channels relative to the baseline so the text is meaningful per-candidate.
  const expectedEffect =
    `Reduce the noise contributed by subsystem "${subsystemName}" so that its ` +
    `per-channel noise on ${describeAffectedChannels(candidate)} drops back ` +
    `toward the baseline profile "${baseline.stressStateLabel}", lowering the ` +
    `observed margin of ${candidate.marginDb} dB.`;

  // applyCommands must be structurally present and non-empty (Req 6.4). The
  // concrete on-device command(s) are Kiro-reasoning; this is a deterministic,
  // descriptive placeholder derived from the candidate so the contract holds.
  const applyCommands: string[] = [
    `# proposed mitigation for subsystem ${targetSubsystemId} (${subsystemName})`,
  ];

  return {
    id: `change-${targetSubsystemId}`,
    targetSubsystemId, // non-empty: candidate subsystem id (Req 6.2)
    applyCommands, // structurally present, non-empty (Req 6.4)
    expectedEffect, // non-empty expected effect on the Noise_Profile (Req 6.2)
    approvalStatus: "PENDING", // requires explicit approval before apply (Req 6.3)
    applyStatus: "NOT_APPLIED", // planner never applies anything (Req 6.5-6.7)
  };
}
