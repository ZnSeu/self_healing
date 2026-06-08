// RF Noise Stress Agent - shared data model types and enums.
//
// This file contains ONLY type/interface declarations (no logic). Shapes,
// field names, and unions mirror the design document's "Data Models" and
// "Components and Interfaces" sections. See design.md for requirement
// traceability notes.

// ----- Stress command document input (Req 1) -----
//
// ASSUMPTION / DESIGN DECISION (task 4.1):
// The Stress_Command_Document is modeled as an ordered list of already-segmented
// `ContentItem`s rather than as raw text. Two things are Kiro-reasoning and are
// performed UPSTREAM of the deterministic Document_Interpreter; their results are
// carried on each item:
//   1. Segmenting raw user text into ordered content items and tagging each as a
//      literal On_Device_Command vs a natural-language instruction (classification
//      judgement).
//   2. The natural-language UNDERSTANDING of an NL instruction - i.e. which one or
//      more on-device commands it expands to (`expandedCommands`), or that it cannot
//      be translated (`untranslatable`).
// The Document_Interpreter then applies only the DETERMINISTIC structural contract:
// order preservation, total + mutually-exclusive classification, byte-for-byte
// literal preservation, >= 1 action per translatable NL instruction positioned at
// the instruction's place, and untranslatable retention. Because each `ContentItem`
// is a discriminated union on `kind`, classification is total and mutually exclusive
// by construction, and the structural guarantees (Properties 1-6) hold deterministically
// and are testable without invoking real NL reasoning.

// One segmented content item from the Stress_Command_Document. Exactly one `kind`
// per item makes classification total and mutually exclusive (Req 1.4).
export type ContentItem =
  | {
      kind: "LITERAL_COMMAND";
      command: string; // preserved byte-for-byte as a single Stress_Action (Req 1.2)
    }
  | {
      kind: "NL_INSTRUCTION";
      text: string; // the natural-language instruction as written in the document
      // Kiro-reasoning translation result: the ordered on-device command(s) this NL
      // instruction expands to. One or more entries => translatable (Req 1.3).
      expandedCommands?: string[];
      // Kiro-reasoning determined this instruction cannot be translated (Req 1.6).
      untranslatable?: boolean;
    };

// A user-provided Stress_Command_Document as an ordered list of content items.
export interface StressCommandDocument {
  ref: string; // identifier / source reference for the document (Req 1, 8)
  items: ContentItem[]; // ordered content items, in document order (Req 1.1)
  // Optional per-subsystem extraction signal for Document_Interpreter.extractLibrary
  // (task 4.3). See SubsystemExtractionInput for the Kiro-reasoning vs deterministic
  // split. Omitted documents extract to an empty (PENDING) library. This field is
  // additive and is NOT used by interpret()/render() (Req 1.10-1.13).
  extraction?: SubsystemExtractionInput;
}

// ----- Subsystem_Stress_Library extraction input (Req 1.10-1.13, task 4.3) -----
//
// HYBRID SPLIT (Kiro-reasoning vs deterministic), mirroring the task 4.1 model:
// recognizing which Subsystems a messy real-world Stress_Command_Document names,
// reading each subsystem's command shape from the document's own (project-specific)
// names/spellings, and judging which on-device command goes with which subsystem
// is KIRO-REASONING performed UPSTREAM. Its result is carried structurally on the
// document as `extraction`. `Document_Interpreter.extractLibrary` then applies only
// the DETERMINISTIC structural contract over those already-recognized entries:
//   - preserve document order and each command shape exactly as given - start/stop
//     pair, sequence-based (sequenceBased=true, no stop), or baseline (isBaseline=true,
//     no command) - using the document's own names/spellings, never a fixed/example
//     library (Req 1.10, 1.11),
//   - flag low-confidence items in `needsClarification` and EXCLUDE them from the
//     confidently-extracted entries: a named subsystem with no on-device command
//     (SUBSYSTEM_WITHOUT_COMMAND), or a command associated with zero
//     (COMMAND_WITHOUT_SUBSYSTEM) or more than one (COMMAND_AMBIGUOUS_SUBSYSTEM)
//     subsystem (Req 1.13),
//   - present the extraction with confirmationStatus = "PENDING" (Req 1.12).
// Because the recognition judgement is carried on the input, the structural
// guarantees of Property 41 hold deterministically and are testable without real NLP.

