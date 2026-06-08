// RF Noise Stress Agent - Source_Identifier (Req 5).
//
// The Source_Identifier determines the likely noise source using one of two
// mutually exclusive strategies (design.md "Source Identification Strategies"):
//   1. Clock_Tree harmonic analysis (Req 5.1) - pure, cheap frequency matching.
//   2. Subsystem isolation (Req 5.2-5.3, 5.7, 5.8) - drives the DUT.
//
// This file is built incrementally across tasks 7.1-7.4. Each piece is an
// independently exported function so later subtasks can be appended without
// touching what is already here:
//   - 7.1 (this task): harmonicCandidates / clock-tree harmonic matching (Req 5.1)
//   - 7.2: per-channel isolation candidacy
//   - 7.3: candidate ranking by max per-channel margin
//   - 7.4: the isolation driver `identify(...)`
//
// ----------------------------------------------------------------------------
// Task 7.1 - Clock-tree harmonic matching (Req 5.1; design Strategy 1; Property 24)
// ----------------------------------------------------------------------------
//
// CHANNEL / FREQUENCY INPUT CHOICE (documented per task 7.1):
// Req 5.1 talks about the "center frequency of any affected channel", but a
// WifiChannel in the data model is a bare channel *identifier* (a number like 1,
// 6, 36, 149), NOT a frequency. To compare a clock domain's fundamental/harmonic
// (in Hz) against a channel we need that channel's CENTER FREQUENCY in Hz.
//
// We deliberately split that into two pieces so the +/-1% boundary arithmetic -
// the deterministic unit Property 24 (task 7.5) exercises - is isolated and takes
// frequencies directly, with no channel-number lookup baked into the math:
//   * `harmonicCandidates(tree, affectedCenterFreqsHz)` is the pure boundary-math
//     core. It takes the affected channels' center frequencies in Hz, so a
//     property test can straddle the +/-1% edge with raw numbers and assert the
//     match decision without constructing a WiFi-band table.
//   * `wifiChannelCenterHz(channel)` is a separate, deterministic channel->Hz
//     mapping helper for the standard 2.4 GHz (ch 1-14) and 5 GHz channels. The
//     isolation driver / Agent (task 7.4) uses it to turn the affected
//     `WifiChannel[]` (from desense detection) into the center frequencies this
//     core consumes. `affectedCenterFreqsHz(channels)` is the convenience bridge.
//
// DEFERRED SubsystemCandidate FIELDS (documented per task 7.1):
// A full `SubsystemCandidate` needs a measured `supportingProfile`, a numeric
// `marginDb`, and the resolved `Subsystem` object (with its extracted commands).
// None of those are available from harmonic math alone - they come from the
// confirmed Subsystem_Stress_Library and from measurement, which the isolation
// driver (task 7.4) owns. A `ClockDomain` only carries a `subsystemId`. So this
// task returns a deterministic `HarmonicMatch[]` describing WHICH subsystem id
// matched and the exact harmonic/channel that triggered it; task 7.4 resolves
// each `subsystemId` against the confirmed library and builds the
// `SubsystemCandidate` with `matchedBy: "CLOCK_TREE"`, filling the measurement
// fields. Keeping this function pure (no profiles, no library) is what makes the
// matching math exhaustively property-testable.

import type { ClockDomain, ClockTree, WifiChannel } from "./types.js";

/**
 * The fixed tolerance for a harmonic-to-channel-center match: a frequency is a
 * match when it lies within 1% of the channel center frequency (Req 5.1).
 */
export const HARMONIC_MATCH_TOLERANCE = 0.01;

/**
 * Highest harmonic order considered, inclusive: up to and including the 5th
 * harmonic (Req 5.1). The fundamental is harmonic order 1.
 */
export const MAX_MATCHED_HARMONIC_ORDER = 5;

/**
 * A deterministic record of one clock-domain frequency matching one affected
 * channel's center frequency within +/-1% (Req 5.1). Carries the subsystem id to
 * flag plus the exact harmonic/channel that triggered the match, so the
 * isolation driver (task 7.4) can resolve the subsystem against the confirmed
 * library and assemble a `SubsystemCandidate` with `matchedBy: "CLOCK_TREE"`.
 */
export interface HarmonicMatch {
  /** The clock domain's owning subsystem id, flagged as a candidate source. */
  subsystemId: string;
  /** The clock domain name whose frequency produced the match. */
  domainName: string;
  /** The domain fundamental frequency in Hz. */
  fundamentalHz: number;
  /** The harmonic order n (1 = fundamental) that matched; 1 <= n <= 5. */
  harmonicOrder: number;
  /** The matching frequency in Hz, i.e. `fundamentalHz * harmonicOrder`. */
  harmonicHz: number;
  /** The affected channel center frequency (Hz) this harmonic matched. */
  matchedCenterHz: number;
}

