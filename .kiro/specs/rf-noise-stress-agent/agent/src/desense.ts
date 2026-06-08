// RF Noise Stress Agent - per-channel desense detection (Req 4.14-4.16).
//
// Stage 4 of the workflow compares an idle Baseline_Noise_Profile against a
// stressed Noise_Profile channel by channel to decide whether stressing
// introduces extra noise (desense). The per-channel comparison math lives in
// the Deterministic_Helper; this module is a thin, pure, total assembler that
// reuses `diffPerChannel` rather than recomputing differences itself.
//
// Task 6.1 implements `detectDesense(baseline, stressed)`:
//   - perChannel: for each channel present in BOTH profiles, the
//     ChannelDifference (signedDifferenceDb = stressedDbm - baselineDbm;
//     affected = stressed dBm strictly greater than baseline dBm) (Req 4.14, 4.15).
//   - affectedChannels: the subset where affected === true (Req 4.15).
//   - desenseDetected: true iff affectedChannels is non-empty; otherwise the
//     caller reports "no desense" for that stress state (Req 4.16).
//
// See design.md "Per-channel desense detection" and Design Property 23 (the
// property TEST for this is task 6.2).

import type { DesenseReport, NoiseProfile } from "./types.js";
import { diffPerChannel } from "./deterministicHelper.js";

/**
 * Compare a baseline profile against a stressed profile per WiFi channel and
 * produce a DesenseReport (Req 4.14-4.16; Design Property 23).
 *
 * Reuses the Deterministic_Helper's `diffPerChannel`, which (for every channel
 * present in both profiles, in baseline order) computes
 * `signedDifferenceDb = stressedDbm - baselineDbm` and marks a channel
 * `affected` when the stressed dBm is strictly greater than the baseline dBm
 * (less negative = more noise). The affected channels are the subset of those
 * differences with `affected === true`, and desense is detected iff that subset
 * is non-empty.
 *
 * Pure and total: no device or Kiro I/O; never throws.
 */
export function detectDesense(
  baseline: NoiseProfile,
  stressed: NoiseProfile,
): DesenseReport {
  const perChannel = diffPerChannel(baseline, stressed);
  const affectedChannels = perChannel.filter((diff) => diff.affected);

  return {
    perChannel,
    affectedChannels,
    desenseDetected: affectedChannels.length > 0,
  };
}