// One already-recognized subsystem and its extracted command shape, taken from the
// document's own names/spellings (Kiro-reasoning result).
export interface RecognizedSubsystem {
  name: string; // extracted subsystem name, project-specific spelling (Req 1.11)
  // Extracted on-device start command(s) for this subsystem. For a start/stop pair
  // this is the start command; for a sequence-based subsystem this is the ordered
  // multi-command setup-and-play sequence. Empty => low-confidence
  // SUBSYSTEM_WITHOUT_COMMAND (unless isBaseline) (Req 1.13).
  startCommands: string[];
  stopCommand?: string | null; // extracted stop command for a start/stop pair; absent otherwise
  sequenceBased?: boolean; // true => multi-command setup-and-play sequence, no stop (Req 5.8)
  isBaseline?: boolean; // true => idle/baseline (Power On) entry, which carries no command (Req 5.2)
}

// A recognized on-device command together with the subsystem name(s) it was
// associated with during recognition. Used purely to detect ambiguous association
// (zero or more-than-one subsystem) for low-confidence flagging (Req 1.13). A
// command listed here is an ambiguity-check signal and is NOT incorporated into any
// confidently-extracted subsystem entry.
export interface RecognizedCommandAssociation {
  command: string; // the on-device command whose association is being checked
  subsystemNames: string[]; // zero / one / many recognized associations
}

// The structured per-subsystem extraction signal carried on a Stress_Command_Document.
export interface SubsystemExtractionInput {
  subsystems: RecognizedSubsystem[]; // ordered as they appear in the document (Req 1.10)
  // Commands whose subsystem association must be checked for ambiguity (Req 1.13).
  commandAssociations?: RecognizedCommandAssociation[];
}

// ----- Plan & actions (Req 1, 3) -----

export type ActionKind = "LITERAL_COMMAND" | "NL_INSTRUCTION";

export type ActionStatus =
  | "PENDING"
  | "COMPLETED"
  | "FAILED"
  | "TIMED_OUT"
  | "SKIPPED";

export interface StressAction {
  id: string;
  index: number; // 0-based execution position (Req 1.1, 1.7)
  sourceItemIndex: number; // position of originating content item in the document
  kind: ActionKind; // exactly one (Req 1.4)
  command: string; // literal preserved unchanged (Req 1.2)
  description: string; // human-readable summary (Req 1.7)
  perActionTimeoutSec: number; // default 300, range 1-3600 (Req 3.2)
  status: ActionStatus;
  capturedOutput?: string; // stdout+stderr (Req 3.2)
  deviceExitStatus?: number | null;
  startedAt?: number;
  finishedAt?: number;
}

export interface UntranslatableItem {
  sourceItemIndex: number;
  text: string; // the instruction that could not be translated (Req 1.6)
}

export interface StressPlan {
  id: string;
  sourceDocumentRef: string;
  actions: StressAction[]; // ordered to match document (Req 1.1)
  untranslatable: UntranslatableItem[];
  approvalStatus: "PENDING" | "APPROVED";
  executable: boolean; // false while untranslatable items unresolved (Req 1.6)
  createdAt: number;
}

// Result of interpreting a Stress_Command_Document into a reviewable plan (Req 1).
export interface InterpretationResult {
  plan: StressPlan | null; // null only when doc empty/unparseable (Req 1.9)
  untranslatable: UntranslatableItem[]; // Req 1.6
  error?: InterpretationError; // Req 1.9
}

// Why a document could not yield a plan (Req 1.9).
export interface InterpretationError {
  reason: "EMPTY_DOCUMENT" | "UNPARSEABLE";
  detail: string; // human-readable explanation surfaced to the user
}

// Stage 1 review bundle: the interpreted plan plus the extracted library,
// presented to the user before any execution (Req 1.5, 1.12).
export interface IngestionReview {
  interpretation: InterpretationResult;
  libraryExtraction: LibraryExtractionResult;
}

// Current stress state = the ordered set of actions completed so far (Req 3.5)
export interface StressState {
  planId: string;
  completedActionIds: string[]; // prefix of plan actually executed
  label: string; // stable key so the same state can be re-entered (Req 7.1)
}

// ----- Stress execution result (orchestrator-only, Req 3.1-3.7) -----
//
// The Agent orchestrator (task 12.1) returns this from runStressPlan. It is an
// orchestrator-only shape (not part of any subsystem) describing how a single
// sequential dispatch of an approved Stress_Plan resolved: the actions actually
// attempted (with their captured output and device exit status), the resulting
// StressState (completed prefix, Req 3.5), whether the run halted on a failure,
// and, when it did, the failing action and the failure kind (Req 3.3, 3.6, 3.7).