/**
 * True iff `freqHz` lies within 1% of `centerHz` (Req 5.1):
 * `abs(freqHz - centerHz) <= 0.01 * centerHz`.
 *
 * Pure and total. `centerHz` is expected to be a positive WiFi center
 * frequency; the comparison uses its magnitude so a zero/negative center simply
 * yields a zero tolerance window.
 */
export function isWithinOnePercent(freqHz: number, centerHz: number): boolean {
  return Math.abs(freqHz - centerHz) <= HARMONIC_MATCH_TOLERANCE * Math.abs(centerHz);
}

/**
 * The fundamental and harmonics of a clock domain, up to and including the 5th
 * harmonic (Req 5.1): `fundamentalHz * n` for n = 1..5. The requirement caps the
 * match at the 5th harmonic; `domain.maxHarmonicOrder` is >= 5 by the data model,
 * so iteration is clamped to the 5th regardless (and never below the fundamental).
 *
 * Pure and total.
 */
export function domainHarmonicsHz(domain: ClockDomain): number[] {
  const upper = Math.min(MAX_MATCHED_HARMONIC_ORDER, Math.max(1, domain.maxHarmonicOrder));
  const harmonics: number[] = [];
  for (let n = 1; n <= upper; n++) {
    harmonics.push(domain.fundamentalHz * n);
  }
  return harmonics;
}

/**
 * Clock-tree harmonic matching (Req 5.1; design Strategy 1; Design Property 24).
 *
 * For each `ClockDomain` in the tree, compute its fundamental and harmonics up to
 * and including the 5th (`fundamentalHz * n`, n = 1..5) and flag the domain's
 * subsystem when ANY of those frequencies lies within 1% of the center frequency
 * of ANY affected channel (`abs(freq - centerHz) <= 0.01 * centerHz`).
 *
 * Takes the affected channels' CENTER FREQUENCIES in Hz directly (see the
 * channel/frequency input note at the top of this file): this keeps the +/-1%
 * boundary arithmetic the deterministic unit under test, independent of any
 * channel-number lookup table.
 *
 * Returns one `HarmonicMatch` per flagged subsystem, in clock-tree domain order,
 * deduplicated by `subsystemId` (the first domain/harmonic/channel that triggers
 * a given subsystem wins). A subsystem is "flagged" - listed at most once -
 * matching the Req 5.1 candidate semantics. Returns an empty array when there are
 * no affected channels or no frequency falls within tolerance.
 *
 * Pure and total: no device or Kiro I/O, no library access; never throws.
 */
export function harmonicCandidates(
  tree: ClockTree,
  affectedCenterFreqsHz: number[],
): HarmonicMatch[] {
  const matches: HarmonicMatch[] = [];
  const flagged = new Set<string>();

  for (const domain of tree.domains) {
    if (flagged.has(domain.subsystemId)) {
      continue; // subsystem already flagged; flag each subsystem at most once
    }

    const harmonics = domainHarmonicsHz(domain);
    let matched: HarmonicMatch | null = null;

    // Scan harmonics low-to-high then channels in given order; take the first hit
    // so the recorded harmonic/channel detail is deterministic.
    outer: for (let i = 0; i < harmonics.length; i++) {
      const harmonicHz = harmonics[i]!;
      for (const centerHz of affectedCenterFreqsHz) {
        if (isWithinOnePercent(harmonicHz, centerHz)) {
          matched = {
            subsystemId: domain.subsystemId,
            domainName: domain.name,
            fundamentalHz: domain.fundamentalHz,
            harmonicOrder: i + 1,
            harmonicHz,
            matchedCenterHz: centerHz,
          };
          break outer;
        }
      }
    }

    if (matched) {
      matches.push(matched);
      flagged.add(domain.subsystemId);
    }
  }

  return matches;
}

/**
 * Deterministic WiFi channel -> center frequency (Hz) mapping for the standard
 * 2.4 GHz and 5 GHz channels. Separated from the boundary math (see the
 * channel/frequency input note at the top of this file) so the isolation
 * driver / Agent (task 7.4) can turn the affected `WifiChannel[]` produced by
 * desense detection into the center frequencies `harmonicCandidates` consumes.
 *
 * Mapping (standard 20 MHz channel centers):
 *   - 2.4 GHz: channels 1-13 -> 2412 + (ch - 1) * 5 MHz; channel 14 -> 2484 MHz.
 *   - 5 GHz:   channels 1-196 -> 5000 + ch * 5 MHz (e.g. ch 36 -> 5180 MHz,
 *              ch 149 -> 5745 MHz). The 2.4 GHz table takes precedence for the
 *              overlapping low channel numbers (1-14).
 *
 * Returns the center frequency in Hz, or `null` for an unrecognized channel.
 * Pure and total.
 */
