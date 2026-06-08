// Verifier - re-measures the per-channel Noise_Profile after a Software_Change
// and reports whether the noise was reduced (Req 7).
//
// SCOPE (task 9.1): this module implements ONLY `classify`, the verification
// classification entry point (Design Property 36 surface). The rest of the
// Verifier - `verify(...)`, which re-enters the stress state via the
// Noise_Profiler, computes per-channel diffs, and assembles the traceable
// bundle - is task 9.2 and is appended to THIS SAME FILE below this point.
//
// Hybrid model (see design.md "Deterministic_Helper" and "Verifier"): the
// branch logic that decides EFFECTIVE/NEUTRAL/INEFFECTIVE/UNVERIFIED lives in
// the pure `Deterministic_Helper.classifyVerification`; this module does not
// reimplement it. `classify` is a thin, pure delegation so the classification
// surface stays single-sourced and property-testable (Req 7.3-7.6).

import { classifyVerification } from "./deterministicHelper.js";
import type { NoiseProfiler } from "./noiseProfiler.js";
import type {
  ChannelVerification,
  NoiseProfile,
  SoftwareChange,
  StressState,
  VerificationClass,
  VerificationResult,
  WifiChannel,
} from "./types.js";

/**
 * Classify a mitigation's post-change measurement against the baseline over the
 * channels that were previously affected (Req 7.3-7.6; Design Property 36).
 *
 * Delegates entirely to the pure `Deterministic_Helper.classifyVerification`,
 * which applies the branch rules in design order/precedence:
 *
 *   - `UNVERIFIED`  - `post` is null or otherwise unusable (failed/parse error/
 *     zero channels): no comparison is possible (Req 7.6).
 *   - `EFFECTIVE`   - the new dBm is strictly lower than the baseline on EVERY
 *     previously-affected channel (Req 7.3).
 *   - `NEUTRAL`     - the new dBm equals the baseline on EVERY channel present
 *     in both profiles (Req 7.4).
 *   - `INEFFECTIVE` - the new dBm >= the baseline on one or more previously-
 *     affected channels (Req 7.5); the total fallback.
 *
 * Pure and total: no device or Kiro I/O, never throws. The branch logic is NOT
 * reimplemented here - it is single-sourced in the Deterministic_Helper.
 *
 * @param baseline            the per-channel Baseline_Noise_Profile reference.
 * @param post                the post-change Noise_Profile, or null when the
 *                            re-measurement failed (yields UNVERIFIED).
 * @param previouslyAffected  the WiFi channels flagged during desense detection.
 */
export function classify(
  baseline: NoiseProfile,
  post: NoiseProfile | null,
  previouslyAffected: WifiChannel[],
): VerificationClass {
  return classifyVerification(baseline, post, previouslyAffected);
}

// ---------------------------------------------------------------------------
// Task 9.2: verify(...) - re-enter the stress state, compute per-channel diffs,
// and assemble the traceable VerificationResult bundle (Req 7.1, 7.2, 7.7;
// Design Properties 34, 35, 37 surface).
//
// `verify` is the orchestration-side counterpart to the pure `classify` above.
// It performs ONE piece of I/O - driving the injected Noise_Profiler to
// re-measure under the SAME stress state with the SAME Wait_Interval used for
// the baseline (Req 7.1) - then delegates all branch math to `classify`
// (task 9.1) so classification stays single-sourced in the Deterministic_Helper.
// It does not re-run the stress plan or touch the ADB transport directly; the
// caller supplies the same `stressState` and `waitMs`, and the Noise_Profiler
// owns the fixed Noise_Measurement_Sequence.

