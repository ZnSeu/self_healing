// RF Noise Stress Agent - Deterministic_Helper (pure, property-tested surface).
//
// This module performs the mechanical, non-reasoning pieces of the system. It
// calls neither the device nor Kiro; every function here is a total, pure
// transformation of its inputs. See design.md "Deterministic_Helper" and
// "How the Agent Runs Inside Kiro and Transports On-Device Commands".
//
// Task 2.1 implements:
//   - buildInvocation: construct the `adb -s <serial> shell '<cmd>; echo __RC__$?'`
//     transport invocation with single-quote wrapping (Req 2.7, 3.2, 4.1).
//   - parseExecResult: assemble a uniform AdbResult from a KiroExecResult,
//     round-tripping the device-side exit status via the __RC__ marker
//     (Req 2.7; Design Property 14).
//
// Later tasks (2.2 per-channel parsing, 2.3 comparison/classification) append
// further individually-exported functions to this same file.

import type {
  AdbResult,
  ChannelDifference,
  ChannelMargin,
  ChannelReading,
  HostShellMode,
  KiroExecResult,
  NoiseProfile,
  SubsystemCandidate,
  VerificationClass,
  WifiChannel,
} from "./types.js";

// The device-side exit-status marker. The remote command is delivered as
// `<on-device-command>; echo __RC__$?`; the trailing `__RC__<n>` token is the
// device-side exit status of the dtest/iwpriv command (not of adb itself).
const RC_MARKER_PREFIX = "__RC__";

// Matches the marker token anywhere in stdout. `$?` is always a non-negative
// integer, so digits suffice. The LAST occurrence is the real marker because
// `echo __RC__$?` is the final statement on the remote command line.
const RC_MARKER_RE = /__RC__(\d+)/g;

// Re-export so callers (e.g. ADB_Executor, property tests) can import the
// host-shell mode alongside the helper functions it parameterizes.
export type { HostShellMode } from "./types.js";

/**
 * POSIX single-quote escaping: a single-quoted string cannot contain a literal
 * single quote, so each embedded `'` is rendered as `'\''` (close quote, an
 * escaped literal quote, reopen quote). Everything else - including embedded
 * double quotes from `iwpriv wlan0 driver "..."` payloads - is preserved
 * verbatim inside the single quotes.
 */