export function wifiChannelCenterHz(channel: WifiChannel): number | null {
  const MHZ = 1_000_000;

  // 2.4 GHz band (precedence over 5 GHz for the overlapping 1-14 range).
  if (channel >= 1 && channel <= 13) {
    return (2412 + (channel - 1) * 5) * MHZ;
  }
  if (channel === 14) {
    return 2484 * MHZ;
  }

  // 5 GHz band: standard center = 5000 MHz + channel * 5 MHz.
  if (channel >= 32 && channel <= 196) {
    return (5000 + channel * 5) * MHZ;
  }

  return null;
}

/**
 * Convenience bridge: map a list of affected `WifiChannel`s to their center
 * frequencies in Hz via `wifiChannelCenterHz`, dropping any channel that has no
 * known center frequency. Lets task 7.4 feed `harmonicCandidates` directly from
 * the affected channels surfaced by desense detection.
 *
 * Pure and total.
 */
export function affectedCenterFreqsHz(channels: WifiChannel[]): number[] {
  const freqs: number[] = [];
  for (const channel of channels) {
    const centerHz = wifiChannelCenterHz(channel);
    if (centerHz !== null) {
      freqs.push(centerHz);
    }
  }
  return freqs;
}

// ----------------------------------------------------------------------------
// Task 7.2 - Per-channel isolation candidacy (Req 5.3, 5.5; design Strategy 2;
//            Design Property 25 surface)
// ----------------------------------------------------------------------------
//
// This is the second Source_Identifier strategy: "Subsystem isolation"
// (design.md "Source Identification Strategies"). When a subsystem is stressed
// in isolation, its measured per-channel Noise_Profile is compared against the
// Baseline_Noise_Profile channel by channel; the subsystem is a candidate noise
// source when its dBm exceeds the baseline by at least 3 dB on one or more WiFi
// channels (Req 5.3), and when no subsystem meets that threshold on any channel
// the candidate set is empty so "no source isolated" can be reported (Req 5.5).
//
// REUSE, DO NOT RECOMPUTE (per task 7.2): the per-channel margin math lives in
// the Deterministic_Helper's `affectedChannels(baseline, profile, marginDb)`,
// which iterates channels present in BOTH profiles in baseline order, computes
// `marginDb = profileDbm - baselineDbm`, and returns the channels meeting the
// threshold as `ChannelMargin[]`. This task threads that single source of truth
// with the fixed 3 dB margin rather than re-deriving the subtraction here, so
// the threshold arithmetic stays exhaustively property-tested in one place
// (Property 25, task 7.6) and isolation candidacy cannot drift from it.
//
// SINGLE-SOURCED THRESHOLD: `ISOLATION_MARGIN_DB` is exported so the isolation
// driver (task 7.4) and any ranking/report code consume the same 3 dB constant
// the candidacy test uses. Req 5.3 (candidacy) and Req 5.5 (the empty-set "no
// source isolated" case) are two sides of the same threshold, so they share it.
//
// The property TEST for this surface is task 7.6 - NOT written here.

import { affectedChannels as helperAffectedChannels } from "./deterministicHelper.js";
import type { ChannelMargin, NoiseProfile } from "./types.js";

/**
 * The fixed per-channel isolation candidacy threshold in dB (Req 5.3, 5.5).
 *
 * A subsystem stressed in isolation is a candidate noise source when its
 * measured dBm exceeds the Baseline_Noise_Profile dBm by at least this many dB
 * on one or more WiFi channels ("higher / less negative dBm = more noise" per
 * the data model). Single-sourced here so the candidacy test, the isolation
 * driver (task 7.4), and ranking all reference the same value.
 */
export const ISOLATION_MARGIN_DB = 3;

/**
 * Per-channel isolation candidacy: the channels on which an isolated subsystem's
 * measured Noise_Profile exceeds the baseline by at least the 3 dB isolation
 * margin (Req 5.3; design Strategy 2; Design Property 25 surface).
 *
 * Delegates the per-channel margin computation to the Deterministic_Helper's
 * `affectedChannels` with `ISOLATION_MARGIN_DB` (3) so the subtraction and
 * threshold comparison are not duplicated here. The helper compares only
 * channels present in BOTH profiles, iterates them in baseline order, and
 * returns one `ChannelMargin` (`{ channel, marginDb }`) per qualifying channel
 * where `marginDb = subsystemDbm - baselineDbm >= 3`.
 *
 * Returns an empty array when the subsystem does not exceed the baseline by the
 * margin on any shared channel (the Req 5.5 "no source isolated" basis).
 *
 * Pure and total: no device or Kiro I/O; never throws.
 */
export function isolationAffectedChannels(
  baseline: NoiseProfile,
  subsystemProfile: NoiseProfile,
): ChannelMargin[] {
  return helperAffectedChannels(baseline, subsystemProfile, ISOLATION_MARGIN_DB);
}

