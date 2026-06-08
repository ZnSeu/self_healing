# Design Document

## Overview

The RF Noise Stress Agent is a capability that runs *inside* Kiro on an RF engineer's Windows laptop. It is not a standalone packaged application: it is a spec-driven agent behavior that reasons over user-provided documents (a `Stress_Command_Document` and an optional `Clock_Tree`) and drives an Android Device Under Test (DUT) by delivering **on-device commands** to it over the ADB transport.

**ADB is only the transport.** The real work happens on the DUT: subsystem stress is performed by `dtest` invocations (for example, `dtest CPU_f_stress_rf start`) and noise is read by `iwpriv wlan0 driver "..."` invocations (for example, `iwpriv wlan0 driver "set_noise 1"`). The agent delivers each such `On_Device_Command` by wrapping it in `adb shell` and running the host `adb` executable **through Kiro's command-execution interface** (for example, `adb -s <serial> shell "dtest CPU_f_stress_rf start"`); the agent does not spawn raw host processes itself. Nothing in the agent's payload is itself an `adb` command; `adb` is the carrier, the `dtest`/`iwpriv` command is the cargo.

**The agent is Kiro-native and realized as a hybrid.** It runs *inside* Kiro and its behavior is realized through three things working together: (1) **Kiro's interfaces** — a command-execution interface that runs `adb` on the Windows host, a file-reading interface that ingests the `Stress_Command_Document` and `Clock_Tree`, and a user-input and approval interface that handles plan review, library confirmation, and software-change approval and delivers prompts and reports; (2) **the agent's own reasoning** — document interpretation, `Subsystem_Stress_Library` extraction, source-identification decisions, mitigation proposals, and report generation; and (3) a small **`Deterministic_Helper`** — the mechanical, pure pieces: constructing the `adb shell` invocation and its quoting, parsing the device-side `__RC__` exit-status marker, parsing the per-channel noise output, and computing the per-channel comparison and classification math.

The agent walks an RF desense investigation through seven stages:

1. **Interpret** the `Stress_Command_Document` into a reviewable, ordered `Stress_Plan` of on-device commands, and **extract** the per-project `Subsystem_Stress_Library` from that same document for user confirmation (Requirement 1).
2. **Verify** the DUT is connected and authorized over ADB before anything runs (Requirement 2).
3. **Execute** the `Stress_Plan` sequentially, delivering each on-device command over the ADB transport to drive the DUT into a stress state (Requirement 3).
4. **Measure and compare per WiFi channel** — measure an idle (Power On) `Baseline_Noise_Profile`, drive the stress state, re-measure under stress, and compare the stressed profile against the baseline channel by channel to decide whether stressing introduces extra noise (desense) (Requirement 4).
5. **Identify** the likely noise source via `Clock_Tree` harmonic analysis or by isolating each subsystem from the **user-confirmed extracted** `Subsystem_Stress_Library` and comparing per channel (Requirement 5).
6. **Mitigate** by proposing a `Software_Change`, gating it behind explicit user approval, and applying it over the ADB transport (Requirement 6).
7. **Verify** the mitigation by re-measuring per channel under the same stress state and classifying the result (Requirement 7).

The core desense detection flow inside stage 4 is **connect → measure idle baseline (per channel) → stress → re-measure (per channel) → compare per channel**. A `Session record` accumulates throughout, and the agent produces a stage-ordered debug report (Requirement 8).