function singleQuoteWrap(raw: string): string {
  return "'" + raw.replace(/'/g, "'\\''") + "'";
}

/**
 * `cmd.exe` quoting of the remote payload.
 *
 * `cmd.exe` does NOT treat `'...'` as quoting at all (single quotes are passed
 * through as literal characters), so the POSIX wrapping above would deliver
 * stray single quotes to the device shell. `cmd.exe` instead uses double quotes
 * to group an argument; a literal double quote inside a double-quoted argument
 * is escaped CRT-style as `\"`. We therefore wrap the whole remote payload in
 * double quotes and backslash-escape every embedded double quote so that, after
 * `cmd.exe`/`adb` arg parsing, the device-side `sh` receives the original
 * payload (with its `iwpriv ... "set_noise 1"` double quotes restored) plus the
 * `; echo __RC__$?` marker intact. The marker is still device-side: `cmd.exe`
 * sees `;` and `$?` only as ordinary characters inside the quoted argument, so
 * it neither splits on the `;` nor expands `$?`.
 */
function cmdQuoteWrap(raw: string): string {
  return '"' + raw.replace(/"/g, '\\"') + '"';
}

/**
 * PowerShell quoting of the remote payload.
 *
 * PowerShell uses single quotes for verbatim (no-interpolation) strings, where
 * the only escape needed is doubling an embedded single quote (`''`). A single
 * argument so quoted is then handed to `adb` as one token, so the embedded
 * double quotes of an `iwpriv` payload pass through untouched and the device
 * shell receives the payload plus the `; echo __RC__$?` marker intact. Wrapping
 * verbatim also stops PowerShell from interpreting `;` (statement separator) or
 * `$?` (its own success variable) - inside a verbatim single-quoted string they
 * are literal, so the marker remains device-side.
 */
function powershellQuoteWrap(raw: string): string {
  return "'" + raw.replace(/'/g, "''") + "'";
}

/**
 * Build the ADB transport invocation that carries an on-device command
 * (dtest/iwpriv) to the DUT, quoted for the given host shell.
 *
 * Produces (posix): `adb -s <serial> shell '<onDeviceCommand>; echo __RC__$?'`
 *
 * The remote payload is always `<onDeviceCommand>; echo __RC__$?`. The trailing
 * `; echo __RC__$?` marker is part of the SINGLE remote-command argument handed
 * to `adb shell`; it is interpreted by the DEVICE shell, never by the host
 * shell. `buildInvocation`'s only job is to quote that one argument so the host
 * shell passes it to `adb` without stripping or reinterpreting the embedded
 * double quotes (iwpriv payloads) or the `;`/`$?` of the marker.
 *
 * Host-shell modes (Req 9.8, 9.9, 9.10; Design Property 43):
 *   - "posix" (default): POSIX single-quote wrapping, embedded `'` -> `'\''`.
 *     This preserves the EXACT task-2.1 behavior/output so nothing already
 *     built or tested regresses.
 *   - "cmd": `cmd.exe` double-quote grouping, embedded `"` -> `\"`.
 *   - "powershell": PowerShell verbatim single-quote string, embedded `'` -> `''`.
 *
 * In every mode the device-side `__RC__` marker semantics are unchanged. The
 * `-s <serial>` selector is always included so behavior is deterministic even
 * when multiple devices are attached (Req 2.4).
 *
 * NOTE: This string-returning form necessarily re-quotes the payload for a
 * specific host shell. The host-shell-AGNOSTIC alternative the design prefers -
 * handing `adb`/`-s`/`<serial>`/`shell`/`<payload>` as discrete argv tokens so
 * the host shell never re-parses the payload at all - is exposed separately as
 * `buildInvocationArgv`, which avoids any host-shell quoting concern. The real
 * Windows + adb + DUT confirmation of this quoting is integration task 15.7
 * (Req 9.10), not a unit/property concern here.
 *
 * Pure and total; never throws.
 */
export function buildInvocation(
  onDeviceCommand: string,
  serial: string,
  hostShell: HostShellMode = "posix",
): string {
  const remotePayload = `${onDeviceCommand}; echo ${RC_MARKER_PREFIX}$?`;
  let quoted: string;
  switch (hostShell) {
    case "cmd":
      quoted = cmdQuoteWrap(remotePayload);
      break;
    case "powershell":
      quoted = powershellQuoteWrap(remotePayload);
      break;
    case "posix":
    default:
      quoted = singleQuoteWrap(remotePayload);
      break;
  }
  return `adb -s ${serial} shell ${quoted}`;
}

/**
 * Build the ADB transport invocation as a discrete argv array, the host-shell-
 * agnostic representation the design prefers (Design "Cross-platform host-shell
 * quoting", Req 9.8-9.10).
 *
 * Returns the ordered tokens `["adb", "-s", <serial>, "shell", <payload>]`,
 * where `<payload>` is the single remote-command argument
 * `<onDeviceCommand>; echo __RC__$?`. When these are handed to Kiro's
 * command-execution interface as separate arguments (rather than a joined
 * command line), NO host shell - POSIX `sh`, `cmd.exe`, or PowerShell - re-parses
 * the payload, so the on-device command's embedded double quotes and the
 * device-side `; echo __RC__$?` marker reach `adb` (and thus the device shell)
 * byte-for-byte intact with zero host-shell escaping required.
 *
 * Provided as a sibling to the string-returning `buildInvocation` (whose
 * signature/default are unchanged for compatibility). Pure and total.
 */
export function buildInvocationArgv(
  onDeviceCommand: string,
  serial: string,
): string[] {
  const remotePayload = `${onDeviceCommand}; echo ${RC_MARKER_PREFIX}$?`;
  return ["adb", "-s", serial, "shell", remotePayload];
}

/** Optional overrides for the bracketing timestamps recorded on the result. */
export interface ParseExecOptions {
  startedAt?: number;
  finishedAt?: number;
}

/**
 * Assemble a uniform AdbResult from the Kiro command-execution result.
 *
 * Failure-kind mapping (Req 2.7; Design Property 14):
 *   - exec.timedOut            -> outcome "TIMED_OUT",       deviceExitStatus null
 *   - __RC__ marker present    -> outcome "COMPLETED",       deviceExitStatus <n>
 *   - __RC__ marker absent     -> outcome "TRANSPORT_ERROR", deviceExitStatus null
 *
 * The trailing `__RC__<n>` token (and everything the appended `echo` emitted
 * after the command's own output) is stripped from the captured stdout; the
 * command's own output - including its trailing newline - is preserved.
 *
 * Pure and total: no device or Kiro I/O. `serial` is supplied by the caller
 * (the ADB_Executor's selected target) so the helper can reproduce the exact
 * invocation it would have built for `transportedAs`.
 */
export function parseExecResult(
  onDeviceCommand: string,
  serial: string,
  exec: KiroExecResult,
  opts?: ParseExecOptions,
): AdbResult {
  const transportedAs = buildInvocation(onDeviceCommand, serial);
  const startedAt = opts?.startedAt ?? Date.now();
  const finishedAt = opts?.finishedAt ?? Date.now();

  // Host-side timeout takes precedence: Kiro tore down the transport, so the
  // device-side exit status is unknowable.
  if (exec.timedOut) {
    return {
      onDeviceCommand,
      transportedAs,
      stdout: exec.stdout,
      stderr: exec.stderr,
      deviceExitStatus: null,
      outcome: "TIMED_OUT",
      startedAt,
      finishedAt,
    };
  }

  // Find the LAST marker occurrence; that is the one emitted by `echo __RC__$?`.
  let lastMatch: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  RC_MARKER_RE.lastIndex = 0;
  while ((match = RC_MARKER_RE.exec(exec.stdout)) !== null) {
    lastMatch = match;
  }

  // Marker absent and not timed out => the transport died mid-command.
  if (lastMatch === null) {
    return {
      onDeviceCommand,
      transportedAs,
      stdout: exec.stdout,
      stderr: exec.stderr,
      deviceExitStatus: null,
      outcome: "TRANSPORT_ERROR",
      startedAt,
      finishedAt,
    };
  }

  const deviceExitStatus = Number.parseInt(lastMatch[1] as string, 10);
  // Strip from the marker onward (marker + any trailing echo newline), keeping
  // the command's own preceding output intact.
  const strippedStdout = exec.stdout.slice(0, lastMatch.index);

  return {
    onDeviceCommand,
    transportedAs,
    stdout: strippedStdout,
    stderr: exec.stderr,
    deviceExitStatus,
    outcome: "COMPLETED",
    startedAt,
    finishedAt,
  };
}

// ---------------------------------------------------------------------------
// Task 2.2: Per-channel get_noise parsing (Req 4.4, 4.5, 4.6; Design Property 18)
// ---------------------------------------------------------------------------
//
// ASSUMPTION (design.md "Noise_Profiler", Req 4): a single `get_noise` returns
// noise readings across the FULL set of WiFi channels in one output block. This
// parser splits that block into one `ChannelReading` per channel. The caller
// (Noise_Profiler) always retains the raw driver output on the NoiseProfile, so
// `parseNoise` itself only returns the parsed channels or the parse error.
//
// DETERMINISTIC PARSING CONTRACT
// ------------------------------
// The canonical emitted form of one channel reading is a single line:
//
//     channel <CH>: <DBM> dBm
//
//   - `<CH>`  : the WiFi channel, a non-negative integer (e.g. 1, 6, 36, 149).
//   - `<DBM>` : the signed noise level in dBm, an integer that may carry a
//               leading `-` or `+` (e.g. -95, -101, 0, +3). "Less negative =
//               more noise" per the data model; this parser does not interpret
//               the sign, it only round-trips the value.
//
// The matcher is intentionally permissive so real driver dumps (with banner /
// header / trailing status lines) still parse:
//   - case-insensitive;
//   - the channel keyword may be `channel` or the short form `ch`;
//   - the separator after the keyword and between the channel and the dBm value
//     may be `:`, `=`, `,`, or simply whitespace (each optional);
//   - arbitrary leading/trailing text on the line is tolerated — the reading is
//     extracted from wherever it appears within the line;
//   - the line is anchored by the trailing `dBm` unit token so stray numbers in
//     header/noise lines are NOT mistaken for readings.
//
// Parsing is line-oriented: each line contributes at most one reading (its first
// match), non-matching lines are skipped, and the first reading seen for a given
// channel wins (so the result is a per-channel map with no duplicates, preserved
// in first-seen order). The Property 18 generator (task 5.5) emits lines in this
// canonical form, optionally interleaved with non-matching noise lines.
//
// Total + pure: no device or Kiro I/O; never throws.

// One channel reading per line. Captures the channel integer and the signed dBm
// integer, anchored by the `dBm` unit token. `g` so we can take the first match
// per line via `exec`.
const CHANNEL_READING_RE =
  /\bch(?:annel)?\b\s*[:=,]?\s*(\d+)\s*[:=,]?\s*([+-]?\d+)\s*dbm\b/i;

/**
 * Parse one `get_noise` driver output block into per-channel readings.
 *
 * Returns `{ channels }` with one `ChannelReading` per WiFi channel parsed
 * (at least one) when any `(channel, signed dBm)` pair could be extracted, or
 * `{ parseError }` when zero channels parse. The raw output is retained by the
 * caller, so it is not echoed back here.
 *
 * Guarantees (Design Property 18):
 *   - the result is exactly one of `{ channels }` (non-empty) or `{ parseError }`;
 *   - every embedded canonical `(channel, signed dBm)` pair round-trips to a
 *     reading whose `channel`/`dbm` equal the embedded values;
 *   - duplicate channels collapse to the first occurrence (map semantics).
 */
export function parseNoise(
  rawDriverOutput: string,
): { channels: ChannelReading[] } | { parseError: string } {
  const channels: ChannelReading[] = [];
  const seen = new Set<WifiChannel>();

  // Split on any newline flavor; each line yields at most one reading.
  for (const line of rawDriverOutput.split(/\r\n|\r|\n/)) {
    const match = CHANNEL_READING_RE.exec(line);
    if (match === null) {
      continue;
    }

    const channel: WifiChannel = Number.parseInt(match[1] as string, 10);
    const dbm = Number.parseInt(match[2] as string, 10);

    // First reading for a channel wins; later duplicates are ignored so the
    // result is a per-channel map (one entry per channel present).
    if (seen.has(channel)) {
      continue;
    }
    seen.add(channel);
    channels.push({ channel, dbm });
  }

  if (channels.length === 0) {
    return {
      parseError:
        "get_noise output contained no parseable '<channel> <signed dBm> dBm' readings",
    };
  }

  return { channels };
}

// ---------------------------------------------------------------------------
// Task 2.3: Per-channel comparison, classification, and ranking math
// (Req 4.14-4.16, 5.3, 5.4, 7.2-7.6; Design Properties 23, 25, 27, 35, 36)
// ---------------------------------------------------------------------------
//
// All four functions below are pure, total transformations of their inputs.
// They never touch the device or Kiro, never throw, and impose a deterministic
// channel ordering: results follow the order channels appear in the BASELINE
// profile's `channelReadings` (the baseline is the per-channel reference for
// every comparison in the design). Channels present in only one of the two
// profiles are simply omitted from per-channel comparisons.
//
// "Higher (less negative) dBm = more noise" per the data model. The math here
// does not editorialize on the sign; it computes signed differences and applies
// the threshold/branch rules exactly as the requirements state.

/**
 * Build a first-seen-wins `channel -> signed dBm` map from a profile's
 * per-channel readings. `parseNoise` already de-duplicates channels, but this
 * keeps the helper robust to any caller-assembled profile: the first reading
 * for a channel wins, matching the parser's map semantics.
 */
function readingsToMap(profile: NoiseProfile): Map<WifiChannel, number> {
  const map = new Map<WifiChannel, number>();
  for (const reading of profile.channelReadings) {
    if (!map.has(reading.channel)) {
      map.set(reading.channel, reading.dbm);
    }
  }
  return map;
}

/**
 * Per-channel signed difference of `other` against `baseline` (Req 4.14, 4.15;
 * Design Property 23).
 *
 * For every channel present in BOTH profiles (iterated in baseline order):
 *   - `signedDifferenceDb = otherDbm - baselineDbm` (stressed/other minus
 *     baseline);
 *   - `affected = otherDbm > baselineDbm` (strictly greater / less negative =
 *     more noise).
 *
 * Channels present in only one profile are omitted. Pure and total.
 */
export function diffPerChannel(
  baseline: NoiseProfile,
  other: NoiseProfile,
): ChannelDifference[] {
  const otherMap = readingsToMap(other);
  const seen = new Set<WifiChannel>();
  const diffs: ChannelDifference[] = [];

  for (const reading of baseline.channelReadings) {
    const channel = reading.channel;
    if (seen.has(channel)) {
      continue; // baseline duplicate; first occurrence already handled
    }
    const otherDbm = otherMap.get(channel);
    if (otherDbm === undefined) {
      continue; // not present in both profiles
    }
    seen.add(channel);

    const baselineDbm = reading.dbm;
    diffs.push({
      channel,
      baselineDbm,
      stressedDbm: otherDbm,
      signedDifferenceDb: otherDbm - baselineDbm,
      affected: otherDbm > baselineDbm,
    });
  }

  return diffs;
}

/**
 * Per-channel margin of `profile` over `baseline`, thresholded (Req 5.3;
 * Design Property 25).
 *
 * For every channel present in BOTH profiles (iterated in baseline order),
 * computes `marginDb = profileDbm - baselineDbm` and returns the entries whose
 * margin meets the threshold (`marginDb >= marginDb`). With `marginDb = 3` this
 * is the source-isolation candidacy test: a channel qualifies when the profile
 * exceeds the baseline by at least 3 dB on that channel. Pure and total.
 */
export function affectedChannels(
  baseline: NoiseProfile,
  profile: NoiseProfile,
  marginDb: number,
): ChannelMargin[] {
  const profileMap = readingsToMap(profile);
  const seen = new Set<WifiChannel>();
  const margins: ChannelMargin[] = [];

  for (const reading of baseline.channelReadings) {
    const channel = reading.channel;
    if (seen.has(channel)) {
      continue;
    }
    const profileDbm = profileMap.get(channel);
    if (profileDbm === undefined) {
      continue; // not present in both profiles
    }
    seen.add(channel);

    const margin = profileDbm - reading.dbm;
    if (margin >= marginDb) {
      margins.push({ channel, marginDb: margin });
    }
  }

  return margins;
}

/**
 * Rank candidates by descending maximum per-channel margin (Req 5.4; Design
 * Property 27).
 *
 * Orders candidates by descending `candidate.marginDb` (the candidate's maximum
 * per-channel margin above baseline). Ties are broken by the candidates' EXISTING
 * order, which the caller arranges to be `Subsystem_Stress_Library` order. The
 * sort is stable (index-based tie-break), and the input array is not mutated:
 * a new, reordered array is returned. Pure and total.
 */
export function rankByMargin(
  candidates: SubsystemCandidate[],
): SubsystemCandidate[] {
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => {
      if (b.candidate.marginDb !== a.candidate.marginDb) {
        return b.candidate.marginDb - a.candidate.marginDb; // descending margin
      }
      return a.index - b.index; // stable tie-break: original (library) order
    })
    .map((entry) => entry.candidate);
}

/**
 * Classify a mitigation's post-change measurement against the baseline
 * (Req 7.3-7.6; Design Property 36).
 *
 * Returns exactly one `VerificationClass`, evaluated in the design's branch
 * order/precedence:
 *
 *   1. `UNVERIFIED` - the post-change measurement failed or could not be parsed:
 *      `post` is null, carries a `parseError`, or yielded zero channel readings.
 *      No comparison is possible.
 *   2. `EFFECTIVE`  - there is at least one previously-affected channel and the
 *      new dBm is strictly LOWER than the baseline on EVERY previously-affected
 *      channel (each such channel must be present in both profiles). "Lower dBm"
 *      = more negative = less noise.
 *   3. `NEUTRAL`    - the new dBm EQUALS the baseline on EVERY channel present in
 *      both profiles.
 *   4. `INEFFECTIVE` - otherwise: the new dBm is >= the baseline on one or more
 *      previously-affected channels (the change did not reduce noise where it
 *      mattered). This is the total fallback once the branches above fail.
 *
 * Pure and total; never throws.
 */
export function classifyVerification(
  baseline: NoiseProfile,
  post: NoiseProfile | null,
  affected: WifiChannel[],
): VerificationClass {
  // (1) UNVERIFIED: no usable post-change measurement.
  if (
    post === null ||
    post.parseError !== undefined ||
    post.channelReadings.length === 0
  ) {
    return "UNVERIFIED";
  }

  const baseMap = readingsToMap(baseline);
  const postMap = readingsToMap(post);

  // (2) EFFECTIVE: lower on EVERY previously-affected channel (each present in
  // both). Requires at least one affected channel so the branch is meaningful.
  const effective =
    affected.length > 0 &&
    affected.every((channel) => {
      const baseDbm = baseMap.get(channel);
      const newDbm = postMap.get(channel);
      return baseDbm !== undefined && newDbm !== undefined && newDbm < baseDbm;
    });
  if (effective) {
    return "EFFECTIVE";
  }

  // (3) NEUTRAL: equal to baseline on EVERY channel present in both profiles.
  let comparableCount = 0;
  let allEqual = true;
  for (const [channel, baseDbm] of baseMap) {
    const newDbm = postMap.get(channel);
    if (newDbm === undefined) {
      continue; // only channels present in both are compared
    }
    comparableCount += 1;
    if (newDbm !== baseDbm) {
      allEqual = false;
      break;
    }
  }
  if (comparableCount > 0 && allEqual) {
    return "NEUTRAL";
  }

  // (4) INEFFECTIVE: new dBm >= baseline on one or more previously-affected
  // channels (and the total fallback for any remaining case).
  return "INEFFECTIVE";
}