/**
 * Predicate: is an isolated subsystem a candidate noise source? (Req 5.3, 5.5)
 *
 * True exactly when the subsystem's measured Noise_Profile exceeds the baseline
 * by at least the 3 dB isolation margin on ONE OR MORE WiFi channels - i.e. when
 * `isolationAffectedChannels(baseline, subsystemProfile)` is non-empty. False
 * (not a candidate) when no shared channel meets the threshold, which is the
 * condition under which the isolation driver reports "no source isolated"
 * (Req 5.5).
 *
 * Pure and total: no device or Kiro I/O; never throws.
 */
export function isIsolationCandidate(
  baseline: NoiseProfile,
  subsystemProfile: NoiseProfile,
): boolean {
  return isolationAffectedChannels(baseline, subsystemProfile).length > 0;
}

// ----------------------------------------------------------------------------
// Task 7.3 - Candidate ranking by maximum per-channel margin (Req 5.4;
//            design "Source_Identifier" ranking; Design Property 27 surface)
// ----------------------------------------------------------------------------
//
// Req 5.4: when source identification finds at least one candidate noise source,
// the Source_Identifier reports all candidates "ranked in descending order of
// their margin, defined as the maximum per-channel amount in dB by which the
// candidate's Noise_Profile signed dBm value exceeds the Baseline_Noise_Profile
// signed dBm value, breaking ties deterministically by the order in which the
// Subsystems appear in the Subsystem_Stress_Library".
//
// REUSE, DO NOT REIMPLEMENT (per task 7.3): the descending-margin sort with the
// stable, library-order tie-break already lives in the Deterministic_Helper's
// `rankByMargin(candidates)` - the single property-tested surface for Property 27
// (test is task 7.8, NOT written here). This function is a thin, intention-naming
// wrapper that threads candidates through the helper rather than re-deriving the
// sort, so the ordering math cannot drift from the helper's.
//
// TIE-BREAK CONTRACT (library order): `rankByMargin` breaks margin ties by the
// candidates' EXISTING array position via a stable, index-based sort and does not
// mutate the input. It therefore yields Subsystem_Stress_Library order on ties
// ONLY when the caller passes `candidates` already in library order. The isolation
// driver (task 7.4) builds the candidate list by iterating the confirmed
// `SubsystemStressLibrary.entries` (which are stored in extracted/library order),
// so that precondition holds by construction; this function documents and relies
// on it rather than re-sorting by any subsystem identifier.
//
// SCOPE (per task 7.3): ranking only, over already-built `SubsystemCandidate`s.
// Each candidate already carries its `marginDb` (max per-channel margin), its
// `affectedChannels`, and its `supportingProfile` - those are attached when the
// candidate is constructed during isolation/harmonic resolution, which is the
// isolation driver's job (task 7.4). This function neither measures nor attaches
// them; it consumes whatever the caller built and returns the ranked ordering.

import { rankByMargin } from "./deterministicHelper.js";
import type { SubsystemCandidate } from "./types.js";

/**
 * Rank candidate noise sources for reporting (Req 5.4; Design Property 27 surface).
 *
 * Orders `candidates` in DESCENDING order of `candidate.marginDb` (each
 * candidate's maximum per-channel amount in dB by which its Noise_Profile
 * exceeds the Baseline_Noise_Profile), breaking ties by `Subsystem_Stress_Library`
 * order. Delegates entirely to the Deterministic_Helper's `rankByMargin`, whose
 * stable index-based tie-break preserves the input order on equal margins - so
 * the library-order tie-break is realized by the caller passing `candidates`
 * already in library order (see the TIE-BREAK CONTRACT note above).
 *
 * Does not mutate the input array; returns a new, reordered array. Pure and
 * total: no device or Kiro I/O, no measurement, no library access; never throws.
 */
export function rankCandidates(
  candidates: SubsystemCandidate[],
): SubsystemCandidate[] {
  return rankByMargin(candidates);
}