The central design tension is that the agent mixes **pure reasoning logic** (parsing, classification, ranking, per-channel numeric comparison) with **Kiro-interface-mediated I/O** (running `adb` through Kiro's command-execution interface to deliver on-device commands, reading documents through Kiro's file-reading interface, gathering approvals through Kiro's user-input interface). The design isolates the pure logic — concentrated in the `Deterministic_Helper` — from the I/O so the logic can be exhaustively property-tested while the I/O is verified with focused integration and mock-based tests. Every component that touches the DUT does so only through the `ADB_Executor`, which itself runs `adb` through a single **injected Kiro command-runner** abstraction — the one place the design substitutes a mock for testing.

### Design Principles

- **Single ADB seam, mediated by Kiro.** All DUT interaction flows through `ADB_Executor`, which delivers on-device commands (`dtest`/`iwpriv`) by wrapping them in `adb shell` and running `adb` **through Kiro's command-execution interface** (modeled as an injected command-runner abstraction). No component spawns a raw host process itself. This makes connectivity handling, timeouts, output capture, and host-shell quoting uniform, and makes the rest of the system deterministic and testable.
- **Hybrid realization: Kiro interfaces + reasoning + a deterministic helper.** I/O is Kiro-interface-mediated (command execution, file read, user input/approval). Judgement is Kiro-reasoning (NL translation, library-extraction judgement, mitigation proposal). The mechanical, pure pieces live in the `Deterministic_Helper` (invocation construction + quoting, `__RC__` marker parsing, per-channel parsing, comparison/classification/ranking math, interpretation structure). This separation is what makes the logic property-testable.
- **The Subsystem Stress Library is extracted, not hardcoded.** The library is built per project by the `Document_Interpreter` extracting subsystems and their on-device stress commands from the user-provided `Stress_Command_Document` at runtime, and is used for isolation only after the user **confirms** it. There is no canonical or built-in library; the Piezo HVT table is one non-normative example input (Req 1.10–1.13, 5.2).
- **Approval gates are explicit and enforced in the orchestrator.** Three user actions are gated through Kiro's user-input and approval interface: executing a `Stress_Plan` (Req 1.8, 3.1), confirming the extracted `Subsystem_Stress_Library` (Req 1.12, 6.9), and applying a `Software_Change` (Req 6.3). The gate is a property of the `Agent`, not an honor-system convention inside subsystems.
- **Cleanup is unconditional.** `set_noise 0` is always sent to stop a measurement, on success or on any failure (Req 4.8, 4.11). This is modeled as a `try/finally` invariant in `Noise_Profiler`.
- **Comparison is per WiFi channel.** Every noise comparison — desense detection, isolation candidacy, and verification — operates channel by channel over the per-channel `Noise_Profile`, never on a single scalar (Req 4.14–4.16, 5.1–5.3, 7.2–7.5).
- **Nothing is silently dropped.** Untranslatable instructions, low-confidence library entries, parse errors, failed actions, skipped subsystems (`NOT_STRESSED`), and missing report items are all surfaced rather than discarded (Req 1.6, 1.13, 4.5, 5.7, 8.4).

## Architecture

The agent is organized as an orchestrator (`Agent`) coordinating six specialized subsystems plus the `Deterministic_Helper` (pure mechanical logic) and the `Kiro_Interfaces` (command execution, file read, user input/approval). There is no built-in library component: the `Subsystem_Stress_Library` is a runtime artifact the `Document_Interpreter` extracts from the user's document and the user confirms. All DUT-facing operations funnel through `ADB_Executor`, which runs `adb` on the Windows host through Kiro's command-execution interface to deliver on-device commands.

### Component Diagram

```mermaid
graph TB
    User[RF Engineer in Kiro]
    subgraph Kiro["Kiro on Windows Laptop"]
        KI[Kiro_Interfaces<br/>command-exec / file-read / user-input+approval]
        Agent[Agent<br/>Orchestrator + Approval Gates]
        DI[Document_Interpreter<br/>interprets plan + EXTRACTS library]
        NP[Noise_Profiler]
        SI[Source_Identifier]
        SSL[(Subsystem_Stress_Library<br/>extracted per project,<br/>user-confirmed)]
        MP[Mitigation_Planner]
        VER[Verifier]
        ADB[ADB_Executor<br/>single DUT seam<br/>runs adb via Kiro cmd-exec]
        DH[Deterministic_Helper<br/>quoting / __RC__ parse /<br/>per-channel parse / compare+classify]
        SESSION[(Session record)]
    end
    HostADB[adb.exe on Windows host]
    DUT[Android DUT over USB<br/>runs dtest / iwpriv]

    User -->|Stress_Command_Document,<br/>Clock_Tree, approvals,<br/>library confirmation| KI
    KI --> Agent
    Agent --> DI
    Agent --> NP
    Agent --> SI
    Agent --> MP
    Agent --> VER
    Agent --> SESSION

    DI -. reads doc via .-> KI
    DI -. Stress_Plan + extracted library .-> Agent
    DI -. produces .-> SSL
    NP --> ADB
    SI --> NP
    SI -->|uses CONFIRMED| SSL
    SI --> ADB
    MP --> ADB
    VER --> NP
    Agent --> ADB

    ADB -->|build invocation + parse| DH
    NP -->|per-channel parse| DH
    SI -->|compare / classify / rank| DH
    ADB -->|Kiro command-execution:<br/>adb -s serial shell "on-device cmd"| KI
    KI --> HostADB
    HostADB -->|USB| DUT
    Agent -->|plan review, library confirmation,<br/>proposals, report via Kiro user-input| KI
    KI -->|prompts + reports| User
```

### Stage Sequence Diagram

```mermaid
sequenceDiagram
    actor U as RF Engineer
    participant A as Agent
    participant DI as Document_Interpreter
    participant ADB as ADB_Executor
    participant NP as Noise_Profiler
    participant SI as Source_Identifier
    participant MP as Mitigation_Planner
    participant V as Verifier

    U->>A: Provide Stress_Command_Document
    A->>DI: interpret(document) [reads via Kiro file-read]
    DI-->>A: Stress_Plan of on-device cmds (+ untranslatable items)<br/>+ extracted Subsystem_Stress_Library (+ low-confidence entries)
    A->>U: Present Stress_Plan for review (Req 1.5)
    A->>U: Present extracted library for confirmation (Req 1.12)
    U->>A: Approve plan (Req 1.8) + confirm library (Req 1.12)

    A->>ADB: verifyConnection(10s) (Req 2.1)
    ADB-->>A: connected & authorized

    Note over A,NP: Measure idle baseline BEFORE stress (Req 4.12)
    A->>NP: measure(idle/Power On, waitInterval)
    NP->>ADB: adb shell iwpriv set_noise 1 / wait / get_noise / set_noise 0
    NP-->>A: Baseline_Noise_Profile (per channel)

    loop Each Stress_Action in order (Req 3.1)
        A->>ADB: deliver on-device cmd (adb shell), timeout=300s
        ADB-->>A: output + device exit status
        A->>A: record completed -> stress state (Req 3.5)
    end

    Note over A,NP: Re-measure under stress (Req 4.13)
    A->>NP: measure(stressState, waitInterval)
    NP->>ADB: adb shell iwpriv set_noise 1 / wait / get_noise / set_noise 0
    NP-->>A: stressed Noise_Profile (per channel)

    A->>A: compare baseline vs stressed PER CHANNEL (Req 4.14)
    alt some channel stressed dBm > baseline dBm (Req 4.15)
        A->>U: Desense detected + affected channels + signed diffs
    else no channel affected (Req 4.16)
        A->>U: No desense detected
    end

    A->>SI: identifySource(baseline, clockTree?, CONFIRMED Subsystem_Stress_Library)
    SI-->>A: ranked candidate subsystems + affected channels (Req 5.4)

    A->>MP: proposeChange(candidate)
    MP-->>A: Software_Change (target + expected effect)
    A->>U: Present proposal (Req 6.2)
    U->>A: Explicit approval (Req 6.3)
    A->>ADB: applyChange(<=30s) (Req 6.4)
    ADB-->>A: apply result

    A->>V: verify(stressState, baseline, waitInterval)
    V->>NP: re-measure same state + same wait (Req 7.1)
    NP-->>V: post-change Noise_Profile (per channel)
    V-->>A: per-channel classification (effective/neutral/ineffective/unverified)
    A->>U: Stage-ordered session report (Req 8.2)
```

### How the Agent Runs Inside Kiro and Transports On-Device Commands

The agent does not embed an ADB client library, it does not spawn raw host processes itself, and it never treats `adb` as the thing being tested. It runs as a Kiro agent capability and is realized as a **hybrid** of Kiro interfaces, agent reasoning, and a small `Deterministic_Helper`. Responsibilities split into three clear buckets:

- **Kiro-interface-mediated I/O** (the `Kiro_Interfaces`):
  - *Command-execution interface* runs the host `adb` executable on Windows. The agent asks Kiro to execute `adb -s <serial> shell <quoted-remote-command>`; Kiro launches the process and returns stdout, stderr, and the host exit code. The agent never calls the OS process API directly. `adb shell` is purely a **transport** that carries an on-device command (`dtest`/`iwpriv`) to the DUT and brings its output back.
  - *File-reading interface* ingests the `Stress_Command_Document` and the optional `Clock_Tree` (Req 1.14). The agent does not open files itself.
  - *User-input and approval interface* gathers `Stress_Plan` review (Req 1.5), `Subsystem_Stress_Library` confirmation (Req 1.12), and `Software_Change` approval (Req 6.3), and delivers all prompts and reports back to the engineer (Req 6.9).
- **Kiro-reasoning** (the agent's own model-driven judgement): interpreting the document into a `Stress_Plan`, **extracting** the `Subsystem_Stress_Library` and judging which entries are confidently extracted, source-identification decisions, mitigation proposals, and report narrative.
- **`Deterministic_Helper`** (pure, mechanical, non-reasoning): constructing the `adb shell` invocation and its host- and device-shell quoting; parsing the device-side `__RC__` exit-status marker; parsing the per-channel `get_noise` output; and computing the per-channel comparison, classification, ranking, and interpretation structure. None of this calls out to the device or to Kiro; it is the property-tested surface.

The `ADB_Executor` is a thin wrapper that ties the first and third buckets together: it asks the **injected Kiro command-runner** to run `adb`, and delegates invocation construction/quoting and exit-status/output parsing to the `Deterministic_Helper`. The rest of the system never sees raw process plumbing and never constructs `adb` invocations itself.

**Process invocation model (Windows host, via Kiro command-execution):**

- The executor takes an **on-device command** (e.g., `dtest CPU_f_stress_rf start` or `iwpriv wlan0 driver "set_noise 1"`) and the `Deterministic_Helper` resolves the transport template `adb -s <serial> shell <quoted-remote-command>`. The `-s <serial>` selector is always included once a target DUT is chosen (Req 2.4), so behavior is deterministic even when multiple devices are attached. The on-device command — not `adb` — is what actually runs on the DUT.
- **Quoting is the `Deterministic_Helper`'s responsibility.** On-device commands carry their own metacharacters that must survive two shells (the host shell that launches `adb`, and the device-side `sh` that `adb shell` starts). In particular, `iwpriv` payloads contain *embedded double quotes* (`iwpriv wlan0 driver "set_noise 1"`). On a POSIX host shell the helper wraps the remote command in **single quotes** for delivery (e.g., `adb -s <serial> shell 'iwpriv wlan0 driver "set_noise 1"'`) so the embedded double quotes reach the device intact, while `dtest` commands (no embedded quotes) are quoted the same uniform way. This quoting is applied only at the `ADB_Executor` boundary; upstream components pass the bare on-device command string.
- **Cross-platform host-shell quoting (Windows_Test_Host, Req 9.8–9.10).** The single-quote wrapping above is **POSIX-shell oriented**. The agent is developed on the macOS `Development_Host` but the end-to-end run happens on the Windows `Windows_Test_Host`, where the host shell that launches `adb` may be `cmd.exe` or PowerShell. Those shells do **not** treat `'...'` as quoting the way `sh`/bash does (`cmd.exe` passes single quotes through as literal characters, and PowerShell has its own single/double-quote rules), so a payload that is correct on macOS can arrive at the device mangled on Windows. What must hold regardless of host shell: `adb shell` forwards its argument string to the device-side `sh`, and the on-device command — **especially an `iwpriv` payload with embedded double quotes** — must reach that device shell **byte-for-byte intact**, with the trailing `; echo __RC__$?` marker still parsed by the device shell (not the host shell). The design keeps this concern in exactly **one place**: `Deterministic_Helper.buildInvocation`. The intent is host-shell-aware quoting: `buildInvocation` is parameterized by the target host-shell mode (POSIX `sh` / `cmd.exe` / PowerShell) and applies the escaping appropriate to that shell, or — preferably — uses an **argv-style invocation** that hands `adb`, `-s`, `<serial>`, `shell`, and the single remote-command argument as discrete arguments so the host shell never re-parses the payload at all; in both approaches the device-side `__RC__` marker semantics are unchanged. Because host-shell behavior is not faithfully reproducible from macOS, this quoting **must be validated on the real Windows + `adb` + DUT setup** (Req 9.10); see *Deployment and Test Host Setup* and the Testing Strategy integration tests.
- The executor hands that invocation to **Kiro's command-execution interface**, which runs `adb` as a host process and returns three outputs: **stdout**, **stderr**, and the **host process exit code**. The agent does not manage the child process itself.
- Because `adb shell` does not reliably propagate the *device-side* command's exit status on all Android versions, the `Deterministic_Helper` appends a device-side exit-status marker to the remote command and parses it back: the remote command is delivered as `<on-device-command>; echo __RC__$?` (inside the single-quoted wrapper). The trailing `__RC__<n>` token is stripped from the captured stdout and recorded as the **device-side exit status** of the `dtest`/`iwpriv` command. If the marker is absent (e.g., the transport died mid-command), the executor reports an ADB transport error rather than a normal exit status.
- **Timeouts** are requested on the host side through the Kiro command-execution interface, independent of any device-side behavior. Each call carries a timeout (10s for connection verification and for each `Noise_Measurement_Sequence` command per Req 2.1/4.1; default 300s and configurable 1–3600s for `Stress_Action`s per Req 3.2; ≤30s for applying a `Software_Change` per Req 6.4). On expiry the Kiro command-execution interface terminates the `adb` invocation (tearing down the transport) and the executor returns a `TIMED_OUT` outcome (Req 3.6).
- Every invocation returns a uniform `AdbResult` value object (defined below), assembled by the `Deterministic_Helper` from the Kiro command-execution result. Subsystems make decisions only from `AdbResult`; they never re-parse raw process state. This keeps the pure decision logic (halt-on-failure, parse, classify) testable against synthetic `AdbResult`s.

**Connection verification** runs `adb devices` through Kiro's command-execution interface (state list) rather than a shell command, so the executor can distinguish `device`, `unauthorized`, `offline`, absent, and multiple-attached states (Req 2.2–2.5) before any on-device command is delivered.

**Trust boundary.** The `Stress_Command_Document` and `Clock_Tree` are untrusted user content read through Kiro's file-reading interface. The `Document_Interpreter` treats literal on-device commands as opaque strings to preserve unchanged (Req 1.2) and does not expand shell metacharacters during interpretation; quoting/escaping for the host shell and device shell is applied only by the `Deterministic_Helper` at the `ADB_Executor` boundary so a crafted document cannot inject extra host commands.

## Components and Interfaces

Interfaces are expressed in TypeScript-style signatures for precision. They describe the logical contract, not a mandated implementation language; the agent capability itself is realized as Kiro behaviors (interface-mediated I/O and model reasoning) plus the pure-logic `Deterministic_Helper` module that these signatures describe.

### Agent (Orchestrator)

Owns the workflow, holds the three approval gates, and writes to the `Session record` after every stage. All user-facing prompts, approvals, and reports flow through Kiro's user-input and approval interface (Req 6.9).

```typescript
interface Agent {
  // Stage 1: produce and present plan + extract library; never auto-executes (Req 1.5, 1.8, 1.12)
  ingestDocument(doc: StressCommandDocument): IngestionReview; // plan + extracted library for review
  approveStressPlan(planId: string): void;           // gate for Req 3.1
  confirmStressLibrary(libraryId: string): void;     // gate for Req 1.12 / 5.2 (isolation uses confirmed only)

  // Stage 4 ordering: idle baseline BEFORE stress (Req 4.12), then stress, then re-measure (Req 4.13)
  measureBaseline(waitMs?: number): NoiseProfile;        // idle / Power On, per channel (Req 4.12)
  runStressPlan(planId: string): StressExecutionResult;  // Req 3.x
  measureStressed(stressState: StressState, waitMs?: number): NoiseProfile; // Req 4.13

  // Per-channel comparison + desense decision (Req 4.14-4.16)
  detectDesense(baseline: NoiseProfile, stressed: NoiseProfile): DesenseReport;

  identifySource(baseline: NoiseProfile, clockTree?: ClockTree): SourceIdentificationResult; // Req 5.x (uses confirmed library)
  proposeMitigation(candidate: SubsystemCandidate): SoftwareChange; // Req 6.1-6.2
  approveSoftwareChange(changeId: string): void;     // explicit gate for Req 6.3
  applySoftwareChange(changeId: string): ApplyResult; // Req 6.4-6.8
  verifyMitigation(changeId: string): VerificationResult; // Req 7.x

  generateSessionReport(): SessionReport;            // Req 8.x
}
```

- **Approval gates.** `runStressPlan` throws `NotApprovedError` unless `approveStressPlan` was called for an *unmodified* plan; `identifySource` throws `LibraryNotConfirmedError` unless `confirmStressLibrary` was called for the extracted library (Req 1.12, 5.2); `applySoftwareChange` throws unless `approveSoftwareChange` was called for that exact `changeId`. This makes Req 1.8, 1.12, and 6.3 enforceable invariants rather than prompts.
- **Baseline-first ordering.** `measureBaseline` runs with the DUT idle *before* any `Stress_Action` (Req 4.12); `measureStressed` runs after the plan completes (Req 4.13); `detectDesense` compares the two per channel (Req 4.14).
- **Halt-on-failure direction.** When a stage halts pending user direction (Req 3.3, 3.6, 3.7, 5.5, 5.6), the `Agent` exposes the partial state and waits; it does not auto-resume.

### Document_Interpreter

Pure transformation from document to plan, plus per-project extraction of the `Subsystem_Stress_Library`. Reads the document through Kiro's file-reading interface (Req 1.14); no ADB access. The structural transformation lives in the `Deterministic_Helper`; the judgement of which library entries are confidently extracted is Kiro-reasoning.

```typescript
interface DocumentInterpreter {
  interpret(doc: StressCommandDocument): InterpretationResult;
  render(plan: StressPlan): string; // human-readable, position + command per action (Req 1.7)

  // Per-project extraction of the Subsystem_Stress_Library from the same document (Req 1.10, 1.11, 1.13)
  extractLibrary(doc: StressCommandDocument): LibraryExtractionResult;
}

interface InterpretationResult {
  plan: StressPlan | null;           // null only when doc empty/unparseable (Req 1.9)
  untranslatable: UntranslatableItem[]; // Req 1.6
  error?: InterpretationError;       // Req 1.9
}

interface LibraryExtractionResult {
  library: SubsystemStressLibrary;        // confidently extracted entries (Req 1.10, 1.11)
  needsClarification: LowConfidenceEntry[]; // Req 1.13: flagged, not used until resolved
  confirmationStatus: "PENDING" | "CONFIRMED"; // isolation gated on CONFIRMED (Req 1.12, 5.2)
}

interface LowConfidenceEntry {
  reason: "SUBSYSTEM_WITHOUT_COMMAND" | "COMMAND_WITHOUT_SUBSYSTEM" | "COMMAND_AMBIGUOUS_SUBSYSTEM";
  subsystemName?: string;            // present when a named subsystem has no command
  command?: string;                  // present when a command has zero/multiple subsystem association
  detail: string;                    // human-readable explanation surfaced to the user (Req 1.13)
}
```

- Splits the document into ordered **content items**, classifies each as exactly one of `LITERAL_COMMAND` or `NL_INSTRUCTION` (Req 1.4).
- Literal on-device commands (e.g., `dtest` invocations) become a single `Stress_Action` with the command string preserved byte-for-byte (Req 1.2).
- Each natural-language instruction expands to one or more `Stress_Action`s (Req 1.3), inserted at the instruction's position so global ordering matches the document (Req 1.1).
- Items that cannot be translated are recorded in `untranslatable` and the plan is retained but marked non-executable until resolved (Req 1.6).
- Empty or unparseable documents yield `plan = null` and an error; no plan is produced (Req 1.9).
- **Library extraction (Req 1.10, 1.11).** From the *same* user-provided document, identifies each `Subsystem`, the on-device stress command(s) associated with it — whether a **start/stop command pair**, a **multi-command setup-and-play sequence**, or another command shape — and the **idle/baseline** entry that has no stress command. Names, command spellings, and structure come from the provided document, never from a fixed or example library; documents from different projects differ and the extraction adapts to each.
- **Low-confidence flagging (Req 1.13).** A content item that names a subsystem with **no** associated on-device command, or an on-device command whose subsystem association is **ambiguous** (associated with zero subsystems or with more than one), is recorded in `needsClarification`, marked not confidently extracted, and surfaced to the user; it is not used for isolation until the user resolves it.
- **Confirmation gate (Req 1.12).** The extracted library is presented to the user (through Kiro's user-input interface) for confirmation before any subsystem isolation; the library is not used for source identification until `confirmationStatus` is `CONFIRMED`. The example/illustrative library is never used unconfirmed.

### Deterministic_Helper

A small, pure, deterministic module that performs the mechanical, non-reasoning pieces of the system. It calls neither the device nor Kiro; it only transforms values. This is the property-tested surface.

```typescript
interface DeterministicHelper {
  // Transport construction + quoting (Req 2.7, 3.2, 4.1, 9.8-9.10)
  buildInvocation(onDeviceCommand: string, serial: string, hostShell?: HostShellMode /*="posix"*/): string;
  // -> adb -s <serial> shell '<onDeviceCommand>; echo __RC__$?'  (POSIX single-quote wrapping)
  // hostShell selects host-shell-aware quoting/argv assembly for the Windows_Test_Host
  // (posix | cmd | powershell) so embedded double quotes survive regardless of host shell (Req 9.8-9.10).

  // Parse a Kiro command-execution result into the uniform AdbResult (Req 2.7)
  parseExecResult(onDeviceCommand: string, exec: KiroExecResult): AdbResult;
  // strips/parses the __RC__ marker -> deviceExitStatus, or null + TRANSPORT_ERROR if absent

  // Per-channel noise parsing (Req 4.4, 4.5, 4.6)
  parseNoise(rawDriverOutput: string):
    | { channels: ChannelReading[] } | { parseError: string };

  // Per-channel comparison + classification math (Req 4.14-4.16, 5.1-5.4, 7.2-7.6)
  diffPerChannel(baseline: NoiseProfile, other: NoiseProfile): ChannelDifference[];
  affectedChannels(baseline: NoiseProfile, profile: NoiseProfile, marginDb: number): ChannelMargin[];
  rankByMargin(candidates: SubsystemCandidate[]): SubsystemCandidate[];
  classifyVerification(baseline: NoiseProfile, post: NoiseProfile | null, affected: WifiChannel[]): VerificationClass;
}
```

- **Pure/deterministic only.** Quoting, `__RC__` marker parsing, per-channel parsing, comparison, classification, ranking, and interpretation structure live here. They are total functions of their inputs — the reason 100+ iteration property tests are cheap and meaningful.
- **Host-shell-aware quoting (Req 9.8–9.10).** `buildInvocation` takes an optional `HostShellMode` (`type HostShellMode = "posix" | "cmd" | "powershell"`, default `"posix"`) so the same helper produces a payload that survives the `Windows_Test_Host` shell (`cmd.exe`/PowerShell) as well as the macOS `Development_Host` shell. This is the single place quoting is adjusted for Windows; its correctness on the real Windows host is verified by integration test (Req 9.10), since host-shell parsing is not faithfully reproducible from macOS.
- **Not here:** NL translation, library-extraction judgement, and mitigation proposal are **Kiro-reasoning**; command execution, file read, and user input are **Kiro-interface-mediated I/O**. The helper never performs I/O.

### ADB_Executor

The only DUT seam. Delivers on-device commands (`dtest`/`iwpriv`) over the ADB transport by running `adb` **through Kiro's command-execution interface** (modeled as an injected `KiroCommandRunner`), with invocation construction/quoting and exit-status/output parsing delegated to the `Deterministic_Helper`. Stateless except for the selected target serial.

```typescript
// The injected Kiro command-execution abstraction. In production this is backed by
// Kiro's command-execution interface; in tests it is a mock command runner.
interface KiroCommandRunner {
  exec(invocation: string, timeoutMs: number): KiroExecResult; // runs adb on the Windows host
}

interface KiroExecResult {
  stdout: string;
  stderr: string;
  hostExitCode: number | null;  // null when Kiro terminated the invocation on timeout
  timedOut: boolean;
}

interface AdbExecutor {
  // injected command runner backed by Kiro's command-execution interface
  constructor(runner: KiroCommandRunner, helper: DeterministicHelper);

  verifyConnection(timeoutMs?: number /*=10000*/): ConnectionStatus; // Req 2.x via adb devices through Kiro
  selectTarget(serial: string): void;                                // Req 2.4
  // Delivers one On_Device_Command (dtest/iwpriv) over the transport.
  // Helper builds: adb -s <serial> shell '<onDeviceCommand>; echo __RC__$?'
  // (single-quote wrapping so embedded double quotes survive); runner.exec runs it via Kiro;
  // helper parses the result + __RC__ marker into AdbResult.
  run(onDeviceCommand: string, timeoutMs: number): AdbResult;        // generic transport seam
}

type ConnectionStatus =
  | { kind: "OK"; serial: string }
  | { kind: "NOT_CONNECTED" }
  | { kind: "UNAUTHORIZED" }
  | { kind: "MULTIPLE_DEVICES"; serials: string[] }
  | { kind: "TIMED_OUT" };

interface AdbResult {
  onDeviceCommand: string;          // the dtest/iwpriv command that was transported
  transportedAs: string;            // the full adb shell invocation run via Kiro cmd-exec
  stdout: string;                   // device stdout with the __RC__ marker stripped
  stderr: string;
  deviceExitStatus: number | null;  // parsed from __RC__ marker; null => transport error / marker missing
  outcome: "COMPLETED" | "TIMED_OUT" | "TRANSPORT_ERROR";
  startedAt: number;
  finishedAt: number;
}
```

- `verifyConnection` runs `adb devices` through the injected Kiro command-runner and maps the output to a `ConnectionStatus`; the orchestrator decides whether to proceed (Req 2.1–2.5).
- `run` accepts a bare on-device command; the `Deterministic_Helper` applies host- and device-shell quoting and builds the invocation, the Kiro command-runner executes it with the requested host-side timeout (Kiro terminates the invocation on expiry), and the helper parses the `__RC__` marker into `deviceExitStatus` (the exit status of the `dtest`/`iwpriv` command, not of `adb`) (Req 2.7).
- Multi-device handling pins `-s <serial>` once a target is selected (Req 2.4); `adb devices` verification distinguishes connected/unauthorized/offline/absent/multiple states.
- A non-zero `deviceExitStatus`, `TIMED_OUT`, or `TRANSPORT_ERROR` is what downstream logic interprets as "failure" (Req 3.3, 3.4, 3.6, 3.7).

### Noise_Profiler

Runs the fixed `Noise_Measurement_Sequence` (each step an `iwpriv` on-device command delivered over the transport) and parses the result into **per-channel** readings. Uses `ADB_Executor`; contains the pure parser.

```typescript
interface NoiseProfiler {
  measure(stressState: StressState, waitMs: number /*=200*/): MeasurementOutcome; // Req 4.x
  // Pure parser: one get_noise read returns readings across all WiFi channels.
  // Succeeds when >=1 channel parses; fails only when zero channels parse.
  parseNoise(rawDriverOutput: string):
    | { channels: ChannelReading[] }   // one entry per parsed WiFi channel (>=1)
    | { parseError: string };          // zero channels parsed
}

interface ChannelReading {
  channel: WifiChannel;  // WiFi channel identifier
  dbm: number;           // signed dBm for this channel (less negative = more noise)
}

type MeasurementOutcome =
  | { kind: "PROFILE"; profile: NoiseProfile }       // Req 4.4, 4.6 (>=1 channel parsed)
  | { kind: "PARSE_ERROR"; profile: NoiseProfile }   // Req 4.5 (zero channels; raw retained)
  | { kind: "MEASURE_FAILED"; reason: string };      // Req 4.7, 4.11
```

- Validates `waitMs` against `[0, 60000]` before issuing any command; out-of-range is rejected with a validation error and no sequence runs (Req 4.10, 4.3).
- Executes exactly: `set_noise 1` → wait `waitMs` → `get_noise` → `set_noise 0`, each delivered as an `iwpriv` on-device command with a 10s per-command timeout (Req 4.1).
- **Assumption:** a single `get_noise` returns noise readings across the full set of WiFi channels in one output block; `parseNoise` splits that block into one `ChannelReading` per channel. If the device instead returned one channel per call, this requirement would be revised (noted in requirements Req 4).
- If `set_noise 1` fails, no profile is produced (Req 4.7); if `get_noise` fails, no parsed value is produced (Req 4.11).
- `set_noise 0` is sent unconditionally in a `finally` block after the sequence, whether it succeeded or failed (Req 4.8, 4.11).
- On `get_noise` success, `parseNoise` extracts one signed dBm value per WiFi channel; success ⇒ at least one channel parsed and no parse error (Req 4.6), failure ⇒ zero channels parse, parse error reported with raw output retained (Req 4.5).
- Associates the produced `NoiseProfile` (its per-channel map) with the `StressState` it was measured under (Req 4.9).

### Source_Identifier

Determines candidate noise sources by one of two strategies, comparing **per WiFi channel** against the baseline. Uses `Noise_Profiler`, `ADB_Executor`, and the **user-confirmed extracted** `Subsystem_Stress_Library`; the matching/ranking math is delegated to the `Deterministic_Helper`.

```typescript
interface SourceIdentifier {
  identify(
    baseline: NoiseProfile,
    clockTree: ClockTree | null,
    library: SubsystemStressLibrary, // MUST be the user-confirmed extracted library (Req 1.12, 5.2)
    stressDurationSec?: number /*=30*/
  ): SourceIdentificationResult; // Req 5.x

  // pure helpers (delegated to Deterministic_Helper)
  // Clock-tree match keys off the center frequencies of channels affected per channel (Req 5.1)
  harmonicCandidates(tree: ClockTree, affectedChannels: WifiChannel[]): SubsystemCandidate[];
  // Per-channel comparison: a channel is "affected" for a subsystem when its dBm
  // exceeds the baseline dBm on that channel by >= 3 dB (Req 5.3).
  affectedChannels(baseline: NoiseProfile, subsystemProfile: NoiseProfile): ChannelMargin[];
  rankByMargin(candidates: SubsystemCandidate[]): SubsystemCandidate[]; // Req 5.4
}

interface ChannelMargin {
  channel: WifiChannel;
  marginDb: number; // subsystem dBm - baseline dBm on this channel (>=3 => affected)
}

interface SourceIdentificationResult {
  candidates: SubsystemCandidate[];     // ranked desc by max per-channel margin (Req 5.4)
  notEvaluated: NotEvaluatedSubsystem[]; // NOT_STRESSED skips (Req 5.7)
  haltedAt?: Subsystem;                 // Req 5.6
  noSourceFound: boolean;               // Req 5.5
}

interface NotEvaluatedSubsystem {
  subsystem: Subsystem;
  status: "NOT_STRESSED"; // stress command failed while DUT remained reachable (Req 5.7)
}
```

- **Confirmed library only (Req 1.12, 5.2):** `identify` operates only on the user-confirmed extracted library; the orchestrator does not invoke it with an unconfirmed or example library.
- **Library loading (Req 5.2):** loads from the `Subsystem_Stress_Library` every entry that *has a stress command*, **excluding** the Power On baseline entry (which has no stress command and serves only as the idle baseline).
- **Clock_Tree strategy (Req 5.1):** flags a `Subsystem` as a candidate when any clock-domain fundamental or harmonic (up to and including the 5th) falls within 1% of the center frequency of *any WiFi channel on which the measured noise exceeds the baseline by ≥ 3 dB*. Matching is per affected channel.
- **Isolation strategy (Req 5.2–5.3, 5.8):**
  - For a subsystem whose extracted stress shape is a **start/stop pair**: run its start command → measure a per-channel `Noise_Profile` → run its stop command. Default duration 30s, configurable `[1, 3600]`.
  - For a **sequence-based** subsystem (one whose extracted stress shape is a multi-command setup-and-play sequence rather than a start/stop pair — Piezo HVT's Audio Playback is the example): run its extracted multi-command sequence, measure a per-channel `Noise_Profile` during the run, and stop by letting the sequence complete or via the device-specific teardown extracted for it (no `stop` argument) (Req 5.8). This is handled generically from the entry's `sequenceBased` flag and `startCommands`, not as a hardcoded subsystem name.
  - Compare the subsystem's profile to the baseline **channel by channel**; flag it a candidate when its dBm exceeds the baseline by ≥ 3 dB on **one or more** channels (Req 5.3).
- Candidates are ranked descending by **maximum per-channel margin** above baseline, ties broken by library order; each is reported with its affected channels and supporting profile (Req 5.4).
- No subsystem exceeds baseline by ≥ 3 dB on any channel ⇒ report none isolated and request direction (Req 5.5).
- DUT unreachable mid-isolation ⇒ halt, name the subsystem under test, preserve all profiles measured so far (Req 5.6).
- A subsystem whose stress command fails (non-zero exit) while the DUT remains reachable cannot be isolated ⇒ skip it, record it as `NOT_STRESSED` in `notEvaluated`, and continue (Req 5.7).

### Mitigation_Planner

Proposes a concrete `Software_Change`. Proposal is pure; applying goes through `Agent` → `ADB_Executor` behind the approval gate.

```typescript
interface MitigationPlanner {
  propose(candidate: SubsystemCandidate, baseline: NoiseProfile): SoftwareChange; // Req 6.1-6.2
}
```

- Always proposes at least one `Software_Change` for an identified candidate (Req 6.1).
- The proposal carries the target `Subsystem` and the expected effect on the `Noise_Profile` for presentation (Req 6.2).
- The planner never applies anything; `applySoftwareChange` (in `Agent`) is the sensitive action requiring explicit approval (Req 6.3) and is bounded to ≤30s (Req 6.4) with full failure handling (Req 6.5–6.8).

### Verifier

Re-measures after a change and classifies the outcome **per WiFi channel**. Uses `Noise_Profiler`; contains the pure classification.

```typescript
interface Verifier {
  verify(
    stressState: StressState,
    baseline: NoiseProfile,
    waitMs: number,
    appliedChange: SoftwareChange,
    previouslyAffected: WifiChannel[] // channels flagged affected during desense detection
  ): VerificationResult; // Req 7.x

  // pure classification over per-channel readings (Req 7.3-7.6)
  classify(
    baseline: NoiseProfile,
    post: NoiseProfile | null,        // null => measurement/parse failure
    previouslyAffected: WifiChannel[]
  ): VerificationClass;
}

type VerificationClass = "EFFECTIVE" | "NEUTRAL" | "INEFFECTIVE" | "UNVERIFIED";
```

- Re-runs the **same** stress state with the **same** `Wait_Interval` used for the baseline (Req 7.1).
- Reports, **per channel**, the new value, baseline value, and signed difference `baselineDbm - newDbm` (Req 7.2).
- Per-channel classification (Req 7.3–7.6):
  - `EFFECTIVE` ⇒ new dBm is *lower* than baseline on **every previously affected channel**.
  - `NEUTRAL` ⇒ new dBm *equals* baseline on **every channel**.
  - `INEFFECTIVE` ⇒ new dBm is *greater than or equal to* baseline on **one or more previously affected channels** (and offer to return to source identification or mitigation).
  - `UNVERIFIED` ⇒ measurement failure or parse error during verification (no post-change profile); never classified effective/neutral/ineffective (Req 7.6).
- Records baseline, applied change, post-change per-channel profile, and result together for traceability (Req 7.7).

## Data Models

```typescript
// ----- Plan & actions (Req 1, 3) -----
type ActionKind = "LITERAL_COMMAND" | "NL_INSTRUCTION";
type ActionStatus = "PENDING" | "COMPLETED" | "FAILED" | "TIMED_OUT" | "SKIPPED";

interface StressAction {
  id: string;
  index: number;                 // 0-based execution position (Req 1.1, 1.7)
  sourceItemIndex: number;       // position of originating content item in the document
  kind: ActionKind;              // exactly one (Req 1.4)
  command: string;               // literal preserved unchanged (Req 1.2)
  description: string;           // human-readable summary (Req 1.7)
  perActionTimeoutSec: number;   // default 300, range 1-3600 (Req 3.2)
  status: ActionStatus;
  capturedOutput?: string;       // stdout+stderr (Req 3.2)
  deviceExitStatus?: number | null;
  startedAt?: number;
  finishedAt?: number;
}

interface UntranslatableItem {
  sourceItemIndex: number;
  text: string;                  // the instruction that could not be translated (Req 1.6)
}

interface StressPlan {
  id: string;
  sourceDocumentRef: string;
  actions: StressAction[];       // ordered to match document (Req 1.1)
  untranslatable: UntranslatableItem[];
  approvalStatus: "PENDING" | "APPROVED";
  executable: boolean;           // false while untranslatable items unresolved (Req 1.6)
  createdAt: number;
}

// Current stress state = the ordered set of actions completed so far (Req 3.5)
interface StressState {
  planId: string;
  completedActionIds: string[];  // prefix of plan actually executed
  label: string;                 // stable key so the same state can be re-entered (Req 7.1)
}

// ----- Noise measurement, per channel (Req 4) -----
type WifiChannel = number; // WiFi channel identifier (e.g., 1, 6, 36, 149)

interface SequenceCommandLog {
  command: string;               // on-device command, e.g. iwpriv wlan0 driver "get_noise"
  result: AdbResult;
}

interface ChannelReading {
  channel: WifiChannel;
  dbm: number;                   // signed dBm for this channel (less negative = more noise)
}

interface NoiseProfile {
  id: string;
  stressStateLabel: string;      // association to stress state (Req 4.9)
  waitIntervalMs: number;        // 0-60000 (Req 4.2, 4.3)
  rawDriverOutput: string;       // always retained (Req 4.5)
  // One signed-dBm reading per parsed WiFi channel. Empty + parseError set on parse failure.
  channelReadings: ChannelReading[]; // per-channel map (Req 4.4, 4.9)
  parseError?: string;           // present iff zero channels parsed (Req 4.5)
  sequenceLog: SequenceCommandLog[]; // the four sequence commands + outcomes
  measuredAt: number;
}

// ----- Per-channel desense comparison (Req 4.14-4.16) -----
interface ChannelDifference {
  channel: WifiChannel;
  baselineDbm: number;
  stressedDbm: number;
  signedDifferenceDb: number;    // stressed - baseline (Req 4.14)
  affected: boolean;             // stressed strictly > baseline => more noise (Req 4.15)
}

interface DesenseReport {
  perChannel: ChannelDifference[];      // one entry per channel present in both profiles (Req 4.14)
  affectedChannels: ChannelDifference[]; // subset where stressed dBm strictly > baseline (Req 4.15)
  desenseDetected: boolean;             // true iff affectedChannels non-empty; else "no desense" (Req 4.16)
}

// ----- Clock tree & subsystems (Req 5) -----
interface ClockDomain {
  name: string;
  subsystemId: string;
  fundamentalHz: number;
  // harmonics derived as fundamentalHz * n; matched up to and including the 5th harmonic
  maxHarmonicOrder: number;      // >= 5 per Req 5.1
}

interface ClockTree {
  domains: ClockDomain[];
  source: "USER_PROVIDED";
}

// One library entry. Values come from per-project EXTRACTION (Req 1.10, 1.11), not constants.
interface Subsystem {
  id: string;
  name: string;                  // extracted subsystem name (project-specific spelling)
  startCommands: string[];       // extracted on-device start command(s); empty only for the baseline entry
  stopCommand: string | null;    // extracted stop command; null for baseline and sequence-based subsystems
  sequenceBased: boolean;        // true => extracted stress shape is a multi-command setup-and-play sequence
                                 //         (no start/stop pair); handled generically (Req 5.8)
  isBaseline: boolean;           // true for the idle (Power On) entry; excluded from isolation (Req 5.2)
}

// The per-project Subsystem_Stress_Library produced by Document_Interpreter.extractLibrary.
// There is no canonical/hardcoded library; entries are extracted at runtime and user-confirmed.
interface SubsystemStressLibrary {
  id: string;
  entries: Subsystem[];          // ordered as extracted; library order is the deterministic tie-break (Req 5.4)
  confirmationStatus: "PENDING" | "CONFIRMED"; // isolation uses it only when CONFIRMED (Req 1.12, 5.2)
  sourceDocumentRef: string;     // the Stress_Command_Document it was extracted from
}

// Output of library extraction: the extracted library plus low-confidence entries to clarify (Req 1.13)
interface LowConfidenceEntry {
  reason: "SUBSYSTEM_WITHOUT_COMMAND" | "COMMAND_WITHOUT_SUBSYSTEM" | "COMMAND_AMBIGUOUS_SUBSYSTEM";
  subsystemName?: string;        // named subsystem with no command
  command?: string;              // command with zero / multiple subsystem association
  detail: string;                // human-readable explanation surfaced for clarification (Req 1.13)
}

interface SubsystemCandidate {
  subsystem: Subsystem;
  marginDb: number;              // max per-channel margin (subsystem - baseline) (Req 5.3, 5.4)
  affectedChannels: ChannelMargin[]; // channels where subsystem exceeds baseline by >=3 dB (Req 5.3)
  supportingProfile: NoiseProfile;
  matchedBy: "CLOCK_TREE" | "ISOLATION";
}

interface ChannelMargin {
  channel: WifiChannel;
  marginDb: number;              // subsystem dBm - baseline dBm on this channel
}

// ----- Mitigation & verification (Req 6, 7) -----
interface SoftwareChange {
  id: string;
  targetSubsystemId: string;     // (Req 6.2)
  applyCommands: string[];       // applied over ADB (Req 6.4)
  expectedEffect: string;        // expected effect on Noise_Profile (Req 6.2)
  approvalStatus: "PENDING" | "APPROVED" | "REJECTED"; // (Req 6.3, 6.5)
  applyStatus: "NOT_APPLIED" | "APPLIED" | "FAILED";   // (Req 6.5-6.7)
  leftInPreChangeState?: boolean | "UNKNOWN";          // (Req 6.6, 6.7)
  applyResultLog?: AdbResult[];
}

interface ApplyResult {
  change: SoftwareChange;
  reported: boolean;             // false => fallback notification used (Req 6.8)
}

interface ChannelVerification {
  channel: WifiChannel;
  baselineDbm: number;
  newDbm: number;
  signedDifferenceDb: number;    // baseline - new (Req 7.2)
  wasPreviouslyAffected: boolean;
}

interface VerificationResult {
  baselineProfile: NoiseProfile;       // (Req 7.7)
  appliedChange: SoftwareChange;
  postChangeProfile: NoiseProfile | null; // null when UNVERIFIED (Req 7.6)
  previouslyAffected: WifiChannel[];   // channels flagged during desense detection
  perChannel: ChannelVerification[];   // one entry per channel; null/empty when UNVERIFIED (Req 7.2)
  classification: VerificationClass;   // per-channel rules (Req 7.3-7.6)
}

// ----- Session record & report (Req 8) -----
type StageName =
  | "INTERPRETATION" | "CONNECTION_VERIFICATION" | "EXECUTION"
  | "MEASUREMENT" | "SOURCE_IDENTIFICATION" | "MITIGATION" | "VERIFICATION";

interface StageRecord {
  stage: StageName;
  order: number;                 // execution order index (Req 8.2)
  adbCommands: string[];         // executed ADB commands for this stage (Req 8.2)
  capturedOutput: string[];      // parallel to adbCommands
  exitStatus: "SUCCESS" | "FAILURE"; // stage-level outcome (Req 8.2)
}

interface SessionReport {
  stages: StageRecord[];               // ordered by execution (Req 8.2)
  stressPlan: StressPlan | null;
  baselineProfile: NoiseProfile | "NOT_AVAILABLE";       // (Req 8.4)
  identifiedSource: SubsystemCandidate | "NOT_AVAILABLE"; // (Req 8.4)
  softwareChanges: SoftwareChange[];   // each with target + result, in order attempted (Req 8.3)
  postChangeProfile: NoiseProfile | "NOT_AVAILABLE";      // (Req 8.4)
  verificationResults: VerificationResult[];
}
```

## Noise Measurement and Per-Channel Desense Handling

The `Noise_Measurement_Sequence` is fixed and is the heart of every measurement (baseline, isolation, and verification all reuse it). Each step is an `iwpriv` on-device command delivered over the ADB transport:

1. **Validate** `waitMs ∈ [0, 60000]`. If invalid, reject with a range validation error and run nothing (Req 4.10).
2. `adb -s <serial> shell 'iwpriv wlan0 driver "set_noise 1"'` — start, 10s timeout. On failure: report and produce no profile, but still proceed to the unconditional stop (Req 4.7, 4.8). The single-quote wrapping preserves the embedded double quotes through both shells.
3. **Wait** `waitMs` milliseconds (default 200, Req 4.2; user override in range, Req 4.3) on the host between start and read.
4. `adb -s <serial> shell 'iwpriv wlan0 driver "get_noise"'` — read, 10s timeout. On failure: report, produce no parsed value, still stop (Req 4.11). **Assumption:** one `get_noise` returns readings across all WiFi channels in a single output block.
5. **Parse** the raw output into a per-channel map of `(WiFi_Channel → signed dBm)`. Success ⇒ at least one channel parses, yielding a `NoiseProfile` with `channelReadings` and no parse error (Req 4.4, 4.6). Failure ⇒ zero channels parse; parse error reported, raw output retained (Req 4.5).
6. `adb -s <serial> shell 'iwpriv wlan0 driver "set_noise 0"'` — stop. **Always sent** in a `finally` block regardless of earlier success or failure (Req 4.8, 4.11).

The produced profile is tagged with the `StressState` label it was measured under (Req 4.9), enabling verification to re-enter the identical state (Req 7.1).

### Per-channel desense detection

The core desense flow is **connect → measure idle baseline (per channel) → stress → re-measure (per channel) → compare per channel**:

- The `Baseline_Noise_Profile` is measured with the DUT **idle (Power On)** after connection verification and **before** any `Stress_Action` runs (Req 4.12).
- After the `Stress_Plan` executes and the DUT is in a stressed state, a second per-channel `Noise_Profile` is measured under that state (Req 4.13).
- For each WiFi channel present in **both** profiles, the agent reports the signed difference `stressedDbm - baselineDbm` (Req 4.14).
- A channel is **affected** when its stressed signed dBm is **strictly greater than** (less negative than) the baseline signed dBm — recall a higher (less negative) dBm means *more* noise (Req 4.15).
- If one or more channels are affected, the agent reports **desense detected** and lists each affected channel with its signed difference (Req 4.15). If no channel is affected, the agent reports **no desense detected** for that stress state (Req 4.16).

## Stress Execution Model

Execution is strictly **sequential** with no overlap (Req 3.1):

- The next `Stress_Action` (an on-device command delivered over the ADB transport) is dispatched only after the current one completes or its per-action timeout elapses.
- Per-action timeout defaults to 300s and is configurable per action in `[1, 3600]` seconds (Req 3.2).
- Each completed action's stdout/stderr and device-side exit status (parsed from the `__RC__` marker) are captured (Req 3.2) and the action is appended to `StressState.completedActionIds` so the current stress state is always known (Req 3.5).
- **Halt-on-failure pending user direction.** Any of the following halts dispatch of remaining actions and surfaces partial results to the user: non-zero device exit (Req 3.3), timeout (Kiro's command-execution interface terminates the `adb` invocation, tearing down the transport, Req 3.6), or DUT unreachable at dispatch time (Req 3.7). The orchestrator does not auto-resume.
- Failures of stress-related on-device commands *outside* active plan execution (setup/cleanup), where failure means non-zero device exit, ADB transport error, or timeout, are also reported with captured output (Req 3.4).

## ADB Connection Verification

Before any `Stress_Action` runs, `ADB_Executor.verifyConnection` inspects the host `adb devices` state (run through Kiro's command-execution interface) within a 10s budget (Req 2.1) and maps it to a `ConnectionStatus`:

- `device` for the target ⇒ `OK`, proceed.
- No device ⇒ `NOT_CONNECTED`: report "not reachable", run nothing (Req 2.2).
- `unauthorized` ⇒ `UNAUTHORIZED`: report "connection not authorized", run nothing (Req 2.3).
- More than one device and no target selected ⇒ `MULTIPLE_DEVICES`: prompt the user to select; run nothing until exactly one target is set (Req 2.4).
- Budget exceeded ⇒ `TIMED_OUT`: report "verification timed out", run nothing (Req 2.5).

Once a target serial is selected it is pinned via `-s <serial>` on all subsequent calls.

## Subsystem Stress Library (Extracted Per Project) — Piezo HVT Example

The `Subsystem_Stress_Library` is **not hardcoded and not canonical**. It is built per project by the `Document_Interpreter` **extracting** subsystems and their on-device stress commands from the user-provided `Stress_Command_Document` at runtime (Req 1.10, 1.11), and it is used for isolation only after the user **confirms** it (Req 1.12). Documents from different projects are similar but not identical — different subsystem names, command spellings, and structure — so there is no fixed table the agent relies on.

Extraction identifies, for each subsystem present in the document:

- its **stress shape** — a **start/stop command pair**, a **multi-command setup-and-play sequence** (`sequenceBased = true`, no `stop` argument), or another command shape; and
- the **idle/baseline** (Power On) entry, which has no stress command and establishes the `Baseline_Noise_Profile`.

Entries that cannot be confidently extracted are flagged for clarification rather than guessed (Req 1.13): a **named subsystem with no associated on-device command**, or an **on-device command whose subsystem association is ambiguous** (associated with zero subsystems, or with more than one). These low-confidence entries are surfaced to the user and are not used for isolation until resolved. The agent presents the extracted library (and its low-confidence list) for confirmation through Kiro's user-input interface; the example/illustrative library below is **never** used unconfirmed, and isolation always runs against the confirmed extracted library, never an example one.

**Illustrative example (non-normative): the Piezo HVT Stress Commands document.** The table below is **one example** of an input document and the library the agent would extract from it (Appendix A of the requirements). It is not the source of truth; it only illustrates the *shape* of an extraction result. Most subsystems here use a simple start/stop pair; Audio Playback is the example of a **sequence-based** subsystem (a generic category, not a special case in code).

| Subsystem (example) | `sequenceBased` | `isBaseline` | Start command(s) | Stop command |
|---|---|---|---|---|
| Power On (idle baseline) | false | **true** | (none) | (none) |
| CPU | false | false | `dtest CPU_f_stress_rf start` | `dtest CPU_f_stress_rf stop` |
| DDR | false | false | `dtest DDR_f_stress_rf start` | `dtest DDR_f_stress_rf stop` |
| EMMC | false | false | `dtest EMMC_f_stress_rf start` | `dtest EMMC_f_stress_rf stop` |
| Audio Playback (example of sequence-based) | **true** | false | `dtest audio_f_spkr_setup ALL` ; `dtest audio_f_spkr_set_gain ALL 13300 13300 2 201` ; `dtest audio_play_file /data/dfs/input_data/audio_files/music---.wav` | (none — completes / device teardown) |
| MIC | false | false | `dtest MIC_f_stress_rf start` | `dtest MIC_f_stress_rf stop` |
| LED | false | false | `dtest LED_f_stress_rf start` | `dtest LED_f_stress_rf stop` |
| ACCEL (MLB) | false | false | `dtest ACC_MLB_f_stress_rf start` | `dtest ACC_MLB_f_stress_rf stop` |
| ACCEL (MIC) | false | false | `dtest ACC_f_stress_rf start` | `dtest ACC_f_stress_rf stop` |
| ALS | false | false | `dtest ALS_f_stress_rf start` | `dtest ALS_f_stress_rf stop` |

All commands are on-device commands delivered over the ADB transport (e.g., `adb -s <serial> shell "dtest CPU_f_stress_rf start"`). The data model is the extracted `SubsystemStressLibrary` structure above: each `Subsystem` carries `startCommands`, an optional `stopCommand`, a `sequenceBased` flag (true for any subsystem whose extracted shape is a multi-command sequence — Audio Playback in this example), and an `isBaseline` flag (true only for the idle Power On entry). Library order — the order in which entries were extracted — is the deterministic tie-break for ranking (Req 5.4). For a different project these names and command spellings would differ, and the agent would extract them from that project's document.

## Source Identification Strategies

Two mutually exclusive strategies, selected by whether a `Clock_Tree` is provided. **Both compare per WiFi channel against the baseline.**

**1. Clock_Tree harmonic analysis (Req 5.1).** First compute the set of **affected channels** — channels whose measured noise exceeds the baseline by ≥ 3 dB. For each `ClockDomain`, compute its fundamental and harmonics (`fundamentalHz * n`, up to and including the 5th harmonic). A subsystem is a candidate if any of these frequencies is within 1% of the center frequency of *any affected channel*: `abs(freq - channelCenterHz) <= 0.01 * channelCenterHz`. This is pure and cheap.

**2. Subsystem isolation (Req 5.2–5.3, 5.7, 5.8).** With no `Clock_Tree`, load from the **user-confirmed extracted** `Subsystem_Stress_Library` **every entry that has a stress command, excluding Power On** (the idle baseline). Isolation never runs against an unconfirmed or example library (Req 1.12, 5.2). For each loaded subsystem:

- **Start/stop subsystems** (e.g., CPU, DDR, EMMC, MIC, LED, ACCEL, ALS in the Piezo HVT example): run the extracted start command → measure a per-channel `Noise_Profile` → run the extracted stop command, using the configurable duration (default 30s, range `[1, 3600]`).
- **Sequence-based subsystems** (any entry whose extracted stress shape is a multi-command setup-and-play sequence rather than a start/stop pair — `sequenceBased = true`; Piezo HVT's Audio Playback is the example): run the entry's extracted multi-command sequence, measure a per-channel `Noise_Profile` during the run, then stop by letting the sequence complete or via the device-specific teardown extracted for it — there is no `stop` argument (Req 5.8). This branch is selected generically from the `sequenceBased` flag, not by matching a hardcoded subsystem name.
- Compute per-channel margins `marginDb = subsystemDbm - baselineDbm`. The subsystem is a candidate when `marginDb >= 3` on **one or more** channels.

Both strategies feed a common ranking step that orders candidates by **maximum per-channel margin** descending, breaking ties by library order, and reports them with their affected channels and supporting profiles (Req 5.4). Edge handling: no subsystem exceeds baseline by ≥ 3 dB on any channel ⇒ report none + request direction (Req 5.5); DUT lost mid-run ⇒ halt, name the subsystem under test, preserve prior profiles (Req 5.6); a subsystem whose stress command returns a non-zero exit while the DUT stays reachable ⇒ skip, record as `NOT_STRESSED` in `notEvaluated`, continue (Req 5.7).

## Mitigation and Verification Flow with Approval Gates

```mermaid
sequenceDiagram
    actor U as RF Engineer
    participant A as Agent
    participant MP as Mitigation_Planner
    participant ADB as ADB_Executor
    participant V as Verifier

    A->>MP: propose(candidate, baseline)
    MP-->>A: SoftwareChange (target + expected effect)
    A->>U: Present proposal (Req 6.2)
    alt User rejects (Req 6.5)
        U->>A: Reject
        A->>U: Report change NOT_APPLIED
    else User approves (Req 6.3 gate)
        U->>A: Explicit approval
        A->>ADB: applyChange(commands, timeout<=30s) (Req 6.4)
        alt unreachable or >30s (Req 6.6)
            ADB-->>A: TIMED_OUT / TRANSPORT_ERROR
            A->>U: NOT_APPLIED + pre-change state status
        else non-zero exit (Req 6.7)
            ADB-->>A: exitStatus != 0
            A->>U: failure + NOT_APPLIED + pre-change state status
        else applied
            ADB-->>A: success
            A->>V: verify(sameStressState, baseline, sameWaitInterval, previouslyAffected) (Req 7.1)
            V-->>A: per-channel classification + per-channel signed diffs (Req 7.2-7.6)
            A->>U: result; if INEFFECTIVE offer return to ID/planning (Req 7.5)
        end
    end
    Note over A,U: If primary reporting fails, use fallback notification (Req 6.8)
```

Applying a `Software_Change` is the single most sensitive action: it is gated on explicit approval (Req 6.3), bounded to ≤30s (Req 6.4), and every non-happy path reports whether the DUT was left in its pre-change state (Req 6.6, 6.7). A failure of the primary reporting path itself triggers a fallback notification so the user is never left unaware that a change did not apply (Req 6.8).

## Session Reporting

The `Session record` is appended to after each stage, independent of whether a final summary has been generated (Req 8.2). The report:

- Lists every stage (interpretation, connection verification, execution, measurement, source identification, mitigation, verification) in **execution order**, each with its executed ADB commands, captured output, and success/failure status (Req 8.2).
- Produces a summary including the `Stress_Plan`, `Baseline_Noise_Profile`, identified source, applied `Software_Change`, post-change `Noise_Profile`, and verification result (Req 8.1).
- Reports multiple `Software_Change`s with their target subsystem and verification result, in the order attempted (Req 8.3).
- Always produces a summary even when a cycle ends without an identified source, applied change, or post-change profile, explicitly marking each missing item as `NOT_AVAILABLE` (Req 8.4).

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

These properties target the **pure logic** of the agent — concentrated in the `Deterministic_Helper` plus the structural parts of interpretation and extraction: document interpretation, per-project `Subsystem_Stress_Library` extraction and low-confidence flagging, on-device-command transport construction and exit-status parsing, per-channel noise parsing, wait-interval validation, sequencing, per-channel desense detection, harmonic matching, per-channel threshold/ranking, subsystem-library isolation coverage, the library-confirmation gate, per-channel verification classification, and report assembly. Kiro-interface-mediated I/O that does not vary meaningfully with input (running `adb` through Kiro's command-execution interface and the real 10s/30s host timeouts, reading documents through Kiro's file-reading interface, gathering approvals through Kiro's user-input interface) is covered by integration/stub tests in the Testing Strategy, not by these properties. All ADB interaction in property tests is driven through an **injected mock Kiro command-runner** that returns synthetic Kiro command-execution results (assembled into `AdbResult`s by the `Deterministic_Helper`), keeping the logic deterministic and cheap to run 100+ times.

### Property 1: Interpretation preserves document order and totally classifies items

*For any* `Stress_Command_Document` consisting of an ordered list of content items, the produced `Stress_Plan`'s actions, read in execution order, have non-decreasing originating-item positions (global order matches the document), and every content item is classified as exactly one of `LITERAL_COMMAND` or `NL_INSTRUCTION` (classification is total and mutually exclusive).

**Validates: Requirements 1.1, 1.4**

### Property 2: Literal on-device commands are preserved unchanged

*For any* content item classified as a literal on-device command (e.g., a `dtest` invocation), the corresponding `Stress_Action` contains the command string byte-for-byte identical to the input.

**Validates: Requirements 1.2, 1.4**

### Property 3: Natural-language instructions expand to at least one action

*For any* translatable natural-language instruction in the document, the interpretation produces one or more `Stress_Action`s positioned at that instruction's place in the execution sequence.

**Validates: Requirements 1.3, 1.4**

### Property 4: Untranslatable instructions block execution and are retained

*For any* `Stress_Command_Document` containing one or more instructions that cannot be translated, the result records every such instruction in the untranslatable list, marks the plan non-executable, and any attempt to execute dispatches zero `Stress_Action`s until the items are resolved.

**Validates: Requirements 1.6**

### Property 5: Rendered plan lists every action's position and command in order

*For any* `Stress_Plan`, the human-readable rendering contains, for each `Stress_Action`, its execution-sequence position and its on-device command (or action description), and these appear in execution order.

**Validates: Requirements 1.7**

### Property 6: Empty or unparseable documents produce no plan

*For any* document that is empty, whitespace-only, or otherwise unparseable, interpretation yields a null plan together with an interpretation error, and no `Stress_Plan` is produced.

**Validates: Requirements 1.9**

### Property 7: Plan execution requires approval

*For any* `Stress_Plan` whose approval status is not `APPROVED`, invoking execution dispatches zero `Stress_Action`s over the ADB transport.

**Validates: Requirements 1.8**

### Property 8: ADB connection state maps deterministically to a decision

*For any* `adb devices` state (no device, a single authorized device, an unauthorized device, multiple devices with no target selected), connection verification maps to the corresponding `ConnectionStatus` (`NOT_CONNECTED`, `OK`, `UNAUTHORIZED`, `MULTIPLE_DEVICES`), and only the `OK` mapping permits subsequent `Stress_Action` dispatch; all non-`OK` mappings dispatch zero actions.

**Validates: Requirements 2.1, 2.2, 2.3, 2.4**

### Property 9: Stress plan execution is sequential and in order

*For any* approved `Stress_Plan`, the actions are dispatched in exactly the plan's order with no overlap (each action's start is at or after the previous action's completion or timeout), and the next action is dispatched only after the current one resolves.

**Validates: Requirements 3.1**

### Property 10: Completed actions are captured with output and device exit status

*For any* `Stress_Action` that resolves within its per-action timeout (any timeout in `[1, 3600]` seconds), the agent records its captured output and the device-side exit status (parsed from the `__RC__` marker) against that action.

**Validates: Requirements 3.2**

### Property 11: Any action failure halts the remainder and is reported

*For any* approved `Stress_Plan` in which action *k* fails by any failure kind (non-zero device exit status, ADB transport error / DUT unreachable, or per-action timeout), no action after index *k* is dispatched, the failed action and its captured output are reported, and dispatch halts pending user direction.

**Validates: Requirements 3.3, 3.6, 3.7**

### Property 12: Stress-command failures are detected and reported in all contexts

*For any* `AdbResult` representing a stress-related on-device command, a non-zero device exit status, a transport error, or a timeout is classified as a failure and reported with its captured output, including when it occurs outside active plan execution (setup or cleanup).

**Validates: Requirements 3.4**

### Property 13: Current stress state equals the completed prefix

*For any* execution run that halts at any point, the recorded `StressState.completedActionIds` equals exactly the ordered prefix of actions that completed successfully before the halt.

**Validates: Requirements 3.5**

### Property 14: The Deterministic_Helper constructs the transport invocation and round-trips the device exit status

*For any* on-device command (including `dtest` invocations and `iwpriv wlan0 driver "..."` invocations that carry embedded double quotes) and any device-side exit code, the `Deterministic_Helper` produces a transport invocation of the form `adb -s <serial> shell '<on-device-command>; echo __RC__$?'` that (a) contains the original on-device command intact (embedded double quotes preserved by single-quote wrapping) and the selected serial, and (b) when parsing the result returned by the Kiro command-execution interface, recovers `deviceExitStatus` equal to the embedded device exit code when the `__RC__` marker is present, or `null` with a `TRANSPORT_ERROR` outcome when the marker is absent.

**Validates: Requirements 2.7, 3.2, 4.1**

### Property 15: The noise measurement sequence runs the fixed four steps in order

*For any* valid `Wait_Interval`, a measurement dispatches exactly the on-device commands `iwpriv wlan0 driver "set_noise 1"`, then (after the wait) `iwpriv wlan0 driver "get_noise"`, then `iwpriv wlan0 driver "set_noise 0"`, in that order, each carrying the 10-second per-command timeout.

**Validates: Requirements 4.1**

### Property 16: Valid wait intervals are used as given

*For any* user-specified `Wait_Interval` within `[0, 60000]` milliseconds, the measurement uses that exact value as the dwell between `set_noise 1` and `get_noise`, and the resulting `Noise_Profile` records it.

**Validates: Requirements 4.3**

### Property 17: Out-of-range wait intervals are rejected before any command runs

*For any* `Wait_Interval` less than 0 or greater than 60000 milliseconds, the `Noise_Profiler` rejects the request with a range validation error and dispatches zero commands of the `Noise_Measurement_Sequence`.

**Validates: Requirements 4.10**

### Property 18: Per-channel noise parsing yields a non-empty channel map or a parse error

*For any* `get_noise` driver output, parsing produces exactly one of: (a) a non-empty map of one `(WiFi_Channel → signed dBm)` entry for each WiFi channel present in the output, or (b) a parse error when zero channels can be parsed; when valid `(channel, signed dBm)` pairs are embedded in the output, each parsed entry equals its embedded value, and in both cases the raw driver output is retained in the `Noise_Profile`.

**Validates: Requirements 4.4, 4.5, 4.6**

### Property 19: A failed start produces no profile

*For any* measurement where `set_noise 1` fails (non-zero device exit or exceeds its 10-second timeout), the outcome is a measurement failure and no `Noise_Profile` is reported for that measurement.

**Validates: Requirements 4.7**

### Property 20: A failed read produces no parsed value

*For any* measurement where `get_noise` fails (non-zero device exit or exceeds its 10-second timeout), no parsed per-channel noise value is reported for that measurement.

**Validates: Requirements 4.11**

### Property 21: Stop is always the final command on every path

*For any* execution path of the measurement sequence — success, start failure, read failure, or parse failure — `iwpriv wlan0 driver "set_noise 0"` is dispatched as the final command of the sequence.

**Validates: Requirements 4.8, 4.11**

### Property 22: Each profile is associated with its stress state and per-channel readings

*For any* measurement taken under a given stress state, the produced `Noise_Profile` records that stress state's label and uses the parsed per-channel `(WiFi_Channel → signed dBm)` readings as the recorded measurement for that state.

**Validates: Requirements 4.9**

### Property 23: Per-channel desense detection reports per-channel differences and affected channels

*For any* baseline and stressed `Noise_Profile` pair, the desense report contains, for each WiFi channel present in **both** profiles, the signed difference computed as stressed dBm minus baseline dBm; the set of affected channels is exactly those channels whose stressed dBm is strictly greater than (less negative than) the baseline dBm; and desense is reported as detected when the affected set is non-empty and as "no desense detected" when it is empty.

**Validates: Requirements 4.14, 4.15, 4.16**

### Property 24: Clock-tree candidates match an affected channel within 1%

*For any* `Clock_Tree`, baseline profile, and measured profile, a `Subsystem` is flagged as a candidate exactly when at least one of its clock-domain fundamentals or harmonics (up to and including the 5th) lies within 1% of the center frequency of some WiFi channel on which the measured dBm exceeds the baseline dBm by at least 3 dB (within `[0.99·center, 1.01·center]`).

**Validates: Requirements 5.1**

### Property 25: Per-channel isolation candidacy is the 3 dB threshold

*For any* baseline and isolated-subsystem `Noise_Profile` pair, the subsystem is flagged a candidate exactly when its measured dBm exceeds the baseline dBm by at least 3 dB on one or more WiFi channels, its affected channels are exactly those channels meeting the 3 dB margin, and when no subsystem meets the threshold on any channel the candidate set is empty and "no source isolated" is reported.

**Validates: Requirements 5.3, 5.5**

### Property 26: Isolation loads the right library entries and handles each subsystem kind generically

*For any* confirmed `Subsystem_Stress_Library`, isolation loads every entry that has a stress command and **excludes the idle/baseline entry**; it isolates each **start/stop** subsystem via its start → measure → stop sequence and each **sequence-based** subsystem (any entry whose extracted shape is a multi-command setup-and-play sequence, identified generically by its `sequenceBased` flag rather than by a fixed subsystem name) via its extracted multi-command sequence with no stop argument; and any loaded subsystem whose stress command returns a non-zero exit while the DUT remains reachable is recorded as `NOT_STRESSED`, skipped, and identification continues with the remaining subsystems.

**Validates: Requirements 5.2, 5.7, 5.8**

### Property 27: Candidates are ranked by descending maximum per-channel margin

*For any* set of candidate noise sources, the reported ranking is a permutation of the candidates ordered by descending maximum per-channel margin above the baseline, with ties broken by the order in which subsystems appear in the `Subsystem_Stress_Library`, each accompanied by its affected channels and supporting `Noise_Profile`.

**Validates: Requirements 5.4**

### Property 28: Loss of the DUT mid-isolation halts and preserves prior profiles

*For any* isolation run where the DUT becomes unreachable while stressing or measuring a subsystem, identification halts, the halted subsystem is reported as the one under test at the time of failure, and all `Noise_Profile`s measured before the failure are preserved.

**Validates: Requirements 5.6**

### Property 29: A candidate yields at least one targeted software change

*For any* identified `SubsystemCandidate`, the `Mitigation_Planner` proposes at least one `Software_Change` whose target subsystem is that candidate.

**Validates: Requirements 6.1**

### Property 30: Every proposal carries its target and expected effect

*For any* proposed `Software_Change`, the proposal includes a non-empty target `Subsystem` and a non-empty expected effect on the `Noise_Profile`.

**Validates: Requirements 6.2**

### Property 31: Applying a software change requires explicit approval

*For any* `Software_Change` not in the `APPROVED` state (pending or rejected), invoking apply dispatches zero commands over the ADB transport and reports the change as not applied.

**Validates: Requirements 6.3, 6.5**

### Property 32: Apply failures report not-applied and pre-change state

*For any* apply attempt that fails by any failure kind (DUT unreachable, exceeds the 30-second bound, or non-zero device exit status), the agent stops the apply, reports the `Software_Change` as not applied, and reports whether the DUT was left in its pre-change state.

**Validates: Requirements 6.6, 6.7**

### Property 33: Reporting failure triggers a fallback notification

*For any* software-change failure where the primary reporting mechanism itself fails, a fallback notification is emitted informing the user that the change was not applied.

**Validates: Requirements 6.8**

### Property 34: Verification re-enters the same state and wait interval

*For any* applied `Software_Change`, verification re-executes the same stress state under which the baseline was measured and re-measures using the same `Wait_Interval` as the baseline.

**Validates: Requirements 7.1**

### Property 35: Reported per-channel difference is baseline minus new

*For any* baseline and post-change profiles, the reported signed difference for each WiFi channel equals the baseline dBm minus the new dBm on that channel.

**Validates: Requirements 7.2**

### Property 36: Per-channel verification classification is total and follows the branch rules

*For any* baseline profile, post-change profile (or measurement failure), and set of previously affected channels, verification produces exactly one classification: `UNVERIFIED` when the post-change measurement failed or could not be parsed; otherwise `EFFECTIVE` when the new dBm is lower than the baseline on **every** previously affected channel, `NEUTRAL` when the new dBm equals the baseline on **every** channel, and `INEFFECTIVE` when the new dBm is greater than or equal to the baseline on **one or more** previously affected channels.

**Validates: Requirements 7.3, 7.4, 7.5, 7.6**

### Property 37: Verification records a traceable bundle

*For any* verification, the recorded result links the baseline `Noise_Profile`, the applied `Software_Change`, the post-change per-channel `Noise_Profile`, and the reported classification together.

**Validates: Requirements 7.7**

### Property 38: Stages are reported in execution order with aligned commands and output

*For any* session, the report lists stages ordered by their execution sequence, and each stage carries its executed ADB commands, captured output (one entry per command), and a success/failure exit status — independent of whether a final summary was generated.

**Validates: Requirements 8.2**

### Property 39: Multiple software changes are reported in attempt order with target and result

*For any* session with multiple attempted `Software_Change`s, the report lists each change in the order attempted, each with its target subsystem and verification result.

**Validates: Requirements 8.3**

### Property 40: The summary is always produced with missing items marked not available

*For any* completed stress-and-verify cycle, the agent produces a summary containing the stress plan, baseline profile, identified source, applied change, post-change profile, and verification result; any of these that is absent is explicitly marked as not available.

**Validates: Requirements 8.1, 8.4**

### Property 41: Library extraction reflects the document and flags low-confidence entries

*For any* `Stress_Command_Document`, the `Subsystem_Stress_Library` extracted by the `Document_Interpreter` contains exactly the subsystems present in that document with their command shapes preserved as given — each start/stop subsystem carries its extracted start and stop commands, each sequence-based subsystem carries its extracted multi-command sequence with no stop command (`sequenceBased = true`), and the idle/baseline entry carries no stress command (`isBaseline = true`) — using the document's own names and command spellings rather than any fixed or example library; and every content item that names a subsystem with no associated on-device command, or an on-device command whose subsystem association is ambiguous (associated with zero subsystems or with more than one), is recorded as a low-confidence `needsClarification` entry with the corresponding reason and is excluded from the confidently-extracted entries until clarified.

**Validates: Requirements 1.10, 1.11, 1.13**

### Property 42: Source identification uses only the user-confirmed extracted library

*For any* extracted `Subsystem_Stress_Library`, source identification by isolation dispatches subsystem stress commands only when the library's `confirmationStatus` is `CONFIRMED`; for any unconfirmed (`PENDING`) library or any example/illustrative library that the user has not confirmed, invoking isolation dispatches zero subsystem stress commands over the ADB transport.

**Validates: Requirements 1.12, 5.2**

### Property 43: Transport quoting preserves the on-device command across host shells

*For any* on-device command (including `dtest` invocations and `iwpriv wlan0 driver "..."` invocations that carry embedded double quotes) and *any* target host-shell mode (`posix` / `cmd` / `powershell`), `Deterministic_Helper.buildInvocation` produces a transport invocation that, once parsed by that host shell, delivers the on-device command to the device-side shell **byte-for-byte intact** — embedded double quotes preserved — with the trailing `; echo __RC__$?` marker still belonging to the device-side command (interpreted by the device shell, not consumed or re-split by the host shell), and the selected serial present. This generalizes Property 14's POSIX-only guarantee across the `Windows_Test_Host` shells; the real-Windows confirmation of this behavior is an integration test (Req 9.10), not a property.

**Validates: Requirements 9.8, 9.9, 9.10, 2.7**

## Error Handling

Error handling is uniform because every DUT interaction returns an `AdbResult` with an explicit `outcome` and `deviceExitStatus`. The agent maps these to user-facing reports and never silently proceeds past a failure.

### Failure taxonomy

| Source | Failure kinds | Handling | Requirements |
|---|---|---|---|
| Interpretation | empty / unparseable document | report error, produce no plan | 1.9 |
| Interpretation | untranslatable instruction | report, request clarification, retain plan as non-executable, execute nothing | 1.6 |
| Library extraction | subsystem without command / command with ambiguous (zero/multiple) subsystem | report each, mark not confidently extracted, request clarification before use | 1.13 |
| Library extraction | library not yet confirmed by user | do not use for isolation; gate source identification until confirmed | 1.12 |
| Connection | not connected / unauthorized / multiple devices / verify timeout | report specific cause, dispatch no action | 2.2–2.5 |
| Execution | non-zero exit / transport error / per-action timeout | report action + output, kill process on timeout, halt remainder pending direction | 3.3, 3.4, 3.6, 3.7 |
| Measurement | `set_noise 1` fails | report, produce no profile, still stop | 4.7, 4.8 |
| Measurement | `get_noise` fails | report, no parsed value, still stop | 4.11, 4.8 |
| Measurement | output with zero parseable channels | report parse error, retain raw output | 4.5 |
| Measurement | out-of-range wait interval | reject with range message, run nothing | 4.10 |
| Comparison | no channel affected | report "no desense detected" for that stress state | 4.16 |
| Source ID | DUT lost mid-isolation | halt, name subsystem under test, preserve prior profiles | 5.6 |
| Source ID | stress command fails while DUT reachable | skip, record subsystem `NOT_STRESSED`, continue | 5.7 |
| Source ID | no subsystem ≥ 3 dB on any channel | report none isolated, request direction | 5.5 |
| Mitigation | rejected by user | report not applied | 6.5 |
| Mitigation | unreachable / >30s / non-zero exit | stop apply, report not applied, report pre-change state | 6.6, 6.7 |
| Mitigation | primary reporting fails | fallback notification | 6.8 |
| Verification | measurement failure / parse error | report unverifiable, do not classify eff/neut/ineff | 7.6 |

### Cross-cutting rules

- **Unconditional cleanup.** The `Noise_Measurement_Sequence` always ends with `set_noise 0` via a `finally` block, so the DUT is never left with noise measurement running (Req 4.8, 4.11).
- **Halt, don't abort.** Execution and source identification *halt pending user direction* and preserve partial state rather than discarding work (Req 3.3/3.6/3.7, 5.6). The user can inspect `StressState` and measured per-channel profiles and choose how to continue. A subsystem whose stress command fails while the DUT stays reachable is recorded `NOT_STRESSED` and skipped rather than halting the run (Req 5.7).
- **Pre-change state reporting.** Every failed apply reports `leftInPreChangeState` as `true`, `false`, or `UNKNOWN` so the engineer knows the DUT's condition (Req 6.6, 6.7).
- **Reporting independence.** Stage records are written as stages run, so a partial session still yields a complete stage-ordered report even if no summary was generated and even after a mid-session failure (Req 8.2, 8.4).
- **Fallback notification.** If the primary report channel throws while reporting a mitigation failure, a secondary notification path is used so the "not applied" outcome is never lost (Req 6.8).

## Deployment and Test Host Setup (macOS dev → Windows test)

The agent is **developed** on the macOS `Development_Host` and **tested end-to-end** on the Windows `Windows_Test_Host` against the real Android DUT over `adb`. The `Development_Host` is for editing and local checks (typecheck, unit/property tests) — it does **not** drive the real DUT — while the `Windows_Test_Host` is where Kiro runs the agent against hardware (Req 9). This split exists because the host-shell quoting behavior that matters for delivering on-device commands (Req 9.8–9.10) and the real ADB + USB device behavior can only be exercised faithfully on Windows.

### What transfers

The transfer moves two things together: the whole `.kiro` spec folder for `rf-noise-stress-agent` (so Kiro has the spec context to run the Kiro-native capability, Req 9.4) and the `agent/` TypeScript project. Transfer is by **git** (clone/pull on the Windows host) or by a **zip that excludes `node_modules/` and `dist/`**:

- `node_modules/` is **platform-specific** (native bindings and platform-resolved packages differ between macOS and Windows) and is **not** copied. It is recreated on the Windows host with `npm install` (Req 9.2).
- `dist/` is build output and is regenerated on the Windows host; transferring it is unnecessary and can mask stale-build issues.
- Everything else (the spec docs, `agent/` source, `package.json`, `package-lock.json`, `tsconfig`, test files) transfers as-is.

### Windows_Test_Host prerequisites (Req 9.1–9.7)

Before the agent is run end-to-end against the DUT, the Windows host must satisfy:

1. **Node.js v18+ and npm on PATH** (Req 9.1). The `agent/` project targets ES2022 and uses Node 22 type definitions, so Node 18 is the floor; npm must resolve on PATH to install, type-check, and run the project.
2. **Dependencies installed via `npm install`** (Req 9.2). Run `npm install` inside the `agent/` project directory to recreate `node_modules` on Windows; do **not** copy `node_modules` from the macOS host.
3. **Typecheck and tests pass** (Req 9.3). Run the project's typecheck script and test script (e.g., `npm run typecheck` and `npm test`) and confirm both pass before any end-to-end run.
4. **Kiro installed with the full `.kiro` spec folder present** (Req 9.4), so Kiro can pick up the spec context and run the agent capability.
5. **ADB (Android platform-tools) on PATH** (Req 9.5), so the `ADB_Executor` can invoke `adb` through Kiro's command-execution interface.
6. **DUT connected over USB with debugging authorized** (Req 9.6), verified through the existing connection-verification path (Req 2).

If any of these prerequisites is missing when the agent starts, the agent reports the **specific** missing prerequisite and does **not** execute any `Stress_Action` (Req 9.7) — the same fail-fast posture as the connection gate in Req 2.

### Where to pick up after transfer

After the spec folder and `agent/` project land on the `Windows_Test_Host` (and Kiro is open with the spec present), the sequence to resume work is:

1. `npm install` in the `agent/` directory to recreate `node_modules` (Req 9.2).
2. Run the typecheck and test scripts; confirm both pass (Req 9.3).
3. Confirm `adb` is on PATH and the DUT shows as authorized (`adb devices`), satisfying the connection gate (Req 9.5, 9.6, Req 2).
4. Continue any remaining implementation tasks and/or run the agent inside Kiro end-to-end against the DUT. In particular, the host-shell quoting integration test (the `__RC__`/`iwpriv` embedded-double-quote test) **must be run here on the real Windows + `adb` + DUT setup** to validate `Deterministic_Helper.buildInvocation`'s Windows quoting (Req 9.8–9.10) that cannot be confirmed from macOS.

## Testing Strategy

The agent is tested with a **dual approach**: property-based tests for the pure logic (the `Deterministic_Helper` plus the structural parts of interpretation and extraction) and example/integration tests for Kiro-interface-mediated I/O, timing, and one-shot behaviors. The single test seam is the **injected Kiro command-runner**: property tests supply a mock command runner that returns synthetic Kiro command-execution results, which the `Deterministic_Helper` (a pure function of its inputs) assembles into `AdbResult`s — so no real device or `adb` process is needed to exercise the decision logic exhaustively. Because `adb` is only the transport, the pure logic under test is the construction of on-device (`dtest`/`iwpriv`) invocations, exit-status marker parsing, per-channel noise parsing/comparison, library extraction structure, and classification.

### Property-based tests

- Use an established property-based testing library for the implementation language (for example, fast-check for TypeScript/JavaScript or Hypothesis for Python). Do **not** implement property-based testing from scratch.
- Implement each of the 43 correctness properties above with a **single** property-based test.
- Run a **minimum of 100 iterations** per property test.
- Tag each test with a comment referencing its design property, using the format: **Feature: rf-noise-stress-agent, Property {number}: {property_text}**.
- Generators of interest:
  - **Documents** with randomly ordered, mixed literal-`dtest` / NL / untranslatable content items (Properties 1–6).
  - **Documents describing subsystems** with a random mix of start/stop, sequence-based, and idle/baseline command shapes — using randomized non-Piezo names and command spellings, and seeded with low-confidence items (named subsystem with no command; command with zero or multiple subsystem association) — to exercise library extraction and low-confidence flagging (Property 41).
  - **Extracted libraries** with `confirmationStatus` of `PENDING` vs `CONFIRMED` (and example/illustrative libraries) to drive the confirmation gate (Property 42).
  - **On-device commands** spanning `dtest` invocations and `iwpriv wlan0 driver "..."` invocations with embedded double quotes, paired with random device exit codes and marker-present / marker-absent stdout, to exercise the `Deterministic_Helper`'s transport quoting and `__RC__` parsing over a mock Kiro command-runner result (Property 14).
  - **On-device commands paired with a target host-shell mode** (`posix` / `cmd` / `powershell`) — with `iwpriv` generators that always embed double quotes — to exercise host-shell-aware quoting; the test models each host shell's parsing and asserts the on-device command (and its embedded double quotes) arrives at the device shell intact with the `__RC__` marker still device-side (Property 43, Req 9.8–9.10).
  - **Synthetic Kiro command-execution results** spanning success (zero / non-zero device exit), timed-out, and transport-error to drive failure-kind families through the helper's `AdbResult` assembly (Properties 11, 12, 19–21, 32).
  - **Driver outputs** embedding `N ≥ 0` random `(WiFi_Channel, signed dBm)` pairs, including `N = 0` (no parseable channel) to drive the parse-error branch (Property 18).
  - **Wait intervals** sampled both inside and outside `[0, 60000]` (Properties 16, 17).
  - **Baseline/stressed per-channel profile pairs** with overlapping channels straddling equality, to drive per-channel desense detection (Property 23).
  - **Clock trees** with random fundamentals / harmonic orders (through the 5th) and affected-channel center frequencies straddling the ±1% boundary (Property 24).
  - **Baseline/subsystem per-channel pairs** straddling the 3 dB threshold, and candidate lists with varied per-channel margins for ranking (Properties 25, 27).
  - **Confirmed subsystem libraries** containing the idle/baseline entry plus a random mix of start/stop and sequence-based entries (sequence-based entries with arbitrary non-"Audio Playback" names), each with success / non-zero-exit outcomes, to drive library loading, `NOT_STRESSED` skips, and generic sequence-based isolation (Property 26).
  - **(baseline profile, post profile or failure, previously-affected channels) triples** covering every verification branch including all-channels-equal and partially-affected edges (Properties 35, 36).
  - **Sessions** with randomly omitted source/change/profile fields and stages completed in random order (Properties 38–40).

### Example-based unit tests

Reserved for specific defaults and single-scenario behaviors that do not vary with input:

- Default `Wait_Interval` of 200 ms is used when none is specified (Req 4.2).
- Default per-action timeout of 300 s and default isolation duration of 30 s (Req 3.2, 5.2).
- Idle `Baseline_Noise_Profile` is measured before any `Stress_Action` and stressed profile after (Req 4.12, 4.13).
- Plan is presented in `PENDING` approval immediately after interpretation, and the extracted library is presented for confirmation (`PENDING`) before isolation (Req 1.5, 1.12).
- `INEFFECTIVE` verification offers to return to source identification or mitigation planning (Req 7.5).

### Integration / interface-stub tests (mocked Kiro interfaces, 1–3 examples each)

For behavior that depends on Kiro-interface-mediated I/O and real timing, where 100 iterations add no value. These stub at the **Kiro-interface boundary** (mock command-execution interface / injected command runner, stub file-reading interface, stub user-input/approval interface) rather than spawning raw host processes:

- Ingestion reads the `Stress_Command_Document` and `Clock_Tree` through Kiro's file-reading interface (Req 1.14).
- Plan review, library confirmation, and software-change approval are gathered through Kiro's user-input and approval interface (Req 6.9).
- Connection verification completes within the 10 s budget and a stalled mock command runner yields `TIMED_OUT` (Req 2.1, 2.5).
- A per-action timeout causes Kiro's command-execution interface to terminate the `adb` invocation (Req 3.6).
- The four-command `Noise_Measurement_Sequence` runs end to end against a mock Kiro command runner that emits a multi-channel `get_noise` block, and the `Deterministic_Helper` parses real per-channel driver lines.
- A `dtest` start/stop isolation pair and a sequence-based setup-and-play sequence run against a mock Kiro command runner.
- Applying a `Software_Change` completes within the 30 s bound and termination on overrun (Req 6.4).
- `__RC__` exit-status marker extraction from real `adb shell` stdout for an `iwpriv` command with embedded double quotes (verifying host + device shell quoting performed by the `Deterministic_Helper`), including the transport-died (marker-missing) case. **This test MUST also be run on the real `Windows_Test_Host` with `adb` and the DUT** to confirm that the host-shell-aware quoting (`cmd.exe`/PowerShell) delivers the embedded double quotes to the device intact and the device exit status round-trips — host-shell behavior is not faithfully reproducible from the macOS `Development_Host` (Req 9.8–9.10).
- **Windows_Test_Host startup prerequisite gate (Req 9.1–9.7):** with each prerequisite probe (Node.js ≥ 18 + npm on PATH, installed `agent/` dependencies, `adb` on PATH, an authorized DUT over USB) stubbed present or missing, the agent reports the **specific** missing prerequisite and dispatches **zero** `Stress_Action`s; the DUT-authorized probe (Req 9.6) reuses the existing connection-verification path (Req 2) and is confirmed with 1 example against the real device on the Windows host.

### Why PBT does not cover everything

Connection/apply timeouts (Req 2.5, 6.4) and real invocation termination by Kiro's command-execution interface (Req 3.6) are host-timing and OS behaviors that do not vary meaningfully with generated input and are expensive to repeat — these are integration-tested. Which Kiro interface performs each I/O (file read per Req 1.14, user-input/approval per Req 6.9, command execution per Req 2.7) is interface routing verified by stubbing those interfaces, not a computable invariant. The semantic *adequacy* of natural-language translation (Req 1.3), of library-extraction judgement (Req 1.10), and of a proposed mitigation's real-world efficacy (Req 6.1) are model-driven judgments, not computable invariants; the properties assert only their structural guarantees (≥ 1 action, faithful command shapes and low-confidence flagging, ≥ 1 targeted change, presence of fields), which is what can be verified deterministically. Likewise, the real on-device behavior of `dtest`/`iwpriv` is the device's responsibility; the properties verify only that the agent transports the correct command and interprets the returned exit status and output correctly.
