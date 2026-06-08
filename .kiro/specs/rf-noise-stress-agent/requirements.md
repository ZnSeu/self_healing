# Requirements Document

## Introduction

The RF Noise Stress Agent is an agent capability that runs inside Kiro on a Windows laptop. It helps an RF engineer test and debug RF noise (desense) on an Android device under test (DUT). The DUT is connected to the laptop over USB. ADB (Android Debug Bridge) is only the transport: the actual stress and measurement work is performed by on-device commands that the agent delivers by wrapping each one in `adb shell` (for example, `adb -s <serial> shell "dtest CPU_f_stress_rf start"` and `adb shell 'iwpriv wlan0 driver "set_noise 1"'`). The on-device payloads are `dtest` invocations (subsystem stress) and `iwpriv wlan0 driver "..."` invocations (noise read), not adb commands themselves.

The user supplies a stress command document that mixes literal on-device commands (such as `dtest` invocations) with natural-language instructions. The agent interprets that document into an executable stress plan and drives the DUT into stress states by delivering those on-device commands over the ADB transport.

The core de-sense detection workflow is: verify the ADB connection, then measure a power-on baseline noise profile while the device is idle, then stress one or more subsystems, then re-measure the noise profile while stressed, then compare the stressed profile against the baseline to decide whether stressing introduces extra noise (desense). Noise is measured per WiFi channel: a single noise read returns readings across the set of WiFi channels, which the agent parses into a per-channel map of WiFi channel to signed dBm value, and every comparison is performed channel by channel. The fixed WLAN driver (`iwpriv`) command sequence is used for every measurement.