// ----------------------------------------------------------------------------
// Task 7.4 - The isolation driver `identify(...)` (Req 5.2, 5.5, 5.6, 5.7, 5.8;
//            design "Source Identification Strategies"; Design Properties 26, 28)
// ----------------------------------------------------------------------------
//
// `identify` is the one entry point that runs a full source-identification pass.
// It picks ONE of the two mutually exclusive strategies by whether a Clock_Tree
// is supplied (design.md "Source Identification Strategies"):
//
//   * Clock_Tree provided  -> harmonic strategy (pure; Req 5.1). Resolves each
//     `HarmonicMatch.subsystemId` (from task 7.1's `harmonicCandidates`) against
//     the confirmed library to build `SubsystemCandidate`s with
//     `matchedBy: "CLOCK_TREE"`. The harmonic core is pure (no per-subsystem
//     measurement), so this driver is where the deferred candidate fields
//     (subsystem object, affected channels, supporting profile) are filled in.
//
//   * No Clock_Tree        -> isolation strategy (drives the DUT; Req 5.2, 5.3,
//     5.5-5.8). Loads from the CONFIRMED extracted library every entry that has a
//     stress command, EXCLUDING the idle/baseline entry, and isolates each one
//     GENERICALLY by its extracted command shape (the `sequenceBased` flag, never
//     a hardcoded subsystem name).
//
// COLLABORATOR INJECTION (testability): the driver never touches a raw process or
// even the ADB_Executor's class shape directly. It takes, via `IdentifyOptions`:
//   - `profiler: NoiseProfiler` - the single measurement seam; one per-channel
//     Noise_Profile per isolated subsystem comes from `profiler.measure(...)`,
//     which itself runs the fixed iwpriv sequence through its injected ADB seam.
//   - `stressRunner: StressCommandRunner` - a minimal `{ run(cmd, timeoutMs) }`
//     interface (the `ADB_Executor` satisfies it structurally) used to deliver
//     each subsystem's extracted `startCommands` / `stopCommand` over ADB. We use
//     the returned `AdbResult.outcome` / `deviceExitStatus` to distinguish a
//     non-zero exit while the DUT stays reachable (NOT_STRESSED, continue; Req 5.7)
//     from a TRANSPORT_ERROR (unreachable, HALT; Req 5.6).
//   - `dwell` - an injected synchronous wait hook used to hold the subsystem under
//     stress for `stressDurationSec` before measuring. Defaults to a no-op so
//     unit/property tests do not actually sleep, mirroring the Noise_Profiler's
//     injected wait hook.
// Because both the stress transport and the measurement are injected, the whole
// pass (including the HALT/skip/no-source edges - Properties 26, 28) is exercised
// with synthetic results and never spawns a process.

import type {
  AdbResult,
  NotEvaluatedSubsystem,
  StressState,
  Subsystem,
  SubsystemStressLibrary,
} from "./types.js";
import type { NoiseProfiler } from "./noiseProfiler.js";

/**
 * The discriminated outcome of one source-identification pass (Req 5.4-5.7;
 * design `SourceIdentificationResult`). Mirrors the design interface: ranked
 * candidates, the NOT_STRESSED skips, the subsystem under test when the DUT was
 * lost mid-isolation, and the no-source flag.
 */
export interface SourceIdentificationResult {
  /** Candidate noise sources, ranked desc by max per-channel margin (Req 5.4). */
  candidates: SubsystemCandidate[];
  /** Subsystems skipped because their stress command failed while reachable (Req 5.7). */
  notEvaluated: NotEvaluatedSubsystem[];
  /** The subsystem under test when the DUT became unreachable, if any (Req 5.6). */
  haltedAt?: Subsystem;
  /** True when no subsystem met the 3 dB threshold on any channel (Req 5.5). */
  noSourceFound: boolean;
}

/**
 * Minimal transport seam for delivering a subsystem's extracted stress commands
 * over ADB. The `ADB_Executor` satisfies this structurally (`run` returns the
 * uniform `AdbResult`); injecting the narrow interface keeps `identify` testable
 * with a synthetic runner and free of the executor's concrete shape.
 */
export interface StressCommandRunner {
  run(onDeviceCommand: string, timeoutMs: number): AdbResult;
}

/**
 * Collaborators and tunables for `identify`. The measurement and stress
 * transports are injected (see the collaborator-injection note above) so the
 * driver is exercised end-to-end with synthetic results.
 */
export interface IdentifyOptions {
  /** Measurement seam: one per-channel Noise_Profile per isolated subsystem. */
  profiler: NoiseProfiler;
  /** Transport seam for the subsystem `startCommands` / `stopCommand` (ADB_Executor). */
  stressRunner: StressCommandRunner;
  /**
   * How long to hold a subsystem under stress before measuring, seconds.
   * Default 30, valid range [1, 3600] inclusive (Req 5.2). Threaded to `dwell`.
   */
  stressDurationSec?: number;
  /**
   * Injected synchronous dwell hook (ms) used to hold the stress for
   * `stressDurationSec`. Defaults to a no-op so tests do not sleep; production
   * supplies a blocking sleep (the same shape as the Noise_Profiler wait hook).
   */
  dwell?: (ms: number) => void;
  /** Per-stress-command ADB timeout, ms. Default {@link DEFAULT_STRESS_COMMAND_TIMEOUT_MS}. */
  stressCommandTimeoutMs?: number;
  /** Wait_Interval (ms) for each isolation measurement; defaults to the profiler default. */
  measureWaitMs?: number;
  /**
   * Clock-tree strategy input (Req 5.1): the channels flagged during desense
   * detection (measured noise exceeds baseline by >= 3 dB). Used to compute the
   * affected channels' center frequencies the harmonic core keys off. Provide
   * this when only the baseline profile is available for the clock-tree path.
   */
  affectedChannels?: WifiChannel[];
  /**
   * Clock-tree strategy input (Req 5.1): the measured (stressed) per-channel
   * profile that flagged desense. When supplied, the affected channels and their
   * per-channel margins are computed from `baseline` vs this profile (>= 3 dB),
   * and it becomes the candidates' supporting profile. Takes precedence over
   * `affectedChannels`.
   */
  measuredProfile?: NoiseProfile;
}

