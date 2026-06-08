// RF Noise Stress Agent - Noise_Profiler (fixed measurement sequence + parsing).
//
// Runs the fixed Noise_Measurement_Sequence over the ADB transport and turns the
// `get_noise` output into a per-channel NoiseProfile via the Deterministic_Helper's
// `parseNoise`. All DUT interaction funnels through the injected ADB_Executor; the
// only pure logic here is sequencing, validation, and assembling the NoiseProfile.
// See design.md "Noise_Profiler".
//
// Task 5.1 implements `measure(stressState, waitMs=200)`:
//   - validate waitMs in [0, 60000] BEFORE any command; reject out-of-range and run
//     NOTHING (Req 4.10, 4.3);
//   - execute the fixed sequence, each step an `iwpriv wlan0 driver "..."` on-device
//     command with a 10s per-command timeout via ADB_Executor (Req 4.1):
//       set_noise 1 (start) -> wait waitMs -> get_noise (read) -> set_noise 0 (stop)
//   - if set_noise 1 fails, produce NO profile (Req 4.7);
//   - if get_noise fails, produce NO parsed value (Req 4.11);
//   - send set_noise 0 UNCONDITIONALLY on every path via a finally block (Req 4.8, 4.11);
//   - on get_noise success, parse via parseNoise into a per-channel NoiseProfile,
//     tagged with the stress-state label, the wait interval used, the retained raw
//     driver output, a sequence log, and measuredAt; zero channels => parse error
//     reported with raw output retained (Req 4.4, 4.5, 4.6, 4.9).
//
// The four-command ordering is deterministically observable (Properties 15/21,
// tasks 5.2/5.8) because the wait is an INJECTED hook: `measure` stays synchronous
// (matching the synchronous KiroCommandRunner.exec seam) and the wait is invoked
// between start and read, so a recording mock runner sees exactly:
//   set_noise 1, get_noise, set_noise 0   (the wait leaves its own trace if desired).

import type {
  AdbResult,
  ChannelReading,
  MeasurementOutcome,
  NoiseProfile,
  SequenceCommandLog,
  StressState,
} from "./types.js";
import type { AdbExecutor } from "./adbExecutor.js";
import { parseNoise } from "./deterministicHelper.js";

// Wait_Interval bounds, inclusive (Req 4.3, 4.10).
export const MIN_WAIT_MS = 0;
export const MAX_WAIT_MS = 60000;

// Default Wait_Interval between start and read (Req 4.2).
export const DEFAULT_WAIT_MS = 200;

// Per-command ADB timeout applied to each Iwpriv_Command in the sequence (Req 4.1).
export const NOISE_COMMAND_TIMEOUT_MS = 10000;

// The fixed on-device Iwpriv_Commands of the Noise_Measurement_Sequence (Req 4.1).
// Each is delivered verbatim to ADB_Executor.run, which wraps it in `adb shell`.
export const CMD_SET_NOISE_START = 'iwpriv wlan0 driver "set_noise 1"';
export const CMD_GET_NOISE = 'iwpriv wlan0 driver "get_noise"';
export const CMD_SET_NOISE_STOP = 'iwpriv wlan0 driver "set_noise 0"';

// A synchronous wait hook injected for testability. Production may supply a real
// busy/blocking sleep; tests supply a no-op (or a recording) hook so the four-step
// ordering is deterministic and tests do not actually sleep. Kept synchronous so
// `measure` stays synchronous, matching the synchronous command-runner seam.
export type WaitFn = (ms: number) => void;

// Default wait hook: a no-op. The real dwell on hardware is provided by injecting
// a blocking sleep; the default never sleeps so unit/property tests stay fast.
const defaultWait: WaitFn = (_ms: number): void => {
  /* no-op: real dwell is injected in production */
};

/** True when an AdbResult represents a failed command (Req 4.7, 4.11). */
function isFailure(result: AdbResult): boolean {
  return (
    result.outcome !== "COMPLETED" ||
    result.deviceExitStatus === null ||
    result.deviceExitStatus !== 0
  );
}

/** Short human-readable failure descriptor for a failed sequence command. */
function describeFailure(label: string, result: AdbResult): string {
  if (result.outcome === "TIMED_OUT") {
    return `${label} exceeded the ${NOISE_COMMAND_TIMEOUT_MS} ms per-command timeout`;
  }
  if (result.outcome === "TRANSPORT_ERROR") {
    return `${label} hit an ADB transport error`;
  }
  return `${label} returned non-zero device exit status ${String(
    result.deviceExitStatus,
  )}`;
}

/**
 * The Noise_Profiler. Stateless apart from its injected collaborators; one
 * `measure` call performs one Noise_Measurement_Sequence.
 */
export class NoiseProfiler {
  private readonly adb: AdbExecutor;
  private readonly wait: WaitFn;

  /**
   * @param adb  the single DUT seam; every Iwpriv_Command goes through it.
   * @param wait injected synchronous wait hook (defaults to a no-op so tests do
   *             not really sleep and the four-step ordering stays deterministic).
   */
  constructor(adb: AdbExecutor, wait: WaitFn = defaultWait) {
    this.adb = adb;
    this.wait = wait;
  }