The agent identifies the likely noise source either by reading a user-supplied clock tree or by isolating each subsystem in turn (running that subsystem's stress command, measuring per-channel noise, running its stop command, and comparing per channel against the baseline). The library of subsystems and their on-device stress commands is not hardcoded: the agent builds it for each project by extracting the subsystems and their associated on-device stress commands from whatever stress document the user provides for the current project. Stress documents from different projects are similar but not identical (they use different subsystem names, different command spellings, and different structure), so the agent extracts the library at runtime rather than relying on a fixed, canonical set. The Piezo HVT Stress Commands document (Appendix A) is one example of such an input document and is non-normative. The agent then proposes a software change to mitigate the noise, applies the change, and re-measures to verify the noise was reduced.

### How the agent runs inside Kiro

The agent runs inside Kiro and its behavior is realized through Kiro's interfaces rather than through standalone process plumbing. Kiro's command-execution interface runs the host `adb` executable on the Windows laptop; Kiro's file-reading interface ingests the user-provided stress document and clock tree; and Kiro's user-input and approval interface handles plan review, library confirmation, and software-change approval. The agent's own reasoning performs document interpretation, source-identification decisions, and report generation. A small deterministic helper performs the mechanical pieces: constructing the `adb shell` invocation and its quoting, parsing the device-side exit-status marker, parsing the per-channel noise output, and computing the per-channel comparison and classification. This is a hybrid model: Kiro interfaces plus agent reasoning plus a deterministic helper.

This specification describes the agent's behavior. It defines what the agent must do at each stage of the workflow; the technical approach for each stage is deferred to the design document.

### Development and test hosts

The agent is developed on a macOS laptop (the Development_Host) and is then transferred to a Windows laptop (the Windows_Test_Host) to run end-to-end against the real Android DUT over ADB. The transfer moves the whole `.kiro` spec folder together with the TypeScript project (the `agent/` subdirectory), via git or a zip that excludes `node_modules/` and `dist/`. Because `node_modules` is platform-specific, project dependencies are reinstalled on the Windows_Test_Host with `npm install` rather than copied from the Development_Host. Requirement 9 captures the Windows_Test_Host environment prerequisites and the cross-platform host-shell quoting concern that must be validated on the real Windows + ADB setup.

## Glossary

- **Agent**: The RF Noise Stress Agent capability running inside Kiro on the Windows laptop. The umbrella system that coordinates all subsystems below.
- **DUT**: Device Under Test. The Android device connected to the laptop and controlled over the ADB transport.
- **ADB**: Android Debug Bridge. The transport used to deliver on-device commands to the DUT and read their output. The Agent invokes the host `adb` executable and wraps each On_Device_Command in `adb shell` (for example, `adb -s <serial> shell "<on-device command>"`). ADB is the transport, not the stress or measurement payload.
- **On_Device_Command**: A command that executes on the DUT itself, delivered over the ADB transport by wrapping it in `adb shell`. The two On_Device_Command families used by the Agent are `dtest` invocations (subsystem stress) and `iwpriv wlan0 driver "..."` invocations (noise read).
- **Dtest_Command**: An On_Device_Command of the form `dtest <args>` that runs on the DUT to start, stop, or configure a Subsystem stress (for example, `dtest CPU_f_stress_rf start`).
- **Iwpriv_Command**: An On_Device_Command of the form `iwpriv wlan0 driver "..."` that runs on the DUT WLAN driver to control or read RF noise (for example, `iwpriv wlan0 driver "get_noise"`).
- **Stress_Command_Document**: A user-provided document containing a mix of literal On_Device_Commands (such as `dtest` invocations) and natural-language instructions describing how to stress the DUT. The literal commands are on-device commands, not adb commands.
- **Stress_Plan**: A structured, ordered, executable representation of stress actions derived by the Agent from the Stress_Command_Document.
- **Stress_Action**: A single executable step within a Stress_Plan (for example, one On_Device_Command delivered over the ADB transport, or one parameterized stress operation).
- **Document_Interpreter**: The Agent subsystem that converts a Stress_Command_Document into a Stress_Plan.
- **ADB_Executor**: The Agent subsystem that delivers On_Device_Commands to the DUT over the ADB transport (by wrapping each one in `adb shell`) and captures their output. The ADB_Executor runs the host `adb` executable through Kiro's command-execution interface rather than spawning a raw host process directly; the Deterministic_Helper constructs the `adb shell` invocation and quoting and parses the device-side exit status and command output.
- **Kiro_Interfaces**: The Kiro-provided facilities through which the Agent's behavior is realized: a command-execution interface (used to run `adb` on the Windows host), a file-reading interface (used to ingest the Stress_Command_Document and Clock_Tree), and a user-input and approval interface (used to gather Stress_Plan review, Subsystem_Stress_Library confirmation, and Software_Change approval, and to deliver prompts and reports). All user-facing interactions (approvals, prompts, reports) occur through Kiro's user-input and approval interface.
- **Deterministic_Helper**: A small deterministic module that performs the mechanical, non-reasoning steps: constructing the `adb shell` invocation and its host- and device-shell quoting, parsing the device-side exit-status marker, parsing the per-channel noise output, and computing the per-channel comparison and classification math.
- **Noise_Profiler**: The Agent subsystem that measures RF noise on the DUT using the fixed Iwpriv_Command sequence.
- **WiFi_Channel**: One of the set of WiFi channels across which RF noise is measured. Each measurement reports one signed dBm value per WiFi_Channel.
- **Noise_Profile**: A structured, per-channel representation of one noise measurement. It contains a set of (WiFi_Channel, signed dBm value) entries (one entry per parsed WiFi_Channel) together with the raw WLAN driver output that produced them.
- **Noise_Measurement_Sequence**: The fixed ordered sequence of Iwpriv_Commands used to obtain one Noise_Profile: `set_noise 1` (start), a wait interval, `get_noise` (read), `set_noise 0` (stop). A single `get_noise` returns noise readings across the WiFi channels.
- **Clock_Tree**: A user-provided document describing the DUT clock domains, frequencies, and subsystem relationships.
- **Subsystem**: An independently controllable functional block of the DUT (for example, CPU, DDR, EMMC, audio playback, MIC, LED, accelerometer, ALS) that can be stressed in isolation via its Dtest_Commands.
- **Subsystem_Stress_Library**: The per-project library of Subsystems and their On_Device stress commands that the Agent builds by extraction from the user-provided Stress_Command_Document for the current project, rather than a fixed or canonical set. Each entry maps a Subsystem to its on-device stress command(s) — for example a start/stop command pair, a multi-command setup-and-play sequence, or another command shape — together with the idle/baseline (Power On) entry, which has no stress command. The Piezo HVT Stress Commands document (Appendix A) is one non-normative example of an input document and the Subsystem_Stress_Library extracted from it; other projects supply similar but not identical documents.
- **Source_Identifier**: The Agent subsystem that determines the likely noise source, either from the Clock_Tree or by isolating Subsystems.
- **Mitigation_Planner**: The Agent subsystem that proposes a software change intended to reduce the measured noise.
- **Software_Change**: A concrete, applicable modification (for example, a configuration value or a device setting changed over the ADB transport) proposed by the Mitigation_Planner.
- **Verifier**: The Agent subsystem that re-measures the Noise_Profile after a Software_Change and reports whether the noise was reduced.
- **Baseline_Noise_Profile**: The per-channel Noise_Profile measured with the DUT idle (Power On) before any stress command or Software_Change is applied. Used as the per-channel reference for all comparisons.
- **Wait_Interval**: The dwell time between the start and read steps of the Noise_Measurement_Sequence, defaulting to 200 milliseconds.
- **Development_Host**: The macOS laptop on which the Agent (the TypeScript project in the `agent/` subdirectory) is developed. Used for editing and local checks, not for running against the real DUT.
- **Windows_Test_Host**: The Windows laptop to which the `.kiro` spec folder and the `agent/` TypeScript project are transferred, on which Kiro runs the Agent end-to-end against the Android DUT over the ADB transport. Project dependencies are reinstalled here with `npm install` because `node_modules` is platform-specific and is not copied from the Development_Host.

## Requirements

### Requirement 1: Ingest and interpret the stress command document

**User Story:** As an RF engineer, I want the Agent to read my stress command document and turn it into an executable stress plan, so that I do not have to manually translate mixed on-device commands and instructions into deliverable ADB-transported actions.

#### Acceptance Criteria

1. WHEN the user provides a Stress_Command_Document, THE Document_Interpreter SHALL parse the document into a Stress_Plan composed of Stress_Actions ordered in the same sequence as their corresponding content items appear in the Stress_Command_Document.
2. WHERE the Stress_Command_Document contains a literal On_Device_Command, THE Document_Interpreter SHALL include that On_Device_Command as a Stress_Action without altering its character content.
3. WHERE the Stress_Command_Document contains a natural-language instruction, THE Document_Interpreter SHALL translate the instruction into one or more Stress_Actions.
4. WHEN the Stress_Command_Document has been fully parsed, THE Document_Interpreter SHALL classify each content item as exactly one of a literal On_Device_Command or a natural-language instruction, preserve each literal On_Device_Command unchanged as a Stress_Action, and translate each natural-language instruction into one or more Stress_Actions.
5. WHEN the Stress_Plan has been produced, THE Agent SHALL present the Stress_Plan to the user for review before execution.
6. IF the Stress_Command_Document contains an instruction the Document_Interpreter cannot translate into a Stress_Action, THEN THE Agent SHALL report the untranslatable instruction to the user, request clarification, and retain the remaining Stress_Plan without executing any Stress_Action until the user resolves the untranslatable instruction.
7. THE Document_Interpreter SHALL render the Stress_Plan in a textual listing that shows, for each Stress_Action in execution order, its ordinal position in the execution sequence and the On_Device_Command or action it will perform.
8. WHILE the user has not both been presented the Stress_Plan and approved that presented Stress_Plan, THE Agent SHALL NOT execute any Stress_Action.
9. IF the Stress_Command_Document contains zero content items or cannot be parsed, THEN THE Agent SHALL report an error indicating the document could not be interpreted and SHALL NOT produce a Stress_Plan.
10. WHEN the user provides a Stress_Command_Document for a project, THE Document_Interpreter SHALL extract a Subsystem_Stress_Library from that document by identifying each Subsystem, the on-device stress command(s) associated with that Subsystem (whether expressed as a start/stop command pair, a multi-command setup-and-play sequence, or another command shape), and the idle/baseline entry that has no stress command.
11. WHERE the Stress_Command_Document uses Subsystem names, command spellings, or document structure that differ from those in the Piezo HVT example in Appendix A, THE Document_Interpreter SHALL extract the Subsystem_Stress_Library from the names, command spellings, and structure present in the provided document rather than from any fixed or example library.
12. WHEN the Document_Interpreter has extracted the Subsystem_Stress_Library, THE Agent SHALL present the extracted Subsystem_Stress_Library to the user for confirmation before any Subsystem isolation is performed, and SHALL NOT use the extracted Subsystem_Stress_Library for source identification until the user confirms it.
13. IF the Document_Interpreter encounters a content item that names a Subsystem but has no On_Device_Command associated with it, or an On_Device_Command whose Subsystem association is ambiguous (associated with zero Subsystems or with more than one Subsystem), THEN THE Agent SHALL report each such Subsystem entry or On_Device_Command to the user, mark it as not confidently extracted, and request clarification before that entry is used for Subsystem isolation.
14. WHEN the Agent ingests the Stress_Command_Document or a Clock_Tree, THE Agent SHALL read the document through Kiro's file-reading interface.

### Requirement 2: Establish and verify the ADB connection to the device

**User Story:** As an RF engineer, I want the Agent to confirm the device is reachable over ADB before running anything, so that stress runs are not started against a disconnected or unauthorized device.

#### Acceptance Criteria

1. WHEN the Agent prepares to execute a Stress_Plan, THE ADB_Executor SHALL verify, within 10 seconds, that the DUT is both connected and authorized over ADB before executing any Stress_Action.
2. IF the DUT is not connected over ADB, THEN THE ADB_Executor SHALL report a connection error to the user indicating the DUT is not reachable, AND SHALL NOT execute any Stress_Action.
3. IF the DUT is connected but not authorized over ADB, THEN THE ADB_Executor SHALL report an authorization error to the user indicating the DUT has not authorized the connection, AND SHALL NOT execute any Stress_Action.
4. IF more than one device is connected over ADB and no target DUT has been specified, THEN THE ADB_Executor SHALL prompt the user to select the target DUT, AND SHALL NOT execute any Stress_Action until exactly one target DUT is specified.
5. IF the ADB connection verification does not complete within 10 seconds, THEN THE ADB_Executor SHALL report a connection error to the user indicating the verification timed out, AND SHALL NOT execute any Stress_Action.
6. WHEN the ADB connection has been verified as connected and authorized for an approved Stress_Plan, THE Agent SHALL proceed automatically to measure the Baseline_Noise_Profile and execute the Stress_Plan without waiting for an additional trigger.
7. WHEN the ADB_Executor delivers any On_Device_Command or performs ADB connection verification, THE ADB_Executor SHALL run the host `adb` executable through Kiro's command-execution interface, and THE Deterministic_Helper SHALL construct the `adb shell` invocation and quoting and parse the device-side exit status and captured output.

### Requirement 3: Execute the stress plan on the device

**User Story:** As an RF engineer, I want the Agent to drive the device into the stressed state over ADB, so that I can observe the noise produced under load.

#### Acceptance Criteria

1. WHEN the user approves a Stress_Plan, THE ADB_Executor SHALL deliver each Stress_Action to the DUT over the ADB transport sequentially in the order defined by the Stress_Plan, dispatching the next Stress_Action only after the current Stress_Action has completed or its timeout has elapsed.
2. WHEN a Stress_Action completes within its configured per-action timeout (default 300 seconds, configurable from 1 to 3600 seconds), THE ADB_Executor SHALL capture the On_Device_Command output and the exit status returned by the DUT.
3. IF a Stress_Action returns a non-zero exit status, THEN THE Agent SHALL report the failed Stress_Action and its captured output to the user, and SHALL halt dispatch of any remaining Stress_Actions pending user direction.
4. IF a stress-related On_Device_Command fails, where failure means returning a non-zero exit status, producing an ADB transport error, or not completing within its configured timeout, outside of active Stress_Plan execution, including during setup or cleanup, THEN THE Agent SHALL report the failure and its captured output to the user regardless of whether a Stress_Plan is currently executing, and SHALL NOT halt dispatch of Stress_Actions when no Stress_Plan is executing.
5. WHILE a Stress_Plan is executing, THE Agent SHALL record which Stress_Actions have completed so that the current stress state is known.
6. IF a Stress_Action does not complete within its configured per-action timeout, THEN THE ADB_Executor SHALL terminate the in-progress ADB transport invocation, and THE Agent SHALL report the timed-out Stress_Action and any captured output to the user and SHALL halt dispatch of any remaining Stress_Actions pending user direction.
7. IF the DUT is not reachable over the ADB transport when a Stress_Action is dispatched, THEN THE Agent SHALL report the connectivity failure and the affected Stress_Action to the user and SHALL halt dispatch of any remaining Stress_Actions pending user direction.

### Requirement 4: Measure the per-channel noise profile and detect desense

**User Story:** As an RF engineer, I want the Agent to read the device noise profile per WiFi channel using the WLAN driver command sequence and compare a stressed measurement against an idle baseline, so that I get a consistent per-channel measurement for each stress state and can tell whether stressing introduces extra noise on any WiFi channel.

> Assumption: a single `iwpriv wlan0 driver "get_noise"` call returns noise readings across the set of WiFi channels, which the Noise_Profiler parses into a per-channel map of WiFi_Channel to signed dBm value. If this assumption is incorrect, this requirement will be revised.

#### Acceptance Criteria

1. WHEN a noise measurement is requested, THE Noise_Profiler SHALL execute the Noise_Measurement_Sequence over the ADB transport in the following order: send `iwpriv wlan0 driver "set_noise 1"`, wait for the Wait_Interval, send `iwpriv wlan0 driver "get_noise"`, then send `iwpriv wlan0 driver "set_noise 0"`, applying a per-command ADB timeout of 10 seconds to each Iwpriv_Command in the sequence.
2. THE Noise_Profiler SHALL use a default Wait_Interval of 200 milliseconds between the start step (`set_noise 1`) and the read step (`get_noise`).
3. WHERE the user specifies a Wait_Interval within the range of 0 to 60000 milliseconds inclusive, THE Noise_Profiler SHALL use the user-specified Wait_Interval in place of the default 200 milliseconds.
4. WHEN the `set_noise 1` command has succeeded and the `get_noise` command completes within the 10-second per-command ADB timeout and returns output, THE Noise_Profiler SHALL parse the output into a Noise_Profile containing one (WiFi_Channel, signed dBm value) entry for each WiFi_Channel present in the output, together with the raw driver output.
5. IF the `get_noise` command returns output from which no per-channel signed dBm value can be parsed, THEN THE Noise_Profiler SHALL report a parse error to the user and SHALL retain the raw driver output in the Noise_Profile.
6. WHEN the `get_noise` command returns output from which at least one per-channel signed dBm value is successfully parsed, THE Noise_Profiler SHALL report the Noise_Profile without a parse error.
7. IF the `set_noise 1` command fails, either by returning a non-zero exit status or by exceeding the 10-second per-command ADB timeout, THEN THE Noise_Profiler SHALL report the failure to the user and SHALL NOT report a Noise_Profile for that measurement.
8. WHEN the Noise_Measurement_Sequence completes or any Iwpriv_Command in the sequence fails, THE Noise_Profiler SHALL send `iwpriv wlan0 driver "set_noise 0"` to stop the measurement.
9. THE Noise_Profiler SHALL associate each Noise_Profile with the stress state under which the Noise_Profile was measured, recording the per-channel signed dBm values as the measurement for that stress state.
10. IF the user specifies a Wait_Interval outside the range of 0 to 60000 milliseconds inclusive, THEN THE Noise_Profiler SHALL reject the request, report a validation error to the user indicating the allowed range, and SHALL NOT execute the Noise_Measurement_Sequence.
11. IF the `get_noise` command fails, either by returning a non-zero exit status or by exceeding the 10-second per-command ADB timeout, THEN THE Noise_Profiler SHALL report the failure to the user, SHALL NOT report a parsed per-channel noise value for that measurement, and SHALL still send `iwpriv wlan0 driver "set_noise 0"` to stop the measurement.
12. WHEN the ADB connection has been verified and before any Stress_Action is executed, THE Noise_Profiler SHALL measure a Baseline_Noise_Profile across the WiFi channels with the DUT idle (Power On).
13. WHEN the Stress_Plan has been executed and the DUT is in a stressed state, THE Noise_Profiler SHALL measure a Noise_Profile across the WiFi channels under that stressed state.
14. WHEN both a Baseline_Noise_Profile and a stressed Noise_Profile are available, THE Agent SHALL compare the two profiles per WiFi_Channel and report, for each WiFi_Channel present in both profiles, the signed dBm difference computed as the stressed signed dBm value minus the baseline signed dBm value.
15. IF the stressed Noise_Profile signed dBm value is strictly greater than (less negative than) the Baseline_Noise_Profile signed dBm value on one or more WiFi channels, THEN THE Agent SHALL report that stressing introduces extra noise (desense) and SHALL list each affected WiFi_Channel together with its signed dBm difference (stressed minus baseline), where a higher (less negative) signed dBm value indicates more noise.
16. IF no WiFi_Channel shows a stressed Noise_Profile signed dBm value strictly greater than the Baseline_Noise_Profile signed dBm value, THEN THE Agent SHALL report that no desense was detected for that stress state.

### Requirement 5: Identify the noise source

**User Story:** As an RF engineer, I want the Agent to determine which subsystem is producing the noise by comparing per-channel measurements against the idle baseline, so that I can target the right subsystem for mitigation.

#### Acceptance Criteria

1. WHERE the user provides a Clock_Tree, THE Source_Identifier SHALL identify as candidate Subsystems each Subsystem whose clock domain fundamental frequency or any of its harmonics up to and including the 5th harmonic fall within 1% of the center frequency of any WiFi_Channel on which the measured noise signed dBm value exceeds the Baseline_Noise_Profile signed dBm value by at least 3 dB, where a higher (less negative) signed dBm value indicates more noise.
2. WHERE no Clock_Tree is provided, THE Source_Identifier SHALL load from the confirmed Subsystem_Stress_Library every Subsystem entry that has a stress command, excluding the Power On baseline entry which has no stress command, and isolate each loaded Subsystem that defines a start/stop stress command pair one at a time by running that Subsystem's start command, measuring a per-channel Noise_Profile, then running that Subsystem's stop command, using a configurable stress duration from 1 to 3600 seconds inclusive with a default of 30 seconds per Subsystem.
3. WHEN a Subsystem is stressed in isolation, THE Source_Identifier SHALL compare the Subsystem's measured per-channel Noise_Profile against the Baseline_Noise_Profile channel by channel and classify the Subsystem as a candidate noise source IF its measured signed dBm value exceeds the Baseline_Noise_Profile signed dBm value by at least 3 dB on one or more WiFi channels, where a higher (less negative) signed dBm value indicates more noise.
4. WHEN source identification completes and at least one candidate noise source is found, THE Source_Identifier SHALL report all candidate noise sources ranked in descending order of their margin, defined as the maximum per-channel amount in dB by which the candidate's Noise_Profile signed dBm value exceeds the Baseline_Noise_Profile signed dBm value, breaking ties deterministically by the order in which the Subsystems appear in the Subsystem_Stress_Library, together with the affected WiFi channels and the supporting Noise_Profiles, to the user.
5. IF source identification produces no Subsystem whose Noise_Profile exceeds the Baseline_Noise_Profile by at least 3 dB on any WiFi_Channel, THEN THE Source_Identifier SHALL report that no noise source was isolated and request user direction.
6. IF the DUT becomes unreachable over the ADB transport while stressing or measuring a Subsystem, THEN THE Source_Identifier SHALL halt source identification, report an error indicating the Subsystem under test at the time of failure, and preserve all Noise_Profiles measured before the failure.
7. IF a Subsystem cannot be stressed in isolation, meaning the Subsystem's stress command returns a non-zero exit status or otherwise fails to place the Subsystem under stress while the DUT remains reachable over the ADB transport, as distinct from the DUT becoming unreachable which is handled as a halt, THEN THE Source_Identifier SHALL skip that Subsystem, record it as not evaluated with a status of NOT_STRESSED, and continue source identification with the remaining Subsystems.
8. WHEN the Source_Identifier isolates the Audio Playback Subsystem, THE Source_Identifier SHALL place it under stress by running its multi-command setup-and-play sequence from the Subsystem_Stress_Library instead of a `dtest` start/stop pair, measure a per-channel Noise_Profile during playback, and stop the stress by allowing the playback to complete or by performing the device-specific teardown.

### Requirement 6: Decide on a software change

**User Story:** As an RF engineer, I want the Agent to propose a software change to reduce the noise, so that I have a concrete mitigation to apply.

#### Acceptance Criteria

1. WHEN a candidate noise source has been identified, THE Mitigation_Planner SHALL propose at least one Software_Change intended to reduce the measured noise for that source.
2. WHEN a Software_Change is proposed, THE Mitigation_Planner SHALL present the proposed Software_Change to the user, including the target Subsystem and the expected effect on the Noise_Profile.
3. THE Agent SHALL require explicit user approval before applying any Software_Change to the DUT, and SHALL NOT apply any Software_Change without that approval.
4. WHEN the user approves a Software_Change, THE ADB_Executor SHALL apply the Software_Change to the DUT over the ADB transport within 30 seconds.
5. IF the user rejects a proposed Software_Change, THEN THE Agent SHALL NOT apply the Software_Change and SHALL report the Software_Change as not applied.
6. IF the DUT is unreachable over the ADB transport or applying the Software_Change does not complete within 30 seconds, THEN THE Agent SHALL stop the apply, SHALL report the failure to the user, SHALL report the Software_Change status as NOT_APPLIED, and SHALL report whether the DUT was left in its pre-change state.
7. IF applying the Software_Change returns a non-zero exit status, THEN THE Agent SHALL report the failure to the user, SHALL report the Software_Change status as NOT_APPLIED, and SHALL report whether the DUT was left in its pre-change state.
8. IF the primary failure reporting mechanism fails when reporting a Software_Change failure, THEN THE Agent SHALL use a fallback notification to inform the user that the Software_Change was not applied.
9. WHEN the Agent gathers Stress_Plan review, Subsystem_Stress_Library confirmation, or Software_Change approval from the user, THE Agent SHALL gather that input and approval through Kiro's user-input and approval interface.

### Requirement 7: Verify the mitigation

**User Story:** As an RF engineer, I want the Agent to re-measure the noise per WiFi channel after applying a change, so that I can confirm whether the change actually reduced the noise on the affected channels.

#### Acceptance Criteria

1. WHEN a Software_Change has been applied, THE Verifier SHALL re-execute the same stress state under which the Baseline_Noise_Profile was measured and measure a new per-channel Noise_Profile using the Noise_Measurement_Sequence with the same Wait_Interval that was used to measure the Baseline_Noise_Profile.
2. WHEN the new Noise_Profile is available, THE Verifier SHALL report to the user, for each WiFi_Channel, the signed dBm value of the new Noise_Profile, the signed dBm value of the Baseline_Noise_Profile, and the signed difference obtained by subtracting the new signed dBm value from the Baseline_Noise_Profile signed dBm value.
3. IF the new Noise_Profile signed dBm value is lower than the Baseline_Noise_Profile signed dBm value on every WiFi_Channel that was previously affected, THEN THE Verifier SHALL report the Software_Change as effective.
4. IF the new Noise_Profile signed dBm value equals the Baseline_Noise_Profile signed dBm value on every WiFi_Channel, THEN THE Verifier SHALL report the Software_Change as neutral.
5. IF the new Noise_Profile signed dBm value is greater than or equal to the Baseline_Noise_Profile signed dBm value on one or more previously affected WiFi channels, THEN THE Verifier SHALL report the Software_Change as ineffective and SHALL offer to return to source identification or mitigation planning.
6. IF the Noise_Measurement_Sequence fails to produce a new per-channel Noise_Profile during verification, including a measurement failure or a parse error, THEN THE Verifier SHALL report to the user that the mitigation could not be verified and SHALL NOT report the Software_Change as effective, neutral, or ineffective.
7. THE Verifier SHALL record the Baseline_Noise_Profile, the applied Software_Change, the post-change per-channel Noise_Profile, and the reported verification result together so that the verification result is traceable.

### Requirement 8: Report the debug session

**User Story:** As an RF engineer, I want a record of what the Agent did and what it found, so that I can review the investigation and share the results.

#### Acceptance Criteria

1. WHEN a stress-and-verify cycle completes, THE Agent SHALL produce a summary that includes the Stress_Plan, the Baseline_Noise_Profile, the identified noise source, the applied Software_Change, the post-change Noise_Profile, and the verification result (effective, neutral, or ineffective).
2. THE Agent SHALL present, for each of the session stages interpretation, connection verification, execution, measurement, source identification, mitigation, and verification, the executed ADB commands, their captured output, and the exit status (success or failure) of the stage, ordered by the sequence in which the stages were executed, independently of whether a session summary has been generated.
3. WHERE multiple Software_Changes were attempted, THE Agent SHALL report each Software_Change, its target Subsystem, and its verification result (effective, neutral, or ineffective) in the order attempted.
4. IF a stress-and-verify cycle completes without an identified noise source, without an applied Software_Change, or without a post-change Noise_Profile, THEN THE Agent SHALL still produce the summary and explicitly mark each missing item as not available.

### Requirement 9: Windows test-host environment and setup

**User Story:** As an RF engineer, I want the Agent to confirm the Windows test host is set up with the right environment before it tries to run against the DUT, so that when the project is transferred from my macOS development laptop to the Windows test laptop I find out about missing prerequisites up front instead of partway through a stress run.

> Context: The Agent is developed on the Development_Host (macOS) and transferred to the Windows_Test_Host (Windows) to run end-to-end against the DUT. The transfer carries the `.kiro` spec folder and the `agent/` TypeScript project, excluding `node_modules/` and `dist/`. Dependencies are reinstalled on the Windows_Test_Host with `npm install` because `node_modules` is platform-specific.

#### Acceptance Criteria

1. WHEN the Agent is run on the Windows_Test_Host, THE Windows_Test_Host SHALL have Node.js version 18 or higher and npm available on the PATH so that the `agent/` TypeScript project (which targets ES2022 and Node 22 type definitions) can be installed, type-checked, and run.
2. WHEN the `agent/` project is prepared on the Windows_Test_Host, THE Windows_Test_Host SHALL have the project dependencies installed by running `npm install` in the `agent/` project directory, rather than by copying the `node_modules` directory from the Development_Host.
3. WHEN the project dependencies have been installed on the Windows_Test_Host, THE Windows_Test_Host SHALL pass the project's typecheck script and the project's test script before the Agent is run end-to-end against the DUT.
4. WHEN the Agent is run on the Windows_Test_Host, THE Windows_Test_Host SHALL have Kiro installed and the full `.kiro` spec folder for the rf-noise-stress-agent present, so that Kiro has the spec context to run the Kiro-native Agent capability.
5. WHEN the Agent delivers an On_Device_Command on the Windows_Test_Host, THE Windows_Test_Host SHALL have ADB (Android platform-tools) installed and on the PATH so that the ADB_Executor can invoke `adb` through Kiro's command-execution interface.
6. WHEN the Agent prepares to run end-to-end on the Windows_Test_Host, THE Windows_Test_Host SHALL have the Android DUT connected over USB with USB debugging authorized.
7. IF a required Windows_Test_Host prerequisite is missing when the Agent starts, where the prerequisites are Node.js 18 or higher on the PATH, installed project dependencies, ADB on the PATH, and an authorized DUT connected over USB, THEN THE Agent SHALL report the specific missing prerequisite to the user and SHALL NOT proceed to execute any Stress_Action.
8. WHEN the ADB_Executor delivers an On_Device_Command on the Windows_Test_Host, THE ADB_Executor SHALL deliver the On_Device_Command so that the On_Device_Command, including any embedded double quotes in an Iwpriv_Command payload, arrives at the DUT unchanged regardless of whether the Windows host shell that launches `adb` is `cmd.exe` or PowerShell.
9. WHEN the ADB_Executor delivers an Iwpriv_Command whose On_Device_Command payload contains embedded double quotes (for example, `iwpriv wlan0 driver "set_noise 1"`) on the Windows_Test_Host, THE delivered On_Device_Command SHALL arrive at the DUT with its embedded double quotes intact.
10. THE Agent SHALL have its Windows host-shell quoting behavior for On_Device_Commands validated against the real Windows_Test_Host plus `adb` plus DUT setup, rather than relied upon solely from development on the macOS Development_Host.

## Appendix A: Example Input Document and Extracted Subsystem Stress Library (Piezo HVT Stress Commands)

This appendix is **non-normative**. It shows **one example** of an input Stress_Command_Document (the Piezo HVT Stress Commands document) and the Subsystem_Stress_Library the Agent would extract from it. It is not the canonical or required library: per Requirement 1, the Agent extracts the Subsystem_Stress_Library at runtime from whatever Stress_Command_Document the user provides for the current project, and other projects supply similar but not identical documents (different Subsystem names, different command spellings, and different structure). Each entry maps a Subsystem to the On_Device commands used to stress it in isolation. All commands are On_Device_Commands delivered over the ADB transport (for example, `adb -s <serial> shell "dtest CPU_f_stress_rf start"`). In this example most Subsystems use a simple start/stop pair; Audio Playback uses a multi-command setup-and-play sequence rather than a start/stop pair.

| Subsystem | Start command(s) | Stop command |
|---|---|---|
| Baseline (Power On) | (none — idle baseline, no stress command) | (none) |
| CPU | `dtest CPU_f_stress_rf start` | `dtest CPU_f_stress_rf stop` |
| DDR | `dtest DDR_f_stress_rf start` | `dtest DDR_f_stress_rf stop` |
| EMMC | `dtest EMMC_f_stress_rf start` | `dtest EMMC_f_stress_rf stop` |
| Audio Playback | `dtest audio_f_spkr_setup ALL` ; `dtest audio_f_spkr_set_gain ALL 13300 13300 2 201` ; `dtest audio_play_file /data/dfs/input_data/audio_files/music---.wav` | (not a start/stop pair; sequence-based) |
| MIC | `dtest MIC_f_stress_rf start` | `dtest MIC_f_stress_rf stop` |
| LED | `dtest LED_f_stress_rf start` | `dtest LED_f_stress_rf stop` |
| ACCEL (MLB) | `dtest ACC_MLB_f_stress_rf start` | `dtest ACC_MLB_f_stress_rf stop` |
| ACCEL (MIC) | `dtest ACC_f_stress_rf start` | `dtest ACC_f_stress_rf stop` |
| ALS | `dtest ALS_f_stress_rf start` | `dtest ALS_f_stress_rf stop` |

Notes:
- This table is an example only. The Agent does not hardcode it; it extracts an equivalent library from the user-provided Stress_Command_Document for each project (Requirement 1).
- The Power On entry establishes the idle Baseline_Noise_Profile (Requirement 4) and has no stress command.
- For start/stop Subsystems, isolation runs the start command, measures a per-channel Noise_Profile, then runs the stop command (Requirement 5.2).
- Audio Playback is configured and played via its setup-and-play sequence; stopping is handled by the playback completing or by device-specific teardown rather than a `stop` argument.