/** Default configurable isolation stress duration, seconds (Req 5.2). */
export const DEFAULT_STRESS_DURATION_SEC = 30;

/** Inclusive bounds for the configurable isolation stress duration (Req 5.2). */
export const MIN_STRESS_DURATION_SEC = 1;
export const MAX_STRESS_DURATION_SEC = 3600;

/** Default per-stress-command ADB timeout (ms) for dtest start/stop/sequence commands. */
export const DEFAULT_STRESS_COMMAND_TIMEOUT_MS = 300_000;

/** How a single stress command resolved, for the Req 5.6 / 5.7 fork. */
type StressOutcome = "STRESSED" | "NOT_STRESSED" | "UNREACHABLE";

/**
 * Classify one stress-command `AdbResult` against the Req 5.6 / 5.7 fork:
 *   - TRANSPORT_ERROR              -> UNREACHABLE  (DUT lost; HALT, Req 5.6)
 *   - COMPLETED, deviceExit === 0  -> STRESSED     (placed under stress)
 *   - otherwise (non-zero exit while reachable, or TIMED_OUT) -> NOT_STRESSED
 *     (failed to place under stress while reachable; skip + continue, Req 5.7)
 */
function classifyStress(result: AdbResult): StressOutcome {
  if (result.outcome === "TRANSPORT_ERROR") {
    return "UNREACHABLE";
  }
  if (result.outcome === "COMPLETED" && result.deviceExitStatus === 0) {
    return "STRESSED";
  }
  return "NOT_STRESSED";
}

/**
 * A measurement failure "indicates unreachability" (Req 5.6) when the
 * Noise_Profiler's MEASURE_FAILED reason reflects an ADB transport error. The
 * Noise_Profiler funnels a TRANSPORT_ERROR step into a reason containing
 * "transport error" (see `noiseProfiler.describeFailure`); any other measurement
 * failure (non-zero exit / timeout while reachable) is treated as a reachable
 * failure to evaluate (NOT_STRESSED), not a halt.
 */
function measureFailureIsUnreachable(reason: string): boolean {
  return /transport error/i.test(reason);
}

/**
 * Run a source-identification pass (Req 5; design "Source Identification
 * Strategies"). Selects the harmonic strategy when `clockTree` is provided,
 * otherwise the isolation strategy over the CONFIRMED extracted library.
 *
 * Precondition (Req 1.12, 5.2): `confirmedLibrary.confirmationStatus` must be
 * CONFIRMED. The Agent enforces the user-confirmation gate (task 12.2); this
 * driver adds a minimal guard so it can never drive the DUT off an unconfirmed
 * or example library.
 *
 * Returns a `SourceIdentificationResult`: ranked candidates (Req 5.4), the
 * NOT_STRESSED skips (Req 5.7), `haltedAt` set to the subsystem under test when
 * the DUT is lost mid-isolation while all prior profiles/candidates are
 * preserved (Req 5.6), and `noSourceFound` when nothing met the 3 dB threshold
 * (Req 5.5).
 */
export function identify(
  baseline: NoiseProfile,
  clockTree: ClockTree | null,
  confirmedLibrary: SubsystemStressLibrary,
  options: IdentifyOptions,
): SourceIdentificationResult {
  // Precondition guard (Req 1.12, 5.2): isolation must use only the confirmed
  // library. Minimal guard; the Agent owns the full user-confirmation gate.
  if (confirmedLibrary.confirmationStatus !== "CONFIRMED") {
    throw new Error(
      "Source identification requires a CONFIRMED Subsystem_Stress_Library; " +
        `got confirmationStatus="${confirmedLibrary.confirmationStatus}"`,
    );
  }

  // Validate the configurable stress duration before any device interaction
  // (Req 5.2), mirroring the Noise_Profiler's pre-flight wait-interval check.
  const stressDurationSec = options.stressDurationSec ?? DEFAULT_STRESS_DURATION_SEC;
  if (
    !Number.isFinite(stressDurationSec) ||
    stressDurationSec < MIN_STRESS_DURATION_SEC ||
    stressDurationSec > MAX_STRESS_DURATION_SEC
  ) {
    throw new Error(
      `stressDurationSec ${String(stressDurationSec)} is outside the allowed ` +
        `range [${MIN_STRESS_DURATION_SEC}, ${MAX_STRESS_DURATION_SEC}] seconds`,
    );
  }

  // Strategy 1: Clock_Tree harmonic analysis (pure; Req 5.1). No DUT interaction.
  if (clockTree !== null) {
    return identifyByClockTree(baseline, clockTree, confirmedLibrary, options);
  }

  // Strategy 2: Subsystem isolation over the confirmed library (Req 5.2-5.8).
  return identifyByIsolation(baseline, confirmedLibrary, options, stressDurationSec);
}