// How a dispatched Stress_Action failed (Req 3.3, 3.6, 3.7).
export type StressFailureKind =
  | "NON_ZERO_EXIT" // device returned a non-zero exit status (Req 3.3)
  | "TIMED_OUT" // per-action timeout elapsed; transport torn down (Req 3.6)
  | "TRANSPORT_ERROR"; // DUT unreachable over the ADB transport (Req 3.7)

// The single failure that halted a Stress_Plan run, with its captured evidence.
export interface StressActionFailure {
  action: StressAction; // the action that failed (with status + capturedOutput)
  kind: StressFailureKind; // which failure kind halted dispatch (Req 3.3, 3.6, 3.7)
  result: AdbResult; // the raw transport result behind the failure
}

// Result of one sequential runStressPlan dispatch (Req 3.1-3.7).
export interface StressExecutionResult {
  planId: string;
  stressState: StressState; // completedActionIds = ordered completed prefix (Req 3.5)
  attemptedActions: StressAction[]; // actions dispatched, in order, with outcomes
  halted: boolean; // true iff dispatch stopped early on a failure (Req 3.3, 3.6, 3.7)
  completed: boolean; // true iff every action completed successfully (no halt)
  failure?: StressActionFailure; // present iff halted on a failure
}

// Classification of a stress-related on-device command failure occurring OUTSIDE
// active Stress_Plan execution (setup/cleanup), reported regardless of whether a
// plan is running and WITHOUT halting any dispatch (Req 3.4).
export interface StressCommandFailureReport {
  result: AdbResult; // the transport result classified
  capturedOutput: string; // stdout+stderr surfaced to the user (Req 3.4)
  isFailure: boolean; // true iff non-zero exit / transport error / timeout
  kind?: StressFailureKind; // present iff isFailure (Req 3.3/3.6/3.7 failure kinds)
}

// ----- Noise measurement, per channel (Req 4) -----

export type WifiChannel = number; // WiFi channel identifier (e.g., 1, 6, 36, 149)

export interface SequenceCommandLog {
  command: string; // on-device command, e.g. iwpriv wlan0 driver "get_noise"
  result: AdbResult;
}

export interface ChannelReading {
  channel: WifiChannel;
  dbm: number; // signed dBm for this channel (less negative = more noise)
}

export interface NoiseProfile {
  id: string;
  stressStateLabel: string; // association to stress state (Req 4.9)
  waitIntervalMs: number; // 0-60000 (Req 4.2, 4.3)
  rawDriverOutput: string; // always retained (Req 4.5)
  // One signed-dBm reading per parsed WiFi channel. Empty + parseError set on parse failure.
  channelReadings: ChannelReading[]; // per-channel map (Req 4.4, 4.9)
  parseError?: string; // present iff zero channels parsed (Req 4.5)
  sequenceLog: SequenceCommandLog[]; // the four sequence commands + outcomes
  measuredAt: number;
}

// Discriminated outcome of one Noise_Measurement_Sequence (Req 4.4-4.7, 4.10, 4.11).
// Mirrors the design's `MeasurementOutcome`, plus a VALIDATION_ERROR path for an
// out-of-range Wait_Interval, which is rejected before any command runs (Req 4.10).
export type MeasurementOutcome =
  // >=1 channel parsed from get_noise output (Req 4.4, 4.6).
  | { kind: "PROFILE"; profile: NoiseProfile }
  // get_noise returned output but zero channels parsed; raw output retained (Req 4.5).
  | { kind: "PARSE_ERROR"; profile: NoiseProfile }
  // set_noise 1 or get_noise failed (non-zero exit / TIMED_OUT / TRANSPORT_ERROR);
  // no profile / no parsed value produced (Req 4.7, 4.11). set_noise 0 still sent (Req 4.8).
  | { kind: "MEASURE_FAILED"; reason: string }
  // Wait_Interval outside [0, 60000] ms; nothing executed (Req 4.10, 4.3).
  | { kind: "VALIDATION_ERROR"; reason: string };

// ----- Per-channel desense comparison (Req 4.14-4.16) -----

