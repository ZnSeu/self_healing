// Recording / mock KiroCommandRunner test seam (Task 3.2).
//
// This is the SINGLE substitution point for all pure-logic property and unit
// tests. Instead of a "mock ADB_Executor" or a scripted `adb shell` stub, tests
// inject this mock command runner: production `ADB_Executor` runs `adb` through
// Kiro's command-execution interface (the `KiroCommandRunner` abstraction), so
// swapping in this recorder is enough to make every DUT interaction synthetic
// and deterministic.
//
// `exec(invocation, timeoutMs)` is SYNCHRONOUS (returns a `KiroExecResult`, not a
// Promise) to match the `KiroCommandRunner` contract in ../src/types.ts exactly.
//
// Scripting responses (resolved in this order for each call):
//   1. matchers  - first matcher whose predicate/substring matches the invocation
//   2. queue     - FIFO: the next scripted response is shifted off and returned
//   3. default   - a fallback response used when nothing else matches
//   4. built-in  - an empty successful result if no default was configured
//
// Every call is recorded as { invocation, timeoutMs } for later assertions.

import type { KiroCommandRunner, KiroExecResult } from "../src/types.js";

/** A single recorded invocation the mock was asked to run. */
export interface RecordedCall {
  invocation: string;
  timeoutMs: number;
}

/**
 * A matcher pairs a predicate over the invocation string with the response to
 * return when it matches. A `string` predicate is treated as a substring test.
 */
export interface InvocationMatcher {
  /** Substring to look for, or a predicate over the full invocation string. */
  when: string | ((invocation: string) => boolean);
  /** The scripted result to return when `when` matches. */
  respond: KiroExecResult;
  /** When true, the matcher is removed after it fires once (default: false). */
  once?: boolean;
}

/** A partial result; omitted fields are filled with successful defaults. */
export type PartialExecResult = Partial<KiroExecResult>;

const EMPTY_SUCCESS: KiroExecResult = {
  stdout: "",
  stderr: "",
  hostExitCode: 0,
  timedOut: false,
};

/**
 * Normalize a partial scripted result into a full `KiroExecResult`. A result
 * flagged `timedOut` defaults its `hostExitCode` to `null` (matching how Kiro
 * reports a terminated invocation), unless an explicit code is provided.
 */
export function makeExecResult(partial: PartialExecResult = {}): KiroExecResult {
  const timedOut = partial.timedOut ?? false;
  const hostExitCode =
    "hostExitCode" in partial
      ? (partial.hostExitCode as number | null)
      : timedOut
        ? null
        : 0;
  return {
    stdout: partial.stdout ?? "",
    stderr: partial.stderr ?? "",
    hostExitCode,
    timedOut,
  };
}

/** Options for constructing the mock runner. */
export interface MockKiroCommandRunnerOptions {
  /** FIFO queue of scripted responses, consumed one per matching call. */
  queue?: KiroExecResult[];
  /** Substring/predicate-keyed responses, checked before the queue. */
  matchers?: InvocationMatcher[];
  /** Fallback response when neither a matcher nor the queue applies. */
  defaultResponse?: KiroExecResult;
}

/**
 * A recording mock `KiroCommandRunner`. Returns scripted synthetic
 * `KiroExecResult` values and records every invocation (and its timeoutMs).
 */
export class MockKiroCommandRunner implements KiroCommandRunner {
  /** All invocations the mock was asked to run, in call order. */
  readonly calls: RecordedCall[] = [];

  private readonly queue: KiroExecResult[];
  private readonly matchers: InvocationMatcher[];
  private defaultResponse: KiroExecResult | undefined;

  constructor(options: MockKiroCommandRunnerOptions = {}) {
    this.queue = options.queue ? [...options.queue] : [];
    this.matchers = options.matchers ? [...options.matchers] : [];
    this.defaultResponse = options.defaultResponse;
  }

  /**
   * Synchronous exec matching the `KiroCommandRunner` contract. Records the
   * call, then resolves a response via matchers -> queue -> default -> empty.
   */
  exec(invocation: string, timeoutMs: number): KiroExecResult {
    this.calls.push({ invocation, timeoutMs });

    const matched = this.takeMatcherResponse(invocation);
    if (matched !== undefined) {
      return matched;
    }

    if (this.queue.length > 0) {
      return this.queue.shift() as KiroExecResult;
    }

    return this.defaultResponse ?? EMPTY_SUCCESS;
  }

  /** Append one or more scripted responses to the FIFO queue. */
  enqueue(...results: PartialExecResult[]): this {
    for (const r of results) {
      this.queue.push(makeExecResult(r));
    }
    return this;
  }

  /** Register a substring/predicate-keyed response. */
  addMatcher(matcher: InvocationMatcher): this {
    this.matchers.push(matcher);
    return this;
  }

  /** Convenience: respond when the invocation contains `substring`. */
  whenContains(
    substring: string,
    respond: PartialExecResult,
    once = false,
  ): this {
    this.matchers.push({
      when: substring,
      respond: makeExecResult(respond),
      once,
    });
    return this;
  }

  /** Set (or replace) the fallback response. */
  setDefault(respond: PartialExecResult): this {
    this.defaultResponse = makeExecResult(respond);
    return this;
  }

  /** Number of recorded calls. */
  get callCount(): number {
    return this.calls.length;
  }

  /** The invocation strings recorded so far, in order. */
  get invocations(): string[] {
    return this.calls.map((c) => c.invocation);
  }

  /** The most recently recorded call, or undefined if none yet. */
  get lastCall(): RecordedCall | undefined {
    return this.calls[this.calls.length - 1];
  }

  /** Clear recorded calls (does not touch scripted responses). */
  resetCalls(): void {
    this.calls.length = 0;
  }

  /** Find the first matcher that applies, consuming `once` matchers. */
  private takeMatcherResponse(invocation: string): KiroExecResult | undefined {
    for (let i = 0; i < this.matchers.length; i++) {
      const matcher = this.matchers[i];
      if (matcher === undefined) {
        continue;
      }
      if (matches(matcher.when, invocation)) {
        if (matcher.once) {
          this.matchers.splice(i, 1);
        }
        return matcher.respond;
      }
    }
    return undefined;
  }
}

function matches(
  when: string | ((invocation: string) => boolean),
  invocation: string,
): boolean {
  return typeof when === "function"
    ? when(invocation)
    : invocation.includes(when);
}