/**
 * Clock-tree harmonic strategy (Req 5.1). Computes the affected channels' center
 * frequencies, runs the pure `harmonicCandidates` matcher, then resolves each
 * matched `subsystemId` against the confirmed library to build the deferred
 * `SubsystemCandidate`s with `matchedBy: "CLOCK_TREE"`.
 *
 * Affected channels / margins / supporting profile come from `options`:
 *   - `measuredProfile` supplied: affected channels = `baseline` vs measured at
 *     the >= 3 dB threshold (Req 5.1), with their per-channel margins; the
 *     measured profile is the supporting profile.
 *   - otherwise: keys off `affectedChannels` (the channels flagged during desense
 *     detection passed in via options), with margin 0 and the baseline as the
 *     supporting profile, since no per-subsystem measurement exists here.
 */
function identifyByClockTree(
  baseline: NoiseProfile,
  clockTree: ClockTree,
  confirmedLibrary: SubsystemStressLibrary,
  options: IdentifyOptions,
): SourceIdentificationResult {
  // Resolve affected channels + their per-channel margins + supporting profile.
  let affectedMargins: ChannelMargin[];
  let supportingProfile: NoiseProfile;
  if (options.measuredProfile !== undefined) {
    affectedMargins = isolationAffectedChannels(baseline, options.measuredProfile);
    supportingProfile = options.measuredProfile;
  } else {
    affectedMargins = (options.affectedChannels ?? []).map((channel) => ({
      channel,
      marginDb: 0,
    }));
    supportingProfile = baseline;
  }

  const affectedFreqsHz = affectedCenterFreqsHz(affectedMargins.map((m) => m.channel));
  const matches = harmonicCandidates(clockTree, affectedFreqsHz);

  // A candidate's margin is the maximum per-channel affected margin (0 when only
  // the affected channel list is known); the same value across clock-tree
  // candidates, so ranking falls back to library order (Req 5.4).
  const candidateMarginDb = affectedMargins.reduce(
    (mx, m) => Math.max(mx, m.marginDb),
    0,
  );

  // Index the confirmed library entries by id to resolve each match.
  const entriesById = new Map<string, Subsystem>();
  for (const entry of confirmedLibrary.entries) {
    entriesById.set(entry.id, entry);
  }

  const candidates: SubsystemCandidate[] = [];
  for (const match of matches) {
    const subsystem = entriesById.get(match.subsystemId);
    if (subsystem === undefined) {
      continue; // matched domain has no entry in the confirmed library; skip
    }
    candidates.push({
      subsystem,
      marginDb: candidateMarginDb,
      affectedChannels: affectedMargins,
      supportingProfile,
      matchedBy: "CLOCK_TREE",
    });
  }

  const ranked = rankCandidates(candidates);
  return { candidates: ranked, notEvaluated: [], noSourceFound: ranked.length === 0 };
}

/**
 * Subsystem isolation strategy (Req 5.2, 5.3, 5.5-5.8). Loads every confirmed
 * library entry that has a stress command (excluding the idle/baseline entry)
 * and isolates each GENERICALLY by its extracted command shape, selected by the
 * `sequenceBased` flag (never a hardcoded subsystem name).
 */
