// RF Noise Stress Agent - ADB_Executor (the single DUT seam).
//
// The executor delivers on-device commands (dtest/iwpriv) over the ADB
// transport by running `adb` THROUGH an injected KiroCommandRunner (backed by
// Kiro's command-execution interface in production, a mock in tests). It never
// spawns a raw host process, and it never constructs invocations or parses
// output itself: invocation construction/quoting and __RC__ exit-status parsing
// are delegated to the Deterministic_Helper (task 2.1). See design.md
// "ADB_Executor" and "ADB Connection Verification".
//
// Task 3.1 implements:
//   - run(onDeviceCommand, timeoutMs): build via helper.buildInvocation, run via
//     runner.exec, parse via helper.parseExecResult -> uniform AdbResult.
//   - selectTarget(serial): pin `-s <serial>` for subsequent calls (Req 2.4).
//   - verifyConnection(timeoutMs=10000): run `adb devices` through the runner and
//     map the state list to a ConnectionStatus (Req 2.1-2.5).
//
// Supports Design Properties 8 and 14 (tests are tasks 3.3 and 2.4).

import type {
  AdbResult,
  ConnectionStatus,
  KiroCommandRunner,
  KiroExecResult,
} from "./types.js";
import {
  buildInvocation as defaultBuildInvocation,
  parseExecResult as defaultParseExecResult,
} from "./deterministicHelper.js";

// The slice of the Deterministic_Helper the executor depends on. Injecting it
// (rather than importing concretely) keeps the seam explicit and the unit under
// test isolated, while the defaults reuse the real, property-tested helper so we
// never reimplement quoting or __RC__ parsing here.
export interface DeterministicHelperFns {
  buildInvocation: typeof defaultBuildInvocation;
  parseExecResult: typeof defaultParseExecResult;
}

const DEFAULT_VERIFY_TIMEOUT_MS = 10000;

// The literal host invocation for connection verification. This runs `adb`
// directly (a state query), NOT an `adb shell` on-device command, so it is NOT
// built via buildInvocation (which is for on-device shell payloads).
const ADB_DEVICES_INVOCATION = "adb devices";

// One parsed row of `adb devices` output: "<serial>\t<state>".
interface DeviceEntry {
  serial: string;
  state: string;
}

export class AdbExecutor {
  private readonly runner: KiroCommandRunner;
  private readonly helper: DeterministicHelperFns;
  // The pinned target serial (Req 2.4). Empty until selectTarget is called.
  private selectedSerial = "";

  constructor(runner: KiroCommandRunner, helper?: DeterministicHelperFns) {
    this.runner = runner;
    this.helper = helper ?? {
      buildInvocation: defaultBuildInvocation,
      parseExecResult: defaultParseExecResult,
    };
  }

  /** Pin `-s <serial>` so subsequent transports target this DUT (Req 2.4). */
  selectTarget(serial: string): void {
    this.selectedSerial = serial;
  }

  /** The currently selected target serial ("" when none selected). */
  getSelectedTarget(): string {
    return this.selectedSerial;
  }

  /**
   * Deliver one on-device command (dtest/iwpriv) over the ADB transport.
   *
   * The Deterministic_Helper builds
   *   `adb -s <serial> shell '<onDeviceCommand>; echo __RC__$?'`
   * (single-quote wrapping so embedded double quotes survive), the injected
   * runner executes it via Kiro's command-execution interface with the requested
   * host-side timeout, and the helper parses the result + __RC__ marker into a
   * uniform AdbResult. The executor itself neither constructs the invocation nor
   * parses the output (Req 2.7, 3.2, 4.1).
   */
  run(onDeviceCommand: string, timeoutMs: number): AdbResult {
    const invocation = this.helper.buildInvocation(
      onDeviceCommand,
      this.selectedSerial,
    );
    const startedAt = Date.now();
    const exec = this.runner.exec(invocation, timeoutMs);
    const finishedAt = Date.now();
    return this.helper.parseExecResult(onDeviceCommand, this.selectedSerial, exec, {
      startedAt,
      finishedAt,
    });
  }