export interface ChannelDifference {
  channel: WifiChannel;
  baselineDbm: number;
  stressedDbm: number;
  signedDifferenceDb: number; // stressed - baseline (Req 4.14)
  affected: boolean; // stressed strictly > baseline => more noise (Req 4.15)
}

export interface DesenseReport {
  perChannel: ChannelDifference[]; // one entry per channel present in both profiles (Req 4.14)
  affectedChannels: ChannelDifference[]; // subset where stressed dBm strictly > baseline (Req 4.15)
  desenseDetected: boolean; // true iff affectedChannels non-empty; else "no desense" (Req 4.16)
}

// ----- Clock tree & subsystems (Req 5) -----

export interface ClockDomain {
  name: string;
  subsystemId: string;
  fundamentalHz: number;
  // harmonics derived as fundamentalHz * n; matched up to and including the 5th harmonic
  maxHarmonicOrder: number; // >= 5 per Req 5.1
}

export interface ClockTree {
  domains: ClockDomain[];
  source: "USER_PROVIDED";
}

// One library entry. Values come from per-project EXTRACTION (Req 1.10, 1.11), not constants.
export interface Subsystem {
  id: string;
  name: string; // extracted subsystem name (project-specific spelling)
  startCommands: string[]; // extracted on-device start command(s); empty only for the baseline entry
  stopCommand: string | null; // extracted stop command; null for baseline and sequence-based subsystems
  sequenceBased: boolean; // true => extracted stress shape is a multi-command setup-and-play sequence
  // (no start/stop pair); handled generically (Req 5.8)
  isBaseline: boolean; // true for the idle (Power On) entry; excluded from isolation (Req 5.2)
}

// The per-project Subsystem_Stress_Library produced by Document_Interpreter.extractLibrary.
// There is no canonical/hardcoded library; entries are extracted at runtime and user-confirmed.
export interface SubsystemStressLibrary {
  id: string;
  entries: Subsystem[]; // ordered as extracted; library order is the deterministic tie-break (Req 5.4)
  confirmationStatus: "PENDING" | "CONFIRMED"; // isolation uses it only when CONFIRMED (Req 1.12, 5.2)
  sourceDocumentRef: string; // the Stress_Command_Document it was extracted from
}

// Output of library extraction: the extracted library plus low-confidence entries to clarify (Req 1.13)
export interface LibraryExtractionResult {
  library: SubsystemStressLibrary; // confidently extracted entries (Req 1.10, 1.11)
  needsClarification: LowConfidenceEntry[]; // Req 1.13: flagged, not used until resolved
  confirmationStatus: "PENDING" | "CONFIRMED"; // isolation gated on CONFIRMED (Req 1.12, 5.2)
}

export interface LowConfidenceEntry {
  reason:
    | "SUBSYSTEM_WITHOUT_COMMAND"
    | "COMMAND_WITHOUT_SUBSYSTEM"
    | "COMMAND_AMBIGUOUS_SUBSYSTEM";
  subsystemName?: string; // named subsystem with no command
  command?: string; // command with zero / multiple subsystem association
  detail: string; // human-readable explanation surfaced for clarification (Req 1.13)
}

export interface ChannelMargin {
  channel: WifiChannel;
  marginDb: number; // subsystem dBm - baseline dBm on this channel (>=3 => affected)
}

export interface SubsystemCandidate {
  subsystem: Subsystem;
  marginDb: number; // max per-channel margin (subsystem - baseline) (Req 5.3, 5.4)
  affectedChannels: ChannelMargin[]; // channels where subsystem exceeds baseline by >=3 dB (Req 5.3)
  supportingProfile: NoiseProfile;
  matchedBy: "CLOCK_TREE" | "ISOLATION";
}

export interface NotEvaluatedSubsystem {
  subsystem: Subsystem;
  status: "NOT_STRESSED"; // stress command failed while DUT remained reachable (Req 5.7)
}

// ----- Mitigation & verification (Req 6, 7) -----

export interface SoftwareChange {
  id: string;
  targetSubsystemId: string; // (Req 6.2)
  applyCommands: string[]; // applied over ADB (Req 6.4)
  expectedEffect: string; // expected effect on Noise_Profile (Req 6.2)
  approvalStatus: "PENDING" | "APPROVED" | "REJECTED"; // (Req 6.3, 6.5)
  applyStatus: "NOT_APPLIED" | "APPLIED" | "FAILED"; // (Req 6.5-6.7)
  leftInPreChangeState?: boolean | "UNKNOWN"; // (Req 6.6, 6.7)
  applyResultLog?: AdbResult[];
}