function identifyByIsolation(
  baseline: NoiseProfile,
  confirmedLibrary: SubsystemStressLibrary,
  options: IdentifyOptions,
  stressDurationSec: number,
): SourceIdentificationResult {
  const { profiler, stressRunner } = options;
  const dwell = options.dwell ?? ((_ms: number): void => {});
  const stressCommandTimeoutMs =
    options.stressCommandTimeoutMs ?? DEFAULT_STRESS_COMMAND_TIMEOUT_MS;
  const dwellMs = stressDurationSec * 1000;

  // (Req 5.2) Load every entry that HAS a stress command, EXCLUDING the idle
  // baseline entry. Library order is preserved so the candidate list is built in
  // library order and the ranking tie-break (Req 5.4) holds by construction.
  const loaded = confirmedLibrary.entries.filter(
    (entry) => !entry.isBaseline && entry.startCommands.length > 0,
  );

  const candidates: SubsystemCandidate[] = [];
  const notEvaluated: NotEvaluatedSubsystem[] = [];

  for (const subsystem of loaded) {
    const stressState: StressState = {
      planId: "",
      completedActionIds: [],
      label: subsystem.id,
    };

    // --- Place the subsystem under stress by its extracted shape ---------------
    // Run the extracted startCommands in order. For a start/stop subsystem this is
    // the single start command; for a sequence-based subsystem this is the full
    // multi-command setup-and-play sequence (selected by the flag, Req 5.8).
    let stressDisposition: StressOutcome = "STRESSED";
    for (const command of subsystem.startCommands) {
      const result = stressRunner.run(command, stressCommandTimeoutMs);
      const outcome = classifyStress(result);
      if (outcome === "UNREACHABLE") {
        // (Req 5.6) DUT lost while stressing: HALT, name the subsystem under test,
        // preserve all candidates/profiles gathered before the failure.
        return {
          candidates: rankCandidates(candidates),
          notEvaluated,
          haltedAt: subsystem,
          noSourceFound: candidates.length === 0,
        };
      }
      if (outcome === "NOT_STRESSED") {
        stressDisposition = "NOT_STRESSED";
        break;
      }
    }

    if (stressDisposition === "NOT_STRESSED") {
      // (Req 5.7) Stress command failed while the DUT stayed reachable: record as
      // NOT_STRESSED and continue with the remaining subsystems.
      notEvaluated.push({ subsystem, status: "NOT_STRESSED" });
      continue;
    }

    // Hold the subsystem under stress for the configured duration, then measure a
    // per-channel Noise_Profile during the stressed run (Req 5.2, 5.8).
    dwell(dwellMs);
    const measurement = profiler.measure(stressState, options.measureWaitMs);

    // Run the extracted teardown for start/stop subsystems (Req 5.2); sequence-
    // based subsystems have no stop argument and stop by completing / device-
    // specific teardown, so nothing is dispatched here (Req 5.8). The teardown
    // runs regardless of the measurement outcome (other than a halt below).
    let teardownUnreachable = false;
    if (!subsystem.sequenceBased && subsystem.stopCommand !== null) {
      const stopResult = stressRunner.run(subsystem.stopCommand, stressCommandTimeoutMs);
      if (classifyStress(stopResult) === "UNREACHABLE") {
        teardownUnreachable = true;
      }
    }

    // --- Interpret the measurement --------------------------------------------
    if (measurement.kind === "VALIDATION_ERROR") {
      // An out-of-range Wait_Interval is a configuration error that ran no
      // command; this subsystem could not be evaluated. Record NOT_STRESSED and
      // continue rather than halting the whole pass.
      notEvaluated.push({ subsystem, status: "NOT_STRESSED" });
      continue;
    }

    if (measurement.kind === "MEASURE_FAILED") {
      if (measureFailureIsUnreachable(measurement.reason)) {
        // (Req 5.6) Lost the DUT mid-measurement: HALT, preserve prior results.
        return {
          candidates: rankCandidates(candidates),
          notEvaluated,
          haltedAt: subsystem,
          noSourceFound: candidates.length === 0,
        };
      }
      // Reachable measurement failure: could not evaluate this subsystem; record
      // NOT_STRESSED and continue (Req 5.7 spirit - failed to evaluate while
      // reachable).
      notEvaluated.push({ subsystem, status: "NOT_STRESSED" });
      continue;
    }

    if (teardownUnreachable) {
      // (Req 5.6) DUT lost during teardown after a successful measurement: HALT
      // but preserve the profile/candidate just gathered for this subsystem if it
      // qualifies, then stop.
      const margins = isolationAffectedChannels(baseline, measurement.profile);
      if (margins.length > 0) {
        candidates.push(buildIsolationCandidate(subsystem, margins, measurement.profile));
      }
      return {
        candidates: rankCandidates(candidates),
        notEvaluated,
        haltedAt: subsystem,
        noSourceFound: candidates.length === 0,
      };
    }

    // PROFILE or PARSE_ERROR: a profile exists (PARSE_ERROR carries an empty
    // channel map, so it simply yields no affected channels). Compare per channel
    // against the baseline at the 3 dB isolation margin (Req 5.3).
    const margins = isolationAffectedChannels(baseline, measurement.profile);
    if (margins.length > 0) {
      candidates.push(buildIsolationCandidate(subsystem, margins, measurement.profile));
    }
  }

  // (Req 5.4) Rank candidates desc by max per-channel margin, ties by library
  // order (candidates were appended in library order). (Req 5.5) noSourceFound
  // when nothing met the threshold on any channel.
  const ranked = rankCandidates(candidates);
  return { candidates: ranked, notEvaluated, noSourceFound: ranked.length === 0 };
}

/**
 * Build an ISOLATION `SubsystemCandidate` from a subsystem's affected channels
 * (Req 5.3, 5.4): `marginDb` is the maximum per-channel margin, with the affected
 * channels and the measured profile attached as supporting evidence.
 */
function buildIsolationCandidate(
  subsystem: Subsystem,
  margins: ChannelMargin[],
  supportingProfile: NoiseProfile,
): SubsystemCandidate {
  const marginDb = margins.reduce((mx, m) => Math.max(mx, m.marginDb), -Infinity);
  return {
    subsystem,
    marginDb,
    affectedChannels: margins,
    supportingProfile,
    matchedBy: "ISOLATION",
  };
}
