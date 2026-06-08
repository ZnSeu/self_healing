# Implementation Plan: RF Noise Stress Agent

## Overview

This plan implements the RF Noise Stress Agent as a Kiro-native, hybrid capability in **TypeScript**, with **fast-check** for property-based testing (both are referenced in the design). The agent is realized as three things working together: (1) **Kiro's interfaces** (command execution, file reading, user input/approval), (2) **Kiro reasoning** (NL translation, library-extraction judgement, mitigation proposal — not unit-coded algorithms), and (3) a small pure **`Deterministic_Helper`** that performs the mechanical pieces (invocation construction + single-quote quoting, `__RC__` exit-status parsing, per-channel noise parsing, and the per-channel comparison/classification/ranking math).

The build order follows the dependency structure of the design: shared data models first; then the pure `Deterministic_Helper` (the property-tested surface that almost everything depends on); then the `ADB_Executor` that runs `adb` **through an injected `KiroCommandRunner`** (backed by Kiro's command-execution interface) and delegates construction/parsing to the helper; then each subsystem (`Document_Interpreter` incl. runtime library extraction, `Noise_Profiler`, per-channel desense, `Source_Identifier`, `Mitigation_Planner`, `Verifier`, Session reporting); and finally the `Agent` orchestrator that wires everything together behind its three approval gates (plan approval, **library confirmation**, software-change approval).

There is **no hardcoded canonical `Subsystem_Stress_Library`**. The library is *extracted at runtime* from the user's `Stress_Command_Document` by the `Document_Interpreter`, surfaced with a `needsClarification` list and a `confirmationStatus` gate, and used for isolation only after the user **confirms** it. The Piezo HVT table (Appendix A) is kept only as a non-normative example **test fixture**.

The single test seam is an **injected mock `KiroCommandRunner`** that returns synthetic `KiroExecResult`s (assembled into `AdbResult`s by the `Deterministic_Helper`), so the 43 correctness properties can each be exercised with a single property test running a minimum of 100 iterations. No component spawns a raw host process. Integration tests stub at the **Kiro-interface boundary** (command-execution, file-reading, user-input/approval) rather than spawning processes.

Conventions for this plan:
- Property tests are tagged `// Feature: rf-noise-stress-agent, Property {n}: {property_text}` and run `{ numRuns: 100 }` (minimum).
- All ADB interaction in property tests flows through the mock `KiroCommandRunner` (task 3.2); only the integration tests (task 13) exercise Kiro-interface I/O and timing.
- Test sub-tasks are marked optional with `*`. Core implementation sub-tasks are not optional and must be implemented.
- NL translation, library-extraction judgement, and mitigation proposal are **Kiro-reasoning**; their tasks implement only the **structural contracts** and the deterministic surrounding logic, and property tests assert structural guarantees only.
- Each task references the requirement clauses and/or design properties it implements.

## Tasks

- [x] 1. Set up project structure, tooling, and core data models
  - [x] 1.1 Initialize TypeScript project and test tooling
    - Create the project layout (`src/`, `test/`), `package.json`, `tsconfig.json` (strict mode)
    - Add and configure the test runner (Jest or Vitest) and `fast-check`
    - Add a `test` script and a `build`/typecheck script
    - _Requirements: foundation for all subsequent tasks_

  - [x] 1.2 Define core data model types and enums
    - In `src/types.ts`, define all shared types from the design: `ActionKind`, `ActionStatus`, `StressAction`, `UntranslatableItem`, `StressPlan`, `InterpretationResult`, `InterpretationError`, `IngestionReview`, `StressState`, `WifiChannel`, `ChannelReading`, `SequenceCommandLog`, `NoiseProfile`, `ChannelDifference`, `ChannelMargin`, `DesenseReport`, `ClockDomain`, `ClockTree`, `Subsystem`, `SubsystemStressLibrary` (with `sequenceBased` and `isBaseline` flags and preserved order), `LibraryExtractionResult` (`library`, `needsClarification`, `confirmationStatus`), `LowConfidenceEntry` (`reason`, `subsystemName?`, `command?`, `detail`), `SubsystemCandidate`, `NotEvaluatedSubsystem`, `SoftwareChange`, `ApplyResult`, `ChannelVerification`, `VerificationResult`, `VerificationClass`, `StageName`, `StageRecord`, `SessionReport`, plus the Kiro/transport seam types `KiroCommandRunner`, `KiroExecResult`, `AdbResult`, and `ConnectionStatus`
    - Keep this file pure type/interface declarations with no logic
    - _Requirements: 1, 3, 4, 5, 6, 7, 8 (data shapes); 2.7 (transport seam types)_

  - [ ]* 1.3 Create the Piezo HVT example library as a non-normative test fixture
    - In `test/fixtures/piezoExampleDocument.ts`, encode the Appendix A example **input document** (the Piezo HVT Stress Commands text) and the `SubsystemStressLibrary` it is expected to extract to (Power On baseline with `isBaseline=true` and no command; CPU/DDR/EMMC/MIC/LED/ACCEL(MLB)/ACCEL(MIC)/ALS start/stop pairs; Audio Playback as a `sequenceBased=true` multi-command sequence), preserving document order
    - This is example test input only — the agent never imports it as a built-in library; it exists to drive extraction tests (task 4.10) and integration tests (task 13)
    - _Requirements: Appendix A (non-normative); supports 1.10, 1.11_

- [x] 2. Implement the Deterministic_Helper (pure, property-tested surface)
  - [x] 2.1 Implement transport invocation construction, quoting, and __RC__ parsing
    - In `src/deterministicHelper.ts`, implement `buildInvocation(onDeviceCommand, serial)` producing `adb -s <serial> shell '<onDeviceCommand>; echo __RC__$?'` using **single-quote wrapping** so embedded double quotes (iwpriv payloads) survive both the host and device shells, and `dtest` commands are quoted the same uniform way
    - Implement `parseExecResult(onDeviceCommand, exec)` that assembles a uniform `AdbResult` from a `KiroExecResult`: strip/parse the trailing `__RC__<n>` token into `deviceExitStatus`, map `timedOut` to `TIMED_OUT`, and return `deviceExitStatus = null` with a `TRANSPORT_ERROR` outcome when the marker is absent
    - Pure functions only — no device or Kiro I/O
    - _Requirements: 2.7, 3.2, 4.1; Design Property 14_

  - [x] 2.2 Implement per-channel get_noise parsing
    - In `src/deterministicHelper.ts`, implement `parseNoise(rawDriverOutput)` returning either `{ channels: ChannelReading[] }` (one entry per parsed WiFi channel) or `{ parseError }` when zero channels parse; raw output is always retained by the caller
    - _Requirements: 4.4, 4.5, 4.6; Design Property 18_

  - [x] 2.3 Implement per-channel comparison, classification, and ranking math
    - In `src/deterministicHelper.ts`, implement `diffPerChannel(baseline, other)` (signed per-channel dBm differences over channels present in both), `affectedChannels(baseline, profile, marginDb)` (per-channel margin with threshold), `rankByMargin(candidates)` (descending max per-channel margin, ties by library order), and `classifyVerification(baseline, post, affected)` (`UNVERIFIED`/`EFFECTIVE`/`NEUTRAL`/`INEFFECTIVE`)
    - Pure, total functions of their inputs
    - _Requirements: 4.14, 4.15, 4.16, 5.3, 5.4, 7.2, 7.3, 7.4, 7.5, 7.6; Design Properties 23, 25, 27, 35, 36_

  - [ ]* 2.4 Write property test for transport construction and exit-status round-trip
    - **Property 14: The Deterministic_Helper constructs the transport invocation and round-trips the device exit status**
    - Generators: `dtest` and `iwpriv wlan0 driver "..."` commands (embedded double quotes), random device exit codes, marker-present/marker-absent synthetic `KiroExecResult`s
    - **Validates: Requirements 2.7, 3.2, 4.1**

  - [x] 2.5 Extend buildInvocation with host-shell-aware quoting for the Windows_Test_Host
    - In `src/deterministicHelper.ts`, extend `buildInvocation(onDeviceCommand, serial)` with an optional `hostShell` parameter (`type HostShellMode = "posix" | "cmd" | "powershell"`, default `"posix"`) so embedded double quotes in `iwpriv` payloads survive a `cmd.exe` / PowerShell host shell, OR emit an argv-style invocation (discrete `adb`, `-s`, `<serial>`, `shell`, single remote-command argument) that avoids host-shell re-parsing of the payload
    - Keep the device-side `; echo __RC__$?` marker semantics unchanged (the marker is interpreted by the device shell, not the host shell) and preserve the existing default POSIX single-quote behavior (task 2.1) when `hostShell="posix"`; this is the single place quoting is adjusted for Windows
    - _Requirements: 9.8, 9.9, 9.10; Design Property 43_

  - [ ]* 2.6 Write property test for transport quoting across host shells
    - **Property 43: Transport quoting preserves the on-device command across host shells**
    - Single fast-check property (min 100 iterations), tagged `// Feature: rf-noise-stress-agent, Property 43: Transport quoting preserves the on-device command across host shells`; generate on-device commands (`dtest` and `iwpriv wlan0 driver "..."` with embedded double quotes) paired with each `HostShellMode` (`posix` / `cmd` / `powershell`)
    - Assert the on-device command and its embedded double quotes arrive at the device shell byte-for-byte intact, the `; echo __RC__$?` marker remains device-side (not consumed or re-split by the host shell), and the selected serial is present
    - **Validates: Requirements 9.8, 9.9, 9.10, 2.7**

- [x] 3. Implement the ADB_Executor over an injected KiroCommandRunner
  - [x] 3.1 Implement the ADB_Executor (run / selectTarget / verifyConnection)
    - In `src/adbExecutor.ts`, implement an executor constructed with an injected `KiroCommandRunner` and the `Deterministic_Helper`: `run(onDeviceCommand, timeoutMs)` asks the helper to build the invocation, calls `runner.exec(invocation, timeoutMs)` (which runs `adb` through Kiro's command-execution interface), and delegates result/`__RC__` parsing to the helper to return a uniform `AdbResult`; `selectTarget(serial)` pins `-s <serial>`; `verifyConnection(timeoutMs=10000)` runs `adb devices` through the runner and maps state to `ConnectionStatus` (`OK`/`NOT_CONNECTED`/`UNAUTHORIZED`/`MULTIPLE_DEVICES`/`TIMED_OUT`)
    - The executor never spawns a raw host process and never constructs invocations or parses output itself — that is the helper's job
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.7, 3.2, 4.1_

  - [x] 3.2 Implement a mock KiroCommandRunner test seam
    - In `test/mockKiroCommandRunner.ts`, implement a recording/mock `KiroCommandRunner` whose `exec` returns scripted synthetic `KiroExecResult`s (stdout/stderr/`hostExitCode`/`timedOut`) and records every `adb` invocation it was asked to run, for use by all pure-logic property tests
    - This replaces any notion of a "mock ADB_Executor" or scripted `adb shell` stub: the substitution point is the Kiro command-runner
    - _Requirements: supports 2.7 (single test seam) for all subsequent property tests_

  - [ ]* 3.3 Write property test for connection-state mapping gating
    - **Property 8: ADB connection state maps deterministically to a decision** (only `OK` permits dispatch; all non-`OK` states dispatch zero actions)
    - Drive `verifyConnection` via the mock `KiroCommandRunner` returning synthetic `adb devices` states
    - **Validates: Requirements 2.1, 2.2, 2.3, 2.4**

- [x] 4. Implement the Document_Interpreter (interpretation + runtime library extraction)
  - [x] 4.1 Implement document parsing, classification, and plan construction
    - In `src/documentInterpreter.ts`, implement `interpret(doc)`: split into ordered content items, classify each as exactly one of `LITERAL_COMMAND` or `NL_INSTRUCTION`, preserve literal commands byte-for-byte, expand NL instructions into one or more ordered `Stress_Action`s (NL translation is Kiro-reasoning — implement the structural contract: ≥1 action positioned at the instruction's place), record `UntranslatableItem`s and mark the plan non-executable when present, and return a null plan with an interpretation error for empty/unparseable input
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.6, 1.9_

  - [x] 4.2 Implement human-readable plan rendering
    - In `src/documentInterpreter.ts`, implement `render(plan)` listing each `Stress_Action`'s execution position and on-device command/description in execution order
    - _Requirements: 1.7_

  - [x] 4.3 Implement runtime Subsystem_Stress_Library extraction with low-confidence flagging and confirmation gate
    - In `src/documentInterpreter.ts`, implement `extractLibrary(doc)` returning a `LibraryExtractionResult`. From the **same user-provided document**, identify each `Subsystem`, its command shape using the document's own names/spellings — a **start/stop command pair**, a **multi-command setup-and-play sequence** (`sequenceBased=true`, no stop command), or a **baseline/idle entry with no command** (`isBaseline=true`) — preserving document order. The library is extracted, never hardcoded; no canonical/example library is used as a source
    - Produce `needsClarification: LowConfidenceEntry[]` for each low-confidence item: a named subsystem with no associated on-device command (`SUBSYSTEM_WITHOUT_COMMAND`), or a command whose subsystem association is ambiguous — zero (`COMMAND_WITHOUT_SUBSYSTEM`) or more than one (`COMMAND_AMBIGUOUS_SUBSYSTEM`) — each with a human-readable `detail`; exclude these from the confidently-extracted entries until clarified
    - Set `confirmationStatus = "PENDING"` on extraction (extraction judgement is Kiro-reasoning; implement the structural contract and the deterministic flagging/gating)
    - _Requirements: 1.10, 1.11, 1.12, 1.13_

  - [ ]* 4.4 Write property test for order preservation and total classification
    - **Property 1: Interpretation preserves document order and totally classifies items**
    - **Validates: Requirements 1.1, 1.4**

  - [ ]* 4.5 Write property test for literal command preservation
    - **Property 2: Literal on-device commands are preserved unchanged**
    - **Validates: Requirements 1.2, 1.4**

  - [ ]* 4.6 Write property test for NL instruction expansion
    - **Property 3: Natural-language instructions expand to at least one action**
    - **Validates: Requirements 1.3, 1.4**

  - [ ]* 4.7 Write property test for untranslatable handling
    - **Property 4: Untranslatable instructions block execution and are retained**
    - **Validates: Requirements 1.6**

  - [ ]* 4.8 Write property test for plan rendering
    - **Property 5: Rendered plan lists every action's position and command in order**
    - **Validates: Requirements 1.7**

  - [ ]* 4.9 Write property test for empty/unparseable documents
    - **Property 6: Empty or unparseable documents produce no plan**
    - **Validates: Requirements 1.9**

  - [ ]* 4.10 Write property test for runtime library extraction and low-confidence flagging
    - **Property 41: Library extraction reflects the document and flags low-confidence entries** (command shapes preserved as given using the document's own names/spellings — start/stop, `sequenceBased`, `isBaseline`; named-subsystem-without-command and zero/multiple-subsystem-command recorded in `needsClarification` and excluded until clarified)
    - Generator: documents describing subsystems with a random mix of start/stop, sequence-based, and idle/baseline shapes using randomized non-Piezo names and command spellings, seeded with low-confidence items
    - **Validates: Requirements 1.10, 1.11, 1.13**

  - [ ]* 4.11 Write unit test for plan and extracted library presented in PENDING after ingestion
    - Verify the produced plan's `approvalStatus` is `PENDING` immediately after interpretation, and the extracted library's `confirmationStatus` is `PENDING` (presented for confirmation before any isolation)
    - _Requirements: 1.5, 1.12_

- [x] 5. Implement the Noise_Profiler (measurement sequence + per-channel parsing)
  - [x] 5.1 Implement the fixed Noise_Measurement_Sequence with wait-interval validation and unconditional stop
    - In `src/noiseProfiler.ts`, implement `measure(stressState, waitMs=200)`: validate `waitMs ∈ [0, 60000]` before any command (reject out-of-range, run nothing); execute `set_noise 1` → wait → `get_noise` → `set_noise 0`, each as an `iwpriv wlan0 driver "..."` on-device command with a 10s per-command timeout via `ADB_Executor`; parse `get_noise` output via the helper's `parseNoise`; produce no profile when `set_noise 1` fails; produce no parsed value when `get_noise` fails; always send `set_noise 0` in a `finally` block; tag the `NoiseProfile` with the stress-state label, the wait interval used, and the retained raw driver output
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 4.9, 4.10, 4.11_

  - [ ]* 5.2 Write property test for the fixed four-step sequence and ordering
    - **Property 15: The noise measurement sequence runs the fixed four steps in order**
    - **Validates: Requirements 4.1**

  - [ ]* 5.3 Write property test for valid wait-interval usage
    - **Property 16: Valid wait intervals are used as given**
    - **Validates: Requirements 4.3**

  - [ ]* 5.4 Write property test for out-of-range wait-interval rejection
    - **Property 17: Out-of-range wait intervals are rejected before any command runs**
    - **Validates: Requirements 4.10**

  - [ ]* 5.5 Write property test for per-channel parsing outcomes
    - **Property 18: Per-channel noise parsing yields a non-empty channel map or a parse error** (exercises the helper's `parseNoise` through the profiler)
    - Generator: driver outputs embedding N ≥ 0 random `(WiFi_Channel, signed dBm)` pairs, including N = 0
    - **Validates: Requirements 4.4, 4.5, 4.6**

  - [ ]* 5.6 Write property test for failed start producing no profile
    - **Property 19: A failed start produces no profile**
    - **Validates: Requirements 4.7**

  - [ ]* 5.7 Write property test for failed read producing no parsed value
    - **Property 20: A failed read produces no parsed value**
    - **Validates: Requirements 4.11**

  - [ ]* 5.8 Write property test for stop always being the final command
    - **Property 21: Stop is always the final command on every path** (success, start failure, read failure, parse failure)
    - **Validates: Requirements 4.8, 4.11**

  - [ ]* 5.9 Write property test for profile/stress-state association
    - **Property 22: Each profile is associated with its stress state and per-channel readings**
    - **Validates: Requirements 4.9**

  - [ ]* 5.10 Write unit test for default 200 ms wait interval
    - Verify the default `Wait_Interval` of 200 ms is used when none is specified
    - _Requirements: 4.2_

- [x] 6. Implement per-channel desense detection
  - [x] 6.1 Implement baseline-vs-stressed per-channel comparison
    - In `src/desense.ts`, implement `detectDesense(baseline, stressed)` using the helper's `diffPerChannel`/`affectedChannels`: for each channel present in both profiles compute `signedDifferenceDb = stressedDbm - baselineDbm`, mark a channel affected when stressed dBm is strictly greater than baseline dBm, and set `desenseDetected` true iff the affected set is non-empty
    - _Requirements: 4.14, 4.15, 4.16_

  - [ ]* 6.2 Write property test for per-channel desense detection
    - **Property 23: Per-channel desense detection reports per-channel differences and affected channels**
    - Generator: baseline/stressed profile pairs with overlapping channels straddling equality
    - **Validates: Requirements 4.14, 4.15, 4.16**

- [x] 7. Implement the Source_Identifier
  - [x] 7.1 Implement clock-tree harmonic matching
    - In `src/sourceIdentifier.ts`, implement `harmonicCandidates(tree, affectedChannels)`: flag a subsystem when any clock-domain fundamental or harmonic (up to and including the 5th) lies within 1% of the center frequency of any affected channel (`abs(freq - centerHz) <= 0.01 * centerHz`)
    - _Requirements: 5.1_

  - [x] 7.2 Implement per-channel isolation candidacy and affected-channel computation
    - In `src/sourceIdentifier.ts`, implement candidacy using the helper's `affectedChannels`: per-channel `marginDb = subsystemDbm - baselineDbm`, with a subsystem flagged candidate when `marginDb >= 3` on one or more channels
    - _Requirements: 5.3, 5.5_

  - [x] 7.3 Implement candidate ranking by maximum per-channel margin
    - In `src/sourceIdentifier.ts`, implement ranking using the helper's `rankByMargin`: order descending by maximum per-channel margin above baseline, breaking ties by `Subsystem_Stress_Library` order, attaching affected channels and supporting profiles
    - _Requirements: 5.4_

  - [x] 7.4 Implement the isolation driver over the confirmed extracted library with generic sequence handling
    - In `src/sourceIdentifier.ts`, implement `identify(baseline, clockTree, confirmedLibrary, stressDurationSec=30)`: when a clock tree is provided use the harmonic strategy; otherwise load from the **confirmed extracted** `Subsystem_Stress_Library` every entry that has a stress command, **excluding** the idle/baseline entry. Isolate each entry generically by its extracted command shape: a **start/stop** subsystem via `dtest` start → measure → stop (duration default 30s, range `[1, 3600]`), and a **sequence-based** subsystem via its extracted multi-command setup-and-play sequence with no stop argument — selected by the `sequenceBased` flag, NOT by any hardcoded subsystem name (e.g., not a special "Audio Playback" case). Record a subsystem whose stress command returns non-zero exit (DUT reachable) as `NOT_STRESSED` and continue; halt while preserving prior profiles when the DUT becomes unreachable mid-isolation (naming the subsystem under test). Report `noSourceFound` when no subsystem meets the 3 dB threshold on any channel
    - _Requirements: 5.2, 5.5, 5.6, 5.7, 5.8_

  - [ ]* 7.5 Write property test for clock-tree harmonic candidacy
    - **Property 24: Clock-tree candidates match an affected channel within 1%**
    - Generator: clock trees with random fundamentals/harmonic orders and affected-channel centers straddling the ±1% boundary
    - **Validates: Requirements 5.1**

  - [ ]* 7.6 Write property test for per-channel isolation 3 dB threshold
    - **Property 25: Per-channel isolation candidacy is the 3 dB threshold**
    - Generator: baseline/subsystem pairs straddling the 3 dB threshold
    - **Validates: Requirements 5.3, 5.5**

  - [ ]* 7.7 Write property test for library loading and generic per-subsystem-kind handling
    - **Property 26: Isolation loads the right library entries and handles each subsystem kind generically** (excludes idle/baseline; start/stop vs `sequenceBased` selected by flag, with arbitrary non-"Audio Playback" sequence names; `NOT_STRESSED` skip-and-continue)
    - Generator: confirmed libraries with the idle/baseline entry plus a random mix of start/stop and sequence-based entries (sequence-based with arbitrary non-Piezo names) and success/non-zero-exit outcomes
    - **Validates: Requirements 5.2, 5.7, 5.8**

  - [ ]* 7.8 Write property test for candidate ranking
    - **Property 27: Candidates are ranked by descending maximum per-channel margin** (ties broken by library order)
    - **Validates: Requirements 5.4**

  - [ ]* 7.9 Write property test for DUT loss mid-isolation
    - **Property 28: Loss of the DUT mid-isolation halts and preserves prior profiles**
    - **Validates: Requirements 5.6**

  - [ ]* 7.10 Write unit test for default isolation duration of 30 s
    - Verify the default isolation stress duration of 30 s is used when none is specified
    - _Requirements: 5.2_

- [x] 8. Implement the Mitigation_Planner
  - [x] 8.1 Implement software-change proposal (structural contract)
    - In `src/mitigationPlanner.ts`, implement `propose(candidate, baseline)`: always return at least one `Software_Change` targeting the candidate subsystem, carrying a non-empty target subsystem and a non-empty expected effect on the `Noise_Profile`; the planner never applies anything. The real-world efficacy of the proposal is Kiro-reasoning — implement only the structural contract
    - _Requirements: 6.1, 6.2_

  - [ ]* 8.2 Write property test for at least one targeted change per candidate
    - **Property 29: A candidate yields at least one targeted software change**
    - **Validates: Requirements 6.1**

  - [ ]* 8.3 Write property test for proposal carrying target and expected effect
    - **Property 30: Every proposal carries its target and expected effect**
    - **Validates: Requirements 6.2**

- [x] 9. Implement the Verifier
  - [x] 9.1 Implement per-channel verification classification
    - In `src/verifier.ts`, implement `classify(baseline, post, previouslyAffected)` delegating to the helper's `classifyVerification`: return `UNVERIFIED` on null/failed post profile; otherwise `EFFECTIVE` when new dBm is lower than baseline on every previously affected channel, `NEUTRAL` when new dBm equals baseline on every channel, and `INEFFECTIVE` when new dBm ≥ baseline on one or more previously affected channels
    - _Requirements: 7.3, 7.4, 7.5, 7.6_

  - [x] 9.2 Implement verify (re-enter state, per-channel diffs, traceable bundle)
    - In `src/verifier.ts`, implement `verify(stressState, baseline, waitMs, appliedChange, previouslyAffected)`: re-execute the same stress state with the same `Wait_Interval` via `Noise_Profiler`, report per-channel `signedDifferenceDb = baselineDbm - newDbm`, and record baseline, applied change, post-change per-channel profile, and classification together for traceability
    - _Requirements: 7.1, 7.2, 7.7_

  - [ ]* 9.3 Write property test for re-entering the same state and wait interval
    - **Property 34: Verification re-enters the same state and wait interval**
    - **Validates: Requirements 7.1**

  - [ ]* 9.4 Write property test for per-channel difference (baseline minus new)
    - **Property 35: Reported per-channel difference is baseline minus new**
    - **Validates: Requirements 7.2**

  - [ ]* 9.5 Write property test for total verification classification
    - **Property 36: Per-channel verification classification is total and follows the branch rules**
    - Generator: (baseline, post-or-failure, previously-affected) triples covering all-equal and partially-affected edges
    - **Validates: Requirements 7.3, 7.4, 7.5, 7.6**

  - [ ]* 9.6 Write property test for traceable verification bundle
    - **Property 37: Verification records a traceable bundle**
    - **Validates: Requirements 7.7**

  - [ ]* 9.7 Write unit test for INEFFECTIVE return offer
    - Verify an `INEFFECTIVE` result offers to return to source identification or mitigation planning
    - _Requirements: 7.5_

- [x] 10. Checkpoint - Ensure all subsystem tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [x] 11. Implement Session reporting
  - [x] 11.1 Implement the stage-ordered session record and report assembly
    - In `src/sessionReport.ts`, implement the `Session record` that is appended after each stage (stage name, execution order, executed ADB commands, per-command captured output, success/failure status), and `generateSessionReport()` that lists stages in execution order, lists multiple `Software_Change`s in attempt order with target and verification result, and always produces a summary marking absent items (`baselineProfile`, `identifiedSource`, `postChangeProfile`, etc.) as `NOT_AVAILABLE`
    - _Requirements: 8.1, 8.2, 8.3, 8.4_

  - [ ]* 11.2 Write property test for stage ordering and aligned commands/output
    - **Property 38: Stages are reported in execution order with aligned commands and output**
    - **Validates: Requirements 8.2**

  - [ ]* 11.3 Write property test for multiple software changes in attempt order
    - **Property 39: Multiple software changes are reported in attempt order with target and result**
    - **Validates: Requirements 8.3**

  - [ ]* 11.4 Write property test for always-produced summary with NOT_AVAILABLE marking
    - **Property 40: The summary is always produced with missing items marked not available**
    - Generator: sessions with randomly omitted source/change/profile fields and stages completed in random order
    - **Validates: Requirements 8.1, 8.4**

- [x] 12. Implement the Agent orchestrator and approval gates
  - [x] 12.1 Implement plan ingestion, plan-approval gate, and sequential stress execution
    - In `src/agent.ts`, implement `ingestDocument` (returns the plan + extracted library for review), `approveStressPlan`, and `runStressPlan`: enforce the plan-approval gate (dispatch zero actions unless the unmodified plan is `APPROVED`), dispatch actions sequentially in order (next only after current resolves or times out), capture output + device exit status per action, append completed actions to `StressState.completedActionIds`, and halt the remainder pending user direction on any failure kind (non-zero exit, transport error/unreachable, timeout). Also classify and report stress-command failures occurring outside active plan execution
    - _Requirements: 1.8, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7_

  - [x] 12.2 Implement the library-confirmation gate
    - In `src/agent.ts`, implement `confirmStressLibrary(libraryId)` and enforce it in `identifySource`: source identification by isolation must use **only the user-confirmed extracted library**; `identifySource` throws `LibraryNotConfirmedError` (dispatching zero subsystem stress commands) when the library's `confirmationStatus` is not `CONFIRMED`, and an unconfirmed/example library never dispatches any subsystem stress command
    - _Requirements: 1.12, 5.2_

  - [x] 12.3 Wire baseline/stressed measurement and desense into the Agent
    - In `src/agent.ts`, implement `measureBaseline` (idle/Power On, before any stress), `runStressPlan` integration, `measureStressed` (after plan completes), and `detectDesense`, proceeding automatically from a verified connection to baseline measurement and execution
    - _Requirements: 2.6, 4.12, 4.13, 4.14_

  - [x] 12.4 Implement the software-change approval gate and apply flow
    - In `src/agent.ts`, implement `proposeMitigation`, `approveSoftwareChange`, and `applySoftwareChange`: require explicit approval for that exact `changeId` (dispatch zero commands and report not-applied otherwise), apply over the ADB transport bounded to ≤30s, and on any failure kind (unreachable, >30s, non-zero exit) stop the apply, report `NOT_APPLIED`, and report whether the DUT was left in its pre-change state; use a fallback notification when primary reporting fails
    - _Requirements: 6.3, 6.4, 6.5, 6.6, 6.7, 6.8_

  - [x] 12.5 Wire source identification, verification, and report generation into the Agent
    - In `src/agent.ts`, implement `identifySource` (against the confirmed library via the gate), `verifyMitigation`, and `generateSessionReport` end-to-end against the subsystems, writing a `StageRecord` after each stage
    - _Requirements: 5.4, 7.1, 8.1, 8.2_

  - [ ]* 12.6 Write property test for plan-execution approval gate
    - **Property 7: Plan execution requires approval**
    - **Validates: Requirements 1.8**

  - [ ]* 12.7 Write property test for sequential, in-order execution
    - **Property 9: Stress plan execution is sequential and in order**
    - **Validates: Requirements 3.1**

  - [ ]* 12.8 Write property test for completed-action capture
    - **Property 10: Completed actions are captured with output and device exit status**
    - Generator: actions resolving within any timeout in `[1, 3600]` seconds (synthetic `KiroExecResult`s via the mock runner)
    - **Validates: Requirements 3.2**

  - [ ]* 12.9 Write property test for halt-on-failure
    - **Property 11: Any action failure halts the remainder and is reported**
    - Generator: synthetic `KiroExecResult`s assembled into `AdbResult`s spanning non-zero exit, transport error, and timeout
    - **Validates: Requirements 3.3, 3.6, 3.7**

  - [ ]* 12.10 Write property test for stress-command failure detection in all contexts
    - **Property 12: Stress-command failures are detected and reported in all contexts** (including setup/cleanup outside plan execution)
    - **Validates: Requirements 3.4**

  - [ ]* 12.11 Write property test for current stress state equals completed prefix
    - **Property 13: Current stress state equals the completed prefix**
    - **Validates: Requirements 3.5**

  - [ ]* 12.12 Write property test for software-change approval gate
    - **Property 31: Applying a software change requires explicit approval**
    - **Validates: Requirements 6.3, 6.5**

  - [ ]* 12.13 Write property test for apply-failure reporting
    - **Property 32: Apply failures report not-applied and pre-change state**
    - Generator: apply attempts failing by unreachable, >30s, and non-zero exit
    - **Validates: Requirements 6.6, 6.7**

  - [ ]* 12.14 Write property test for fallback notification on reporting failure
    - **Property 33: Reporting failure triggers a fallback notification**
    - **Validates: Requirements 6.8**

  - [ ]* 12.15 Write property test for source identification using only the confirmed extracted library
    - **Property 42: Source identification uses only the user-confirmed extracted library** (isolation dispatches subsystem stress commands only when `confirmationStatus` is `CONFIRMED`; any `PENDING` or example/illustrative library dispatches zero subsystem stress commands over the ADB transport)
    - Generator: extracted libraries with `confirmationStatus` of `PENDING` vs `CONFIRMED`, plus example/illustrative libraries, driven through the mock `KiroCommandRunner`
    - **Validates: Requirements 1.12, 5.2**

  - [ ]* 12.16 Write unit test for baseline-before-stress ordering
    - Verify the idle `Baseline_Noise_Profile` is measured before any `Stress_Action` and the stressed profile after
    - _Requirements: 4.12, 4.13_

- [ ] 13. Integration tests at the Kiro-interface boundary
  - [ ]* 13.1 Write integration test for documents read via Kiro's file-reading interface
    - Verify ingestion reads the `Stress_Command_Document` and `Clock_Tree` through a stubbed Kiro file-reading interface (the agent does not open files itself)
    - _Requirements: 1.14_

  - [ ]* 13.2 Write integration test for approvals via Kiro's user-input interface
    - Verify plan review, library confirmation, and software-change approval are gathered through a stubbed Kiro user-input and approval interface
    - _Requirements: 6.9_

  - [ ]* 13.3 Write integration test for connection verification timing
    - Verify connection verification completes within the 10s budget and a stalled mock `KiroCommandRunner` yields `TIMED_OUT`
    - _Requirements: 2.1, 2.5_

  - [ ]* 13.4 Write integration test for per-action timeout terminating the adb invocation
    - Verify a per-action timeout causes Kiro's command-execution interface (mock command runner) to terminate the `adb` invocation rather than spawning/killing a raw process
    - _Requirements: 3.6_

  - [ ]* 13.5 Write integration test for the end-to-end measurement sequence against a mock Kiro command runner
    - Run the four-command `Noise_Measurement_Sequence` against a mock `KiroCommandRunner` emitting a multi-channel `get_noise` block, with the `Deterministic_Helper` parsing real per-channel driver lines
    - _Requirements: 4.1, 4.4_

  - [ ]* 13.6 Write integration test for __RC__ extraction with iwpriv quoting
    - Verify `__RC__` exit-status marker extraction from real `adb shell` stdout (returned by the mock command runner) for an `iwpriv` command with embedded double quotes (host + device shell single-quote wrapping by the helper), including the transport-died (marker-missing) case
    - _Requirements: 3.2, 4.1_

  - [ ]* 13.7 Write integration test for dtest start/stop and generic sequence-based isolation against a mock Kiro command runner
    - Run a `dtest` start/stop isolation pair and a `sequenceBased` setup-and-play sequence (arbitrary non-Piezo name) against a mock `KiroCommandRunner`
    - _Requirements: 5.2, 5.8_

  - [ ]* 13.8 Write integration test for software-change apply timing
    - Verify applying a `Software_Change` completes within the 30s bound and terminates on overrun via the mock command runner
    - _Requirements: 6.4_

- [ ] 14. Final checkpoint - Ensure all tests pass
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 15. Windows test-host transfer, setup, and on-hardware validation
  - These sub-tasks run ON the `Windows_Test_Host` AFTER the project is transferred from the macOS `Development_Host`. This is where Kiro picks up once the spec + project arrive on Windows. The on-hardware sub-tasks require the physical Windows host plus a connected DUT, so they are validated there, NOT on the macOS dev machine.

  - [ ] 15.1 Transfer the spec folder and agent project to the Windows_Test_Host
    - Move the whole `.kiro` spec folder for rf-noise-stress-agent together with the `agent/` TypeScript project to the Windows_Test_Host via git or a zip that **excludes** `node_modules/` and `dist/` (those are platform-specific and rebuilt on Windows)
    - _Requirements: 9.2 (context), 9.4_

  - [ ] 15.2 Reinstall dependencies and verify the Node/npm toolchain on Windows
    - On the Windows_Test_Host, run `npm install` in the `agent/` project directory to recreate `node_modules` (do NOT copy `node_modules` from the Development_Host)
    - Verify Node.js v18+ and npm are available on the PATH (the project targets ES2022 / Node 22 type definitions)
    - _Requirements: 9.1, 9.2_

  - [ ] 15.3 Run typecheck and tests on the Windows_Test_Host
    - Run the project's typecheck script and the project's test script on Windows and confirm both pass before any end-to-end run against the DUT
    - _Requirements: 9.3_

  - [ ] 15.4 Confirm Kiro and the spec folder are present on Windows
    - Confirm Kiro is installed on the Windows_Test_Host and the full `.kiro` spec folder for rf-noise-stress-agent is present so Kiro has the spec context to run the Kiro-native Agent capability
    - _Requirements: 9.4_

  - [ ] 15.5 Confirm adb and an authorized DUT on Windows
    - Confirm ADB (Android platform-tools) is installed and on the PATH, and that the Android DUT shows as authorized via `adb devices` (USB debugging authorized) before any On_Device_Command is delivered
    - _Requirements: 9.5, 9.6_

  - [ ] 15.6 Implement and verify the Windows startup prerequisite gate
    - In the `Agent`, implement a startup prerequisite gate that checks, when the Agent starts on the Windows_Test_Host, for: Node.js 18+ on the PATH, installed project dependencies, ADB on the PATH, and an authorized DUT connected over USB; on any missing prerequisite, report the **specific** missing prerequisite to the user and dispatch **zero** `Stress_Action`s
    - This is an implementation + test item tied to the `Agent`; include a test asserting that each missing-prerequisite case reports that prerequisite and dispatches zero actions
    - _Requirements: 9.7_

  - [ ] 15.7 Validate Windows host-shell quoting on the real Windows + adb + DUT setup
    - Run the `__RC__` / `iwpriv` embedded-double-quote quoting integration test ON the real Windows_Test_Host + `adb` + DUT to confirm `buildInvocation`'s Windows host-shell-aware quoting (task 2.5) delivers the `iwpriv` payload with embedded double quotes intact and the `__RC__` marker parsed device-side
    - This MUST run on the physical Windows host (cmd.exe / PowerShell), not on macOS — host-shell parsing is not faithfully reproducible from the Development_Host; this is the real-host confirmation of Property 43
    - _Requirements: 9.8, 9.9, 9.10; Design Property 43 (real-host confirmation)_

- [ ] 16. Final on-hardware checkpoint - confirm Windows setup and quoting validated
  - Ensure the Windows prerequisite gate, typecheck/tests, and real-host quoting validation all pass on the Windows_Test_Host; ask the user if questions arise.

## Notes

- Tasks marked with `*` are optional test sub-tasks and can be skipped for a faster MVP; core implementation sub-tasks must be implemented.
- Each property test is a single fast-check property running a minimum of 100 iterations (`{ numRuns: 100 }`) and is tagged `// Feature: rf-noise-stress-agent, Property {n}: {property_text}`.
- The single test seam is the injected mock `KiroCommandRunner` (task 3.2); all 43 property tests drive DUT behavior through synthetic `KiroExecResult`s assembled into `AdbResult`s by the `Deterministic_Helper`. No task spawns a raw host process or relies on a scripted `adb shell` stub.
- There is no hardcoded canonical `Subsystem_Stress_Library`. It is extracted at runtime (task 4.3), surfaced with `needsClarification` and a `confirmationStatus` gate, and used for isolation only after the user confirms it (task 12.2). The Piezo HVT table is a non-normative example test fixture only (task 1.3).
- NL translation, library-extraction judgement, and mitigation proposal are Kiro-reasoning; their tasks implement only the structural contracts and the deterministic surrounding logic, and the corresponding property tests (3, 41, 29/30) assert structural guarantees only.
- Property tests are placed close to the implementation they validate to catch errors early; the orchestration properties (7, 9–13, 31–33, 42) live with the Agent (task 12), and reporting properties (38–40) with Session reporting (task 11).
- All 43 design properties are covered exactly once; integration tests (task 13) stub at the Kiro-interface boundary (command-execution, file-reading, user-input/approval). The host-shell-aware quoting (task 2.5) and its property (task 2.6, Property 43) generalize Property 14 across `posix`/`cmd`/`powershell`; the real-Windows confirmation of that quoting is an on-hardware item (task 15.7), not a property test.
- Task group 15 captures the macOS → Windows transfer, dependency reinstall, and on-hardware validation (Requirement 9). It is where Kiro resumes after the project lands on the `Windows_Test_Host`; its on-hardware sub-tasks (15.5, 15.7) and the prerequisite gate (15.6) require the physical Windows host + DUT and are validated there rather than on the macOS Development_Host.
- Each task references specific requirement clauses and/or design properties for traceability.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2"] },
    { "id": 2, "tasks": ["1.3", "2.1", "3.2", "4.1"] },
    { "id": 3, "tasks": ["2.2", "3.1", "4.2"] },
    { "id": 4, "tasks": ["2.3", "3.3", "4.3"] },
    { "id": 5, "tasks": ["2.4", "2.5", "5.1", "6.1", "7.1", "8.1", "9.1", "11.1", "12.1"] },
    { "id": 6, "tasks": ["2.6", "4.4", "4.5", "4.6", "4.7", "4.8", "4.9", "4.10", "4.11", "5.2", "5.3", "5.4", "5.5", "5.6", "5.7", "5.8", "5.9", "5.10", "6.2", "7.2", "8.2", "8.3", "9.2", "11.2", "11.3", "11.4", "12.2"] },
    { "id": 7, "tasks": ["7.3", "9.3", "9.4", "9.5", "9.6", "9.7", "12.3"] },
    { "id": 8, "tasks": ["7.4", "12.4"] },
    { "id": 9, "tasks": ["7.5", "7.6", "7.7", "7.8", "7.9", "7.10", "12.5"] },
    { "id": 10, "tasks": ["12.6", "12.7", "12.8", "12.9", "12.10", "12.11", "12.12", "12.13", "12.14", "12.15", "12.16", "13.1", "13.2", "13.3", "13.4", "13.5", "13.6", "13.7", "13.8"] },
    { "id": 11, "tasks": ["15.1"] },
    { "id": 12, "tasks": ["15.2", "15.4"] },
    { "id": 13, "tasks": ["15.3", "15.5", "15.6"] },
    { "id": 14, "tasks": ["15.7"] }
  ]
}
```