/**
 * Re-measure the per-channel Noise_Profile after a Software_Change and assemble
 * the traceable VerificationResult (Req 7.1, 7.2, 7.7).
 *
 * Flow:
 *   1. Re-enter the SAME stress state under which the baseline was measured by
 *      calling `profiler.measure(stressState, waitMs)` with the SAME
 *      Wait_Interval used for the baseline (Req 7.1, Property 34/35).
 *   2. If the re-measurement does not yield a usable per-channel profile (the
 *      MeasurementOutcome is anything other than `PROFILE` - i.e. a measurement
 *      failure, parse error, or validation error), treat the post-change
 *      profile as null: classification becomes UNVERIFIED, `postChangeProfile`
 *      is null, and `perChannel` is empty (Req 7.6).
 *   3. Otherwise build one `ChannelVerification` per channel present in BOTH the
 *      baseline and the new profile, reporting `newDbm`, `baselineDbm`,
 *      `signedDifferenceDb = baselineDbm - newDbm` (baseline MINUS new, per
 *      Req 7.2), and whether the channel was previously affected.
 *   4. Classify via `classify` (task 9.1 / Deterministic_Helper), and record the
 *      baseline, applied change, post-change profile (or null), the previously
 *      affected channels, the per-channel report, and the classification
 *      TOGETHER for traceability (Req 7.7).
 *
 * @param profiler           the injected Noise_Profiler that re-runs the fixed
 *                           Noise_Measurement_Sequence (the only I/O seam here).
 * @param stressState        the SAME stress state the baseline was measured under
 *                           (re-entered verbatim, Req 7.1).
 * @param baseline           the Baseline_Noise_Profile reference (Req 7.7).
 * @param waitMs             the SAME Wait_Interval used for the baseline (Req 7.1).
 * @param appliedChange      the Software_Change whose effect is being verified.
 * @param previouslyAffected the WiFi channels flagged during desense detection.
 */
export function verify(
  profiler: NoiseProfiler,
  stressState: StressState,
  baseline: NoiseProfile,
  waitMs: number,
  appliedChange: SoftwareChange,
  previouslyAffected: WifiChannel[],
): VerificationResult {
  // 1) Re-enter the SAME stress state with the SAME Wait_Interval (Req 7.1).
  const outcome = profiler.measure(stressState, waitMs);

  // 2) Only a fully-parsed PROFILE is usable for verification. A measurement
  //    failure, parse error, or validation error all mean we have no usable
  //    post-change per-channel profile, so post = null => UNVERIFIED (Req 7.6).
  const post: NoiseProfile | null =
    outcome.kind === "PROFILE" ? outcome.profile : null;

  // 3) Build the per-channel report over channels present in BOTH profiles.
  //    When post is null we report no per-channel rows (Req 7.2, 7.6).
  const affectedSet = new Set<WifiChannel>(previouslyAffected);
  const perChannel: ChannelVerification[] =
    post === null ? [] : buildPerChannel(baseline, post, affectedSet);

  // 4) Classify via the single-sourced helper delegation (task 9.1, Req 7.3-7.6).
  const classification: VerificationClass = classify(
    baseline,
    post,
    previouslyAffected,
  );

  // Record everything together for traceability (Req 7.7).
  return {
    baselineProfile: baseline,
    appliedChange,
    postChangeProfile: post,
    // Defensive copy so the result's record is not mutated by later callers.
    previouslyAffected: [...previouslyAffected],
    perChannel,
    classification,
  };
}

/**
 * Build one ChannelVerification per channel present in BOTH the baseline and the
 * post-change profile (Req 7.2). `signedDifferenceDb` is `baselineDbm - newDbm`
 * (baseline MINUS new) - note this is the OPPOSITE sign convention from desense
 * detection's stressed-minus-baseline, by design for the verification report.
 */
function buildPerChannel(
  baseline: NoiseProfile,
  post: NoiseProfile,
  affectedSet: ReadonlySet<WifiChannel>,
): ChannelVerification[] {
  // Index the new readings by channel for O(1) intersection lookup.
  const newByChannel = new Map<WifiChannel, number>();
  for (const reading of post.channelReadings) {
    newByChannel.set(reading.channel, reading.dbm);
  }

  const perChannel: ChannelVerification[] = [];
  for (const baseReading of baseline.channelReadings) {
    const newDbm = newByChannel.get(baseReading.channel);
    if (newDbm === undefined) {
      // Channel not present in the new profile: not in BOTH, so skip (Req 7.2).
      continue;
    }
    const baselineDbm = baseReading.dbm;
    perChannel.push({
      channel: baseReading.channel,
      baselineDbm,
      newDbm,
      // baseline MINUS new for the verification report (Req 7.2).
      signedDifferenceDb: baselineDbm - newDbm,
      wasPreviouslyAffected: affectedSet.has(baseReading.channel),
    });
  }
  return perChannel;
}