export interface ApplyResult {
  change: SoftwareChange;
  reported: boolean; // false => fallback notification used (Req 6.8)
}

export interface ChannelVerification {
  channel: WifiChannel;
  baselineDbm: number;
  newDbm: number;
  signedDifferenceDb: number; // baseline - new (Req 7.2)
  wasPreviouslyAffected: boolean;
}

export interface VerificationResult {
  baselineProfile: NoiseProfile; // (Req 7.7)
  appliedChange: SoftwareChange;
  postChangeProfile: NoiseProfile | null; // null when UNVERIFIED (Req 7.6)
  previouslyAffected: WifiChannel[]; // channels flagged during desense detection
  perChannel: ChannelVerification[]; // one entry per channel; null/empty when UNVERIFIED (Req 7.2)
  classification: VerificationClass; // per-channel rules (Req 7.3-7.6)
}

export type VerificationClass =
  | "EFFECTIVE"
  | "NEUTRAL"
  | "INEFFECTIVE"
  | "UNVERIFIED";

// ----- Session record & report (Req 8) -----

export type StageName =
  | "INTERPRETATION"
  | "CONNECTION_VERIFICATION"
  | "EXECUTION"
  | "MEASUREMENT"
  | "SOURCE_IDENTIFICATION"
  | "MITIGATION"
  | "VERIFICATION";

export interface StageRecord {
  stage: StageName;
  order: number; // execution order index (Req 8.2)
  adbCommands: string[]; // executed ADB commands for this stage (Req 8.2)
  capturedOutput: string[]; // parallel to adbCommands
  exitStatus: "SUCCESS" | "FAILURE"; // stage-level outcome (Req 8.2)
}

export interface SessionReport {
  stages: StageRecord[]; // ordered by execution (Req 8.2)
  stressPlan: StressPlan | null;
  baselineProfile: NoiseProfile | "NOT_AVAILABLE"; // (Req 8.4)
  identifiedSource: SubsystemCandidate | "NOT_AVAILABLE"; // (Req 8.4)
  softwareChanges: SoftwareChange[]; // each with target + result, in order attempted (Req 8.3)
  postChangeProfile: NoiseProfile | "NOT_AVAILABLE"; // (Req 8.4)
  verificationResults: VerificationResult[];
}

// ----- Host-shell transport quoting (Req 9.8, 9.9, 9.10; Design Property 43) -----

// The host shell that launches `adb` on the machine running the Agent. The
// Agent is developed on the macOS Development_Host (POSIX `sh`) but runs
// end-to-end on the Windows_Test_Host, where the host shell may be `cmd.exe`
// or PowerShell. `Deterministic_Helper.buildInvocation` is parameterized by
// this mode so the on-device command - especially an `iwpriv` payload with
// embedded double quotes - survives the host shell and reaches the device-side
// `sh` byte-for-byte intact (Req 9.8, 9.9). The device-side `; echo __RC__$?`
// marker is always interpreted by the device shell, never the host shell.
export type HostShellMode = "posix" | "cmd" | "powershell";

// ----- Kiro / transport seam types (Req 2.7) -----

// The injected Kiro command-execution abstraction. In production this is backed
// by Kiro's command-execution interface; in tests it is a mock command runner.
export interface KiroCommandRunner {
  exec(invocation: string, timeoutMs: number): KiroExecResult; // runs adb on the Windows host
}

export interface KiroExecResult {
  stdout: string;
  stderr: string;
  hostExitCode: number | null; // null when Kiro terminated the invocation on timeout
  timedOut: boolean;
}

export interface AdbResult {
  onDeviceCommand: string; // the dtest/iwpriv command that was transported
  transportedAs: string; // the full adb shell invocation run via Kiro cmd-exec
  stdout: string; // device stdout with the __RC__ marker stripped
  stderr: string;
  deviceExitStatus: number | null; // parsed from __RC__ marker; null => transport error / marker missing
  outcome: "COMPLETED" | "TIMED_OUT" | "TRANSPORT_ERROR";
  startedAt: number;
  finishedAt: number;
}

export type ConnectionStatus =
  | { kind: "OK"; serial: string }
  | { kind: "NOT_CONNECTED" }
  | { kind: "UNAUTHORIZED" }
  | { kind: "MULTIPLE_DEVICES"; serials: string[] }
  | { kind: "TIMED_OUT" };