  /**
   * Inspect the host `adb devices` state through the injected runner and map it
   * to a ConnectionStatus, before any on-device command is delivered (Req 2.1-2.5):
   *   - runner timed out                                  -> TIMED_OUT
   *   - no device listed                                  -> NOT_CONNECTED
   *   - a target is selected:
   *       present as "device"                             -> OK
   *       present as "unauthorized"                       -> UNAUTHORIZED
   *       otherwise (offline / absent)                    -> NOT_CONNECTED
   *   - no target selected:
   *       more than one device                            -> MULTIPLE_DEVICES (serials)
   *       single device "device"                          -> OK
   *       single device "unauthorized"                    -> UNAUTHORIZED
   *       single device otherwise (offline)               -> NOT_CONNECTED
   */
  verifyConnection(timeoutMs: number = DEFAULT_VERIFY_TIMEOUT_MS): ConnectionStatus {
    const exec: KiroExecResult = this.runner.exec(ADB_DEVICES_INVOCATION, timeoutMs);

    // Host-side timeout: Kiro tore down the verification invocation (Req 2.5).
    if (exec.timedOut) {
      return { kind: "TIMED_OUT" };
    }

    const devices = parseAdbDevices(exec.stdout);

    // No device attached at all => not reachable (Req 2.2).
    if (devices.length === 0) {
      return { kind: "NOT_CONNECTED" };
    }

    // A target has been pinned: decide solely on that target's state (Req 2.4).
    if (this.selectedSerial !== "") {
      const target = devices.find((d) => d.serial === this.selectedSerial);
      if (target === undefined) {
        return { kind: "NOT_CONNECTED" };
      }
      if (target.state === "device") {
        return { kind: "OK", serial: target.serial };
      }
      if (target.state === "unauthorized") {
        return { kind: "UNAUTHORIZED" };
      }
      // offline or any other non-ready state for the selected target.
      return { kind: "NOT_CONNECTED" };
    }

    // No target selected and more than one device => ambiguous; user must pick
    // exactly one before anything runs (Req 2.4).
    if (devices.length > 1) {
      return {
        kind: "MULTIPLE_DEVICES",
        serials: devices.map((d) => d.serial),
      };
    }

    // Exactly one device and no target selected.
    const only = devices[0] as DeviceEntry;
    if (only.state === "device") {
      return { kind: "OK", serial: only.serial };
    }
    if (only.state === "unauthorized") {
      return { kind: "UNAUTHORIZED" };
    }
    // offline / any other non-ready single-device state (Req 2.2).
    return { kind: "NOT_CONNECTED" };
  }
}

/**
 * Parse the standard `adb devices` output into device entries. The format is a
 * header line ("List of devices attached") followed by zero or more
 * "<serial>\t<state>" lines. Blank lines, the header, and any trailing daemon
 * chatter (lines without a serial+state pair) are ignored. Pure and total.
 */
function parseAdbDevices(stdout: string): DeviceEntry[] {
  const entries: DeviceEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") {
      continue;
    }
    // Skip the header line in a case-insensitive, whitespace-tolerant way.
    if (/^list of devices attached/i.test(line)) {
      continue;
    }
    // A device row is "<serial><whitespace><state>"; the serial has no spaces.
    const match = /^(\S+)\s+(\S+)/.exec(line);
    if (match === null) {
      continue;
    }
    entries.push({ serial: match[1] as string, state: match[2] as string });
  }
  return entries;
}

/**
 * Factory so Noise_Profiler and the Agent can inject a runner without depending
 * on the class shape directly.
 */
export function createAdbExecutor(
  runner: KiroCommandRunner,
  helper?: DeterministicHelperFns,
): AdbExecutor {
  return new AdbExecutor(runner, helper);
}