  /**
   * Run the fixed Noise_Measurement_Sequence for one stress state and return a
   * discriminated MeasurementOutcome (Req 4.1-4.11).
   *
   * Ordering on every path (Req 4.1, 4.8, 4.11):
   *   set_noise 1  ->  wait(waitMs)  ->  get_noise  ->  [finally] set_noise 0
   * with set_noise 0 sent unconditionally even when an earlier step fails.
   */
  measure(stressState: StressState, waitMs: number = DEFAULT_WAIT_MS): MeasurementOutcome {
    // (Req 4.10, 4.3) Validate BEFORE any command; out-of-range runs NOTHING.
    if (
      !Number.isFinite(waitMs) ||
      waitMs < MIN_WAIT_MS ||
      waitMs > MAX_WAIT_MS
    ) {
      return {
        kind: "VALIDATION_ERROR",
        reason: `Wait_Interval ${String(
          waitMs,
        )} ms is outside the allowed range [${MIN_WAIT_MS}, ${MAX_WAIT_MS}] ms`,
      };
    }

    // The shared sequence log accumulates every command + AdbResult including the
    // unconditional stop, so the resulting profile records all commands actually
    // sent. The profile is assembled AFTER the finally runs (below) so the stop is
    // always part of the recorded sequence on every path.
    const sequenceLog: SequenceCommandLog[] = [];

    // What the try block decided, consumed after the unconditional stop has run.
    type Pending =
      | { kind: "FAILED"; reason: string }
      | { kind: "PARSED"; rawDriverOutput: string; channels: ChannelReading[] }
      | { kind: "PARSE_ERROR"; rawDriverOutput: string; parseError: string };
    let pending: Pending;

    try {
      // 1) set_noise 1 (start). Failure => NO profile (Req 4.7), but stop still runs.
      const startResult = this.adb.run(CMD_SET_NOISE_START, NOISE_COMMAND_TIMEOUT_MS);
      sequenceLog.push({ command: CMD_SET_NOISE_START, result: startResult });
      if (isFailure(startResult)) {
        pending = {
          kind: "FAILED",
          reason: describeFailure("set_noise 1 (start)", startResult),
        };
      } else {
        // 2) wait waitMs between start and read (Req 4.1, 4.2, 4.3). Injected hook.
        this.wait(waitMs);

        // 3) get_noise (read). Failure => NO parsed value (Req 4.11); stop still runs.
        const readResult = this.adb.run(CMD_GET_NOISE, NOISE_COMMAND_TIMEOUT_MS);
        sequenceLog.push({ command: CMD_GET_NOISE, result: readResult });
        if (isFailure(readResult)) {
          pending = {
            kind: "FAILED",
            reason: describeFailure("get_noise (read)", readResult),
          };
        } else {
          // (Req 4.4-4.6) Parse the read output. Raw output is ALWAYS retained on
          // the profile, on both success and parse error.
          const rawDriverOutput = readResult.stdout;
          const parsed = parseNoise(rawDriverOutput);
          pending =
            "parseError" in parsed
              ? { kind: "PARSE_ERROR", rawDriverOutput, parseError: parsed.parseError }
              : { kind: "PARSED", rawDriverOutput, channels: parsed.channels };
        }
      }
    } finally {
      // (Req 4.8, 4.11) set_noise 0 (stop) is sent UNCONDITIONALLY on every path:
      // success, start failure, read failure, and parse failure.
      const stopResult = this.adb.run(CMD_SET_NOISE_STOP, NOISE_COMMAND_TIMEOUT_MS);
      sequenceLog.push({ command: CMD_SET_NOISE_STOP, result: stopResult });
    }

    // Assemble the outcome now that the full sequence (incl. stop) is recorded.
    if (pending.kind === "FAILED") {
      // No profile / no parsed value produced (Req 4.7, 4.11).
      return { kind: "MEASURE_FAILED", reason: pending.reason };
    }

    if (pending.kind === "PARSE_ERROR") {
      // Zero channels parsed: report parse error but retain raw output (Req 4.5).
      const profile = this.buildProfile(
        stressState,
        waitMs,
        pending.rawDriverOutput,
        [],
        sequenceLog,
        pending.parseError,
      );
      return { kind: "PARSE_ERROR", profile };
    }

    // >=1 channel parsed: full profile, no parse error (Req 4.4, 4.6, 4.9).
    const profile = this.buildProfile(
      stressState,
      waitMs,
      pending.rawDriverOutput,
      pending.channels,
      sequenceLog,
    );
    return { kind: "PROFILE", profile };
  }

  /** Assemble a NoiseProfile from the measurement results (Req 4.4, 4.5, 4.9). */
  private buildProfile(
    stressState: StressState,
    waitMs: number,
    rawDriverOutput: string,
    channelReadings: ChannelReading[],
    sequenceLog: SequenceCommandLog[],
    parseError?: string,
  ): NoiseProfile {
    const measuredAt = Date.now();
    const profile: NoiseProfile = {
      id: `noise-${stressState.label}-${String(measuredAt)}`,
      stressStateLabel: stressState.label,
      waitIntervalMs: waitMs,
      rawDriverOutput,
      channelReadings,
      // Copy so later callers cannot mutate the profile's recorded sequence.
      sequenceLog: [...sequenceLog],
      measuredAt,
    };
    if (parseError !== undefined) {
      profile.parseError = parseError;
    }
    return profile;
  }
}

/** Factory mirroring createAdbExecutor so callers can inject without the class. */
export function createNoiseProfiler(adb: AdbExecutor, wait?: WaitFn): NoiseProfiler {
  return new NoiseProfiler(adb, wait);
}
