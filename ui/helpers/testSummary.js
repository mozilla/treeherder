import { getSearchWords } from './display';
import { thBugSuggestionLimit, thTryRepos } from './constants';

// Parses the contents of a `*_testsummary.jsonl` artifact into a structured
// object for the job-view Summary tab.
//
// Each line of the artifact is a JSON object describing a mozlog structured-log
// event. A test run is no longer a single `test_result` line — it is a
// `test_start` / `test_end` pair:
//
//   {"action": "test_start", "time": <ms>, "group": "<manifest>",
//    "test": "<path>"}
//
//   {"action": "test_end", "time": <ms>, "group": "<manifest>",
//    "test": "<path>", "status": "PASS", "message": "...",
//    "expected": "<status>",   // `expected` present only when unexpected
//    "stack": "<frames, one per line>"}   // `stack` is optional, as on
//                                         // `test_status`
//
//   {"action": "crash", "group": "<manifest>", "test": "<path>",
//    "signature": "<crash signature>", "reason": "<MOZ_CRASH reason>",
//    "minidump_path": "<worker path>/<minidump name>.dmp",
//    ...}   // `minidump_path` is absent from older artifacts
//
//   {"action": "log", "time": <ms>, "level": "ERROR" | "CRITICAL",
//    "message": "TEST-UNEXPECTED-FAIL | <what> | <detail>",
//    "stack": "<frames, one per line>"}   // `stack` is optional
//
//   {"action": "ubsan_error", "time": <ms>, "kind": "undefined-behavior",
//    "message": "<runtime error message>", "file": "<path>", "lineno": <n>,
//    "column": <n>, "stack": [<frame>, ...], "scope": "<manifest or test>",
//    "test": "<path>"}   // a frame is {"function", "file", "line",
//                        // "column"} or {"module", "module_offset"}
//
//   {"action": "mozleak_total", "time": <ms>, "process": "default",
//    "bytes": 856, "threshold": 0, "objects": ["CondVar", ...],
//    "scope": "<manifest>", "induced_crash": false, "ignore_missing": false}
//
//   {"action": "lsan_summary", "time": <ms>, "bytes": 488, "allocations": 3}
//
//   {"action": "lsan_leak", "time": <ms>, "frames": ["Ensure", ...],
//    "kind": "Direct", "bytes": 168, "objects": 1, "scope": "<manifest>",
//    "stack": [<frame>, ...]}   // `stack` is optional
//
//   {"action": "error_line", "time": <ms>, "level": "ERROR",
//    "message": "<console line, without its HH:MM:SS LEVEL prefix>"}
//
// A record does not know its line in the task log: the worker owns that file
// and adds lines of its own. The log viewer finds it from the text the record
// printed and its `time`, which run-task stamps on every log line.
//
// A `log` line is a failure the harness could not attribute to a test
// (LeakSanitizer/TSan reports, shutdown leak checks, harness errors). It
// carries no `test`/`group`, so it is filed under the manifest it names or
// the group open at the time, as its own entry, and never mistaken for a
// test run. The TBPL formatter prints its `stack` under the message, and
// mozharness logs each line of that at the record's level, so the classic
// Failure Summary lists every frame as a failure line. The Summary tab shows
// the stack over the message instead, when it is hovered.
//
// Any record the Summary tab shows a line for can carry a `stack`: the text
// one of a failing subtest, a test end or a `log` line, or the frame list of a
// sanitizer report. It is shown over the line, never as lines of its own.
//
// A `ubsan_error` line is an UndefinedBehaviorSanitizer report the harness
// attributed to the test it was running (`test`), or to the manifest open
// between tests (`scope`). It is a failure of its own, filed like a harness
// line. The classic Failure Summary only shows the runtime's SUMMARY line of
// a report, so the entry also carries that text for the two to be matched.
//
// A `mozleak_total` line is a refcount leak total mozleak found in a process
// log once the browser exited, scoped to the manifest that was running. Only
// the failing ones reach the artifact. The classic Failure Summary shows the
// line the TBPL formatter prints for it, so that text is rebuilt here.
//
// `lsan_summary` and `lsan_leak` lines are a LeakSanitizer report found once
// the browser exited: its SUMMARY line, and one line per leaking stack. Only
// the failing ones reach the artifact (an `allowed` summary or a leak with an
// `allowed_match` does not). They are rebuilt as the TBPL formatter prints
// them, like `mozleak_total`.
//
// An `error_line` is a console line of the run the classic Failure Summary
// shows, written by mozharness after the record that printed it. Most repeat
// a record above (a failing subtest, a harness ERROR line), and are dropped.
// The others are failures no record holds, e.g. the image comparison report a
// mochitest reftest assertion logs at INFO level and mozharness raises to
// ERROR, or a child process's output: each is filed like a harness line. An
// empty one is the bare prefix mozharness prints for a message's trailing
// newline, and is dropped too.
//
// The `end` event is not guaranteed: a test that crashes or hangs gets a
// `test_start` with no matching `test_end`. We pair the two events to recover
// each run's duration, and treat an unpaired `test_start` as a run that never
// finished (status CRASH).
//
// Unless the harness itself never finished: a `suite_start` with no
// `suite_end` is a run something cut short (the worker aborted the task at
// its max run time, the harness died on an error of its own). The tests it
// left behind did not fail, they are "not finished": the ones it was running,
// and the ones whose first run it meant to retry at the end, as xpcshell does
// for every failure of its parallel phase. What stopped the run is the
// failure, and has its own line (a harness error, a line of the worker).
//
// A single test can appear more than once (e.g. when it is retried), and a few
// results carry no `group`. We regroup the lines first by test (collapsing the
// repeated runs of the same test into one entry), then by group.
//
// Records are in console order, which is not always run order: xpcshell buffers
// a failing test's output and replays it *after* the test ends, so that run's
// `test_status` records arrive after its `test_end` (wrapped in a
// `group_start`/`group_end` pair named "replaying full log for <test>"). Such a
// status still belongs to the run that just closed.
//
// mochitest finds shutdown leaks (windows, docShells) only once the browser has
// exited, at the end of the run or, with --restart-between-tests, after each
// test: it reports them as `test_status` records naming the leaking test, after
// that test's `test_end` said it passed. Such a status fails the run it names.
//
// A web-platform-test with subtests ends `OK` whenever the harness ran it, and
// its subtests carry the results: the run fails when any of them is
// unexpected. A status listed in a record's `known_intermittent` (wpt
// metadata) is not a failure, like in the classic Failure Summary, which never
// shows the TEST-KNOWN-INTERMITTENT line TBPL prints for it: the run is only
// counted as a known intermittent. The same test can run in several
// `subsuite`s of one job, so runs are keyed on both.

export const NO_GROUP = '(no group)';

// Status given to a test that emitted a `test_start` but never a matching
// `test_end`: a crash the harness reported no end for, when its suite went on
// to end. In a suite that never ended, the test is only not finished.
export const INCOMPLETE_STATUS = 'CRASH';

// Why a test counts as not finished: the harness stopped while running it, or
// before the retry it owed it.
export const INTERRUPTED = 'interrupted';
export const AWAITING_RETRY = 'awaitingRetry';

// Status given to a harness-level failure (an ERROR/CRITICAL `log` line):
// it is not a test result, so it gets its own bucket rather than FAIL.
export const HARNESS_STATUS = 'ERROR';

// Levels at which a `log` record is a failure — the same two mozlog's
// ErrorSummaryFormatter keeps, i.e. what the classic Failure Summary shows.
const FAILURE_LOG_LEVELS = new Set(['ERROR', 'CRITICAL']);

// Status buckets we report counts for. Anything unexpected falls back to its
// raw status string so nothing is silently dropped.
export const TEST_STATUSES = [
  'PASS',
  'FAIL',
  'SKIP',
  'TIMEOUT',
  'ERROR',
  'CRASH',
];

// `test_end` statuses that say the run passed. A failure reported for the run
// after such an end (a shutdown leak) is its real result.
const PASSING_STATUSES = new Set(['PASS', 'OK']);

// How a `test_status` or `test_end` record came out, from the least to the
// most severe, as mozlog's `results.py` classifies it: mozlog omits `expected`
// when the result was the expected one, `known_intermittent` lists the other
// statuses the test is known to give, and `will_retry`, a field of the record
// itself, marks a run the harness will retry.
export const EXPECTED = 'expected';
export const KNOWN_INTERMITTENT = 'known_intermittent';
export const WILL_RETRY = 'will_retry';
export const UNEXPECTED = 'unexpected';
const OUTCOMES = [EXPECTED, KNOWN_INTERMITTENT, WILL_RETRY, UNEXPECTED];

export const resultOutcome = (record) => {
  if (record.will_retry) return WILL_RETRY;
  if (!('expected' in record) || record.expected === record.status) {
    return EXPECTED;
  }
  if ((record.known_intermittent || []).includes(record.status)) {
    return KNOWN_INTERMITTENT;
  }
  return UNEXPECTED;
};

export const worstOutcome = (outcomes) =>
  outcomes.reduce(
    (worst, outcome) =>
      OUTCOMES.indexOf(outcome) > OUTCOMES.indexOf(worst) ? outcome : worst,
    EXPECTED,
  );

// Statuses from the most to the least severe; an unknown one ranks with FAIL.
const STATUS_SEVERITY = [
  'CRASH',
  'ASSERT',
  'ERROR',
  'TIMEOUT',
  'NOTRUN',
  'FAIL',
  'PRECONDITION_FAILED',
  'PASS',
];
const statusRank = (status) => {
  const rank = STATUS_SEVERITY.indexOf(status);
  return rank === -1 ? STATUS_SEVERITY.indexOf('FAIL') : rank;
};
export const worstStatus = (statuses) =>
  statuses.reduce(
    (worst, status) =>
      worst === null || statusRank(status) < statusRank(worst) ? status : worst,
    null,
  );

// A test id is a string, or a list of strings (a reftest and its reference)
// that mozlog's consumers join with a space.
export const testIdOf = (test) => (Array.isArray(test) ? test.join(' ') : test);

// What a run of a test is keyed on: the same test can run in several
// subsuites of one job, interleaved.
const runKeyOf = (record) =>
  JSON.stringify([record.subsuite || '', testIdOf(record.test)]);

// The text the TBPL formatter prints for an unexpected record, which the
// classic Failure Summary shows: the message, or `expected <X>` when there is
// none (and no stack, which TBPL appends to the message before that check),
// after the subtest name when there is one.
export const failureText = (record) => {
  const message =
    record.message || (record.stack ? '' : `expected ${record.expected}`);
  return (record.subtest ? `${record.subtest} - ${message}` : message).trim();
};

const safeParse = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

const parseLines = (content) => {
  if (Array.isArray(content)) {
    // Already an array of parsed objects or raw line strings.
    return content
      .map((line) => (typeof line === 'string' ? safeParse(line) : line))
      .filter(Boolean);
  }

  if (typeof content !== 'string') {
    return [];
  }

  return content
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map(safeParse)
    .filter(Boolean);
};

// `total` tests split into how each came out, which is what the Summary tab
// prints: `failed` (an unexpected result), `knownIntermittent`, `skipped`,
// `notFinished` (the harness stopped before the test gave a result), and
// `passed`, the tests that gave their expected result, whatever its status (a
// web-platform-test expected to FAIL or ERROR that does). The per-status
// counts beside them are of the raw statuses.
const emptyCounts = () => {
  const counts = {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    knownIntermittent: 0,
    notFinished: 0,
  };
  TEST_STATUSES.forEach((status) => {
    counts[status] = 0;
  });
  return counts;
};

const tallyStatus = (counts, status) => {
  counts.total += 1;
  // A test with subtests ends OK when the harness ran it: that is its pass.
  const bucket = status === 'OK' ? 'PASS' : status;
  if (bucket in counts) {
    counts[bucket] += 1;
  } else {
    counts[bucket] = (counts[bucket] || 0) + 1;
  }
};

// How a result came out, named after the count it adds to.
const outcomeOf = ({ status, success, knownIntermittent, notFinished }) => {
  if (notFinished) return 'notFinished';
  if (!success) return 'failed';
  if (knownIntermittent) return 'knownIntermittent';
  if (status === 'SKIP') return 'skipped';
  return 'passed';
};
const tallyOutcome = (counts, result) => {
  counts[outcomeOf(result)] += 1;
};

// Compared without trailing punctuation, so the same text reported as both a
// subtest ("Test timed out.") and a `test_end` message ("Test timed out") is
// one line.
const messageKey = (message) => (message || '').replace(/[.\s]+$/, '');

// Drops the failures with an empty or repeated message, keeping order.
const dedupeFailures = (failures) => {
  const seen = new Set();
  return failures.filter(({ message }) => {
    const key = messageKey(message);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const durationOf = (start, end) =>
  Number.isFinite(start) && Number.isFinite(end) ? end - start : null;

const finiteOrNull = (value) => (Number.isFinite(value) ? value : null);

// When a record was logged (ms), to find its line in the task log.
const logTimeOf = (record) => finiteOrNull(record.time);

// Longest text passed to the log viewer in a URL.
const MAX_LOG_TEXT_LENGTH = 200;

// mozharness logs one console line per line of a message, splitting where
// Python's str.splitlines() does (the information separators aside): only the
// first can be searched for.
const PYTHON_LINE_BREAK_RE = /\r\n|[\n\r\v\f\x85\u2028\u2029]/;

const firstLogLineOf = (text) =>
  text.split(PYTHON_LINE_BREAK_RE)[0].slice(0, MAX_LOG_TEXT_LENGTH);

// Mirrors get_cleaned_line() of the backend (treeherder/model/error_summary.py),
// which turns a log line into the text the classic Failure Summary shows. An
// `error_line` message has no mozharness prefix to strip already.
const cleanedLine = (message) =>
  message
    .trim()
    .replace(/(?:PID \d+|GECKO\(\d+\)) \| +/g, '')
    .replace(/.cpp:[0-9]+/g, '.cpp:X')
    .replace(/\[Child [0-9]+, [a-zA-Z]+ Thread/g, '[Child X, Y Thread')
    .replace(/\[Parent [0-9]+, [a-zA-Z]+ Thread/g, '[Parent X, Y Thread')
    .replace(/^\[\d+\] +/, '');

// The log parser keeps the first 500 characters of a line (MAX_LINE_LENGTH in
// treeherder/log_parser/artifactbuilders.py), run-task's "[task <time>] "
// stamp (37) and mozharness's "HH:MM:SS LEVEL - " prefix (20) included.
const CLASSIC_MESSAGE_LENGTH = 500 - 37 - 20;

// The classic "TEST-UNEXPECTED-<status> | test | msg" failure line of a test
// result.
const testFailureLine = (status, testName, message) =>
  `TEST-UNEXPECTED-${status} | ${testName}${message ? ` | ${message}` : ''}`;

// Mirrors the "FAILURE-TYPE | testNameOrFilePath | message" branch of the
// backend's get_error_search_term_and_path() (treeherder/model/error_summary.py)
// so a harness failure line gets the same `path_end` the bug_suggestions API
// derives from it, and the two can be matched.
const LEAK_RE = /\d+ bytes leaked \(.+\)$|leak at .+$/;
const REFTEST_RE = /\s+[=!]=\s+.*/;
const MARIONETTE_RE = /.+marionette([_harness/]?).*\/test_.+.py ([A-Za-z]+).+/;

const pathEndOfLine = (line) => {
  const tokens = line.split(' | ');
  if (tokens.length < 3) return null;
  const isCrash = tokens[0].includes('PROCESS-CRASH');
  const message = isCrash ? tokens[1] : tokens[2];
  if (LEAK_RE.test(message)) return null;
  let path = (isCrash ? tokens[2] : tokens[1])
    .replace(REFTEST_RE, '')
    .replace(/\\/g, '/');
  if (MARIONETTE_RE.test(path)) path = `${path.split('.py ')[0]}.py`;
  return path;
};

// CI builds embed source paths under "checkouts/gecko/"; the repo-relative
// part is what a reader wants (the resource usage profile strips the same
// prefix).
const CHECKOUTS_GECKO = 'checkouts/gecko/';

const repoRelativePath = (path) => {
  const index = path.lastIndexOf(CHECKOUTS_GECKO);
  return index === -1 ? path : path.slice(index + CHECKOUTS_GECKO.length);
};

// "<file>:<lineno>[:<column>]" of a ubsan_error record, or null when the
// runtime printed no source location.
const sourceLocationOf = (record, display = false) => {
  if (!record.file) return null;
  let location = display ? repoRelativePath(record.file) : record.file;
  if (Number.isFinite(record.lineno)) {
    location += `:${record.lineno}`;
    if (Number.isFinite(record.column)) location += `:${record.column}`;
  }
  return location;
};

// One frame of a sanitizer report's `stack`: "<function> <file>:<line>:<col>"
// (repo-relative), or "<function> <module>+<offset>" when the frame has no
// source location.
const frameLineOf = (frame) => {
  if (typeof frame === 'string') return frame;
  if (!frame || typeof frame !== 'object') return '';
  let location = null;
  if (frame.file) {
    location = sourceLocationOf(
      { file: frame.file, lineno: frame.line, column: frame.column },
      true,
    );
  } else if (frame.module) {
    const offset = frame.module_offset ?? frame.offset;
    location = offset ? `${frame.module}+${offset}` : frame.module;
  }
  return [frame.function, location].filter(Boolean).join(' ');
};

// The lines of a record's `stack`: the text of a test result or a `log` line,
// as the TBPL formatter prints it, or the frame list of a sanitizer report.
// Indentation is kept (a Python traceback's code lines); blank lines (the
// trailing newline, the gaps of a traceback) are dropped.
const stackLinesOf = (stack) => {
  let lines = [];
  if (typeof stack === 'string') {
    lines = stack.split(PYTHON_LINE_BREAK_RE);
  } else if (Array.isArray(stack)) {
    lines = stack.map(frameLineOf);
  }
  return lines.map((line) => line.trimEnd()).filter((line) => line.trim());
};

// Most lines of a stack shown over its failure line: a tooltip does not
// scroll, and a sanitizer report can run to dozens of frames.
export const MAX_STACK_LINES = 30;

// The text shown over a failure line for its record's `stack`, or null when
// it has none.
const stackTextOf = (stack) => {
  const lines = stackLinesOf(stack);
  if (!lines.length) return null;
  if (lines.length <= MAX_STACK_LINES) return lines.join('\n');
  const more = lines.length - MAX_STACK_LINES;
  return [
    ...lines.slice(0, MAX_STACK_LINES),
    `… ${more} more line${more === 1 ? '' : 's'}`,
  ].join('\n');
};

// The SUMMARY line compiler-rt prints for a report: the only line of it
// Treeherder's log parser keeps for the classic Failure Summary.
const ubsanClassicLine = (record) => {
  const kind = record.kind || 'undefined-behavior';
  const location = sourceLocationOf(record);
  return `SUMMARY: UndefinedBehaviorSanitizer: ${kind}${
    location ? ` ${location}` : ''
  }`;
};

// Objects whose leak the TBPL formatter names in the line instead of the
// byte count, in the order it checks them.
const BIG_LEAKERS = [
  'nsGlobalWindowInner',
  'nsGlobalWindowOuter',
  'Document',
  'nsDocShell',
  'BrowsingContext',
  'SystemGlobal',
];

// The TEST-UNEXPECTED-FAIL line TbplFormatter.mozleak_total prints for a
// failing leak total, or null when the total is not a failure.
const leakcheckLine = (record) => {
  const { process, bytes, threshold, objects = [] } = record;
  if (bytes === null || bytes === undefined) {
    if (record.induced_crash || record.ignore_missing) return null;
    return `TEST-UNEXPECTED-FAIL | leakcheck | ${process} missing output line for total leaks!`;
  }
  if (bytes === 0 || !(bytes > (threshold ?? 0))) return null;
  const big = BIG_LEAKERS.find((name) => objects.includes(name));
  if (big) {
    return `TEST-UNEXPECTED-FAIL | leakcheck large ${big} | ${record.scope}`;
  }
  const shown = objects.slice(0, 5).join(', ');
  const summary = objects.length > 5 ? `${shown}, ...` : shown;
  return `TEST-UNEXPECTED-FAIL | leakcheck | ${process} ${bytes} bytes leaked (${summary})`;
};

// The ERROR line TbplFormatter.lsan_summary prints, or null when every leak
// was allowed.
const lsanSummaryLine = (record) => {
  if (record.allowed) return null;
  return `ERROR | LeakSanitizer | SUMMARY: AddressSanitizer: ${record.bytes} byte(s) leaked in ${record.allocations} allocation(s).`;
};

// The TEST-UNEXPECTED-FAIL line TbplFormatter.lsan_leak prints, or null when
// the leak matched an allow rule.
const lsanLeakLine = (record) => {
  if (record.allowed_match) return null;
  return `TEST-UNEXPECTED-FAIL | LeakSanitizer | leak at ${(record.frames ?? []).join(', ')}`;
};

// The minidump name TbplFormatter.crash puts after PROCESS-CRASH: the file
// name of the record's `minidump_path`, less its extension.
const minidumpNameOf = (minidumpPath) =>
  (minidumpPath || '')
    .split(/[\\/]/)
    .pop()
    .replace(/\.[^.]*$/, '') || null;

// The first line TbplFormatter.crash prints for a crash, which the classic
// Failure Summary shows: the message the Summary tab shows and that classic
// line, both cleaned as the backend cleans it (without the minidump name for
// an older artifact), and the part of the line the task log holds as is,
// short enough for the log link.
const crashLineOf = (record) => {
  const scope = record.test || `pid: ${record.process}`;
  let message;
  let logText;
  if (record.java_stack) {
    message = record.java_stack.split('\n').slice(0, 2).join(' ');
    logText = `${scope} | ${message}`;
  } else {
    message = `${record.reason ?? 'application crashed'} [${
      record.signature || 'unknown top frame'
    }]`;
    logText = `${message} | ${scope}`;
  }
  const name = minidumpNameOf(record.minidump_path);
  const prefix = name ? `PROCESS-CRASH | ${name}` : 'PROCESS-CRASH';
  return {
    message: cleanedLine(message),
    classicLine: cleanedLine(`${prefix} | ${logText}`),
    logText,
  };
};

// The end xpcshell logs for a test that timed out in its parallel phase, and
// that it will run again at the end: it gives TIMEOUT as the expected status,
// so mozlog leaves `expected` out, and nothing flags the retry. Only a suite
// that never ended makes it a retry that did not run.
const isUnflaggedRetry = (record) =>
  record.status === 'TIMEOUT' &&
  !('expected' in record) &&
  !('will_retry' in record) &&
  record.message === 'Test timed out';

/**
 * Build the Summary tab data from a `*_testsummary.jsonl` artifact.
 *
 * @param {string|Array} content Raw artifact text, or an array of raw lines /
 *   already-parsed event objects.
 * @returns {{
 *   groups: Array<{
 *     name: string,
 *     counts: Object,
 *     tests: Array<{
 *       name: string,
 *       status: string,
 *       success: boolean,
 *       retried: boolean,
 *       notFinished?: 'interrupted' | 'awaitingRetry',
 *       harness?: true,
 *       crash?: true,
 *       pathEnd?: ?string,
 *       results: Array<{ status: string, success: boolean, message: ?string, messages: string[], logTime: ?number, logTimes: Array<?number>, stacks: Array<?string>, start: ?number, end: ?number, duration: ?number, classicLine?: string, logText?: string, classicStackLines?: string[] }>,
 *     }>,
 *   }>,
 *   counts: Object,
 *   realFailCounts: Object,
 *   otherFailures: number,
 *   interrupted: boolean,
 * }}
 */
export const buildTestSummary = (content) => {
  const lines = parseLines(content);

  // group name -> Map(test name -> { name, results })
  const groups = new Map();

  const recordEntry = (entry, key = entry.test) => {
    const groupName = entry.group || NO_GROUP;
    if (!groups.has(groupName)) {
      groups.set(groupName, new Map());
    }
    const tests = groups.get(groupName);

    if (!tests.has(key)) {
      const test = { name: entry.test, results: [] };
      if (entry.harness) {
        test.harness = true;
        test.pathEnd = entry.pathEnd;
      }
      if (entry.crash) test.crash = true;
      tests.set(key, test);
    }
    const messages = entry.messages || (entry.message ? [entry.message] : []);
    const logTime = entry.logTime ?? null;
    const result = {
      status: entry.status,
      success: entry.success,
      message: entry.message,
      messages,
      // The status of the record behind each message: a failing subtest's
      // own, or the test end's.
      statuses: entry.statuses || messages.map(() => entry.status),
      // When the record that produced the result was logged, and one per
      // message (a subtest failure links to its own log line).
      logTime,
      logTimes: entry.logTimes || messages.map(() => logTime),
      // The stack of the record behind each message, shown over its line.
      stacks: entry.stacks || messages.map(() => null),
      start: entry.start,
      end: entry.end,
      duration: entry.duration,
    };
    // The text the classic Failure Summary shows for this result, when it is
    // not the message itself.
    if (entry.classicLine) result.classicLine = entry.classicLine;
    // The text the record printed in the task log, when it is neither.
    if (entry.logText) result.logText = entry.logText;
    // The run passed, one of its results being a known intermittent: which
    // ones, as `{ status, expected, subtest }` (no subtest for the end of the
    // test).
    if (entry.knownIntermittent) {
      result.knownIntermittent = true;
      result.knownIntermittents = entry.knownIntermittents || [];
    }
    // The lines of its stack the classic Failure Summary lists under the
    // message, which this one shows over it.
    if (entry.classicStackLines?.length) {
      result.classicStackLines = entry.classicStackLines;
    }
    tests.get(key).results.push(result);
    return result;
  };

  // Open `test_start` events awaiting their `test_end`, queued per run key
  // (subsuite and test id). A key holds several when the harness started the
  // test over without ending it (it restarted the manifest): the `test_end`
  // that follows closes them all, as the one run that did finish.
  const pending = new Map();
  // The group most recently opened by `group_start`, used as a fallback when a
  // test event carries no `group` of its own.
  let currentGroup = null;
  // Groups seen so far, to file a harness line under the manifest it names
  // even when it arrives after that group's `group_end`.
  const knownGroups = new Set();
  let harnessLines = 0;
  let crashes = 0;
  // The run of the latest `test_start` until its `test_end`, to file an
  // `error_line` under the group of the test that printed it.
  let openRun = null;
  // Normalized text of every console line the records so far printed as a
  // failure, one per line of a multi-line message, to drop the `error_line`
  // records repeating one.
  const coveredLines = new Set();

  const cover = (text) => {
    if (!text) return;
    text.split(PYTHON_LINE_BREAK_RE).forEach((part) => {
      coveredLines.add(comparableLine(part));
    });
  };

  // The result each test's latest `test_end` produced, so the subtest results
  // the harness replays after that `test_end` can still enrich it.
  const lastClosed = new Map();

  // Suites are numbered in the order of their `suite_start`; `currentSuite`
  // is the open one, null before the first and in an artifact with no suite
  // records. A suite that is not in `endedSuites` once the artifact is read
  // never ended: the harness stopped in the middle of it.
  let suiteCount = 0;
  let currentSuite = null;
  const endedSuites = new Set();
  const suiteNeverEnded = (suite) => suite !== null && !endedSuites.has(suite);
  // The suite each result was given in.
  const suiteOf = new WeakMap();
  // Results of a `test_start` no `test_end` followed.
  const incompleteResults = new WeakSet();
  // Results of a run the harness meant to retry: true when the record says so
  // (`will_retry`), false when only its shape does.
  const retryFlagged = new WeakMap();
  // Closed results a replayed status has already overwritten the messages of.
  const replayedInto = new WeakSet();

  // File a failure that is not a test result (a harness line, a sanitizer
  // report, a leak total) as its own entry: two identical lines are two
  // failures, not one test run twice. An `error_line` (`consoleLine`) covers
  // nothing, so a second identical one is still filed. The `stack` is shown
  // over the first line; `classicStackLines` are the lines of it the record
  // printed as failure lines.
  const recordHarnessLine = ({
    message,
    moreLines = [],
    stack = null,
    classicStackLines = [],
    group,
    logTime,
    classicLine,
    logText,
    consoleLine = false,
  }) => {
    if (!consoleLine) {
      cover(message);
      cover(classicLine);
      moreLines.forEach(cover);
      classicStackLines.forEach(cover);
    }
    const pathEnd = pathEndOfLine(message);
    harnessLines += 1;
    recordEntry(
      {
        test: pathEnd || message,
        group,
        status: HARNESS_STATUS,
        success: false,
        message,
        messages: [message, ...moreLines],
        logTime,
        stacks: [stack, ...moreLines.map(() => null)],
        start: null,
        end: null,
        duration: null,
        harness: true,
        pathEnd,
        classicLine,
        logText,
        classicStackLines,
      },
      `harness:${harnessLines}`,
    );
  };

  lines.forEach((line) => {
    if (!line) return;

    switch (line.action) {
      case 'suite_start':
        suiteCount += 1;
        currentSuite = suiteCount;
        return;
      case 'suite_end':
        if (currentSuite !== null) endedSuites.add(currentSuite);
        currentSuite = null;
        return;
      case 'group_start':
        if (line.name) knownGroups.add(line.name);
        currentGroup = line.name || currentGroup;
        return;
      case 'group_end':
        currentGroup = null;
        return;
      case 'test_start': {
        if (!line.test) return;
        const run = {
          group: line.group || currentGroup,
          suite: currentSuite,
          start: finiteOrNull(line.time),
          // Messages from unexpected `test_status` (subtest) events, which are
          // usually more descriptive than the parent `test_end` message.
          subtestFailures: [],
          // The subtests that came out as known intermittents.
          knownIntermittents: [],
        };
        const runKey = runKeyOf(line);
        if (!pending.has(runKey)) pending.set(runKey, []);
        pending.get(runKey).push(run);
        openRun = run;
        return;
      }
      case 'test_status': {
        // A subtest result. Only the unexpected ones make failure lines, which
        // enrich the parent test's; a known intermittent only marks its run.
        // The pending run's *first* queued start owns the in-progress subtests.
        if (!line.test) return;
        const outcome = resultOutcome(line);
        if (outcome === EXPECTED || outcome === WILL_RETRY) return;
        const runKey = runKeyOf(line);
        const queue = pending.get(runKey);
        const run = queue?.length ? queue[0] : null;
        if (outcome === KNOWN_INTERMITTENT) {
          const known = {
            status: line.status,
            expected: line.expected,
            subtest: line.subtest || null,
          };
          const closed = run ? null : lastClosed.get(runKey);
          if (run) {
            run.knownIntermittents.push(known);
          } else if (closed) {
            closed.knownIntermittent = true;
            closed.knownIntermittents = [
              ...(closed.knownIntermittents || []),
              known,
            ];
          }
          return;
        }
        const testName = testIdOf(line.test);
        // Either field alone can carry the whole signal: mochitest reports a
        // timeout as `subtest: 'Test timed out.'` with an empty `message`.
        const text = failureText(line);
        cover(testFailureLine(line.status, testName, text));
        if (!text) return;
        const failure = {
          status: line.status,
          message: text,
          logTime: logTimeOf(line),
          stack: stackTextOf(line.stack),
        };
        if (run) {
          run.subtestFailures.push(failure);
          return;
        }
        // No run open: the harness is replaying the log of the run that just
        // ended, or reporting a shutdown leak of a test that passed. Fold the
        // failure into that result, replacing the generic `test_end` message
        // the first time. A run that passed fails on it; a run the harness
        // closed as an expected failure it will retry is left alone, that
        // later run being the result.
        const closed = lastClosed.get(runKey);
        if (!closed) return;
        if (closed.success) {
          if (!PASSING_STATUSES.has(closed.status)) return;
          closed.success = false;
          closed.status = line.status;
        }
        if (!replayedInto.has(closed)) {
          replayedInto.add(closed);
          closed.messages = [];
          closed.statuses = [];
          closed.logTimes = [];
          closed.stacks = [];
        }
        const key = messageKey(failure.message);
        if (closed.messages.some((message) => messageKey(message) === key)) {
          return;
        }
        closed.messages.push(failure.message);
        closed.statuses.push(failure.status);
        closed.logTimes.push(failure.logTime);
        closed.stacks.push(failure.stack);
        closed.message = closed.messages.join(' | ');
        return;
      }
      case 'test_end': {
        if (!line.test) return;
        const runKey = runKeyOf(line);
        const testName = testIdOf(line.test);
        // Every start of the test still open. The run ending here is the one
        // started last; the starts before it are runs the harness started
        // over, which only leave the results their subtests reported.
        const started = pending.get(runKey) || [];
        pending.delete(runKey);
        if (started.includes(openRun)) openRun = null;
        const run = started.length ? started[started.length - 1] : null;
        const start = run ? run.start : null;
        const end = finiteOrNull(line.time);
        const outcome = resultOutcome(line);
        const endUnexpected = outcome === UNEXPECTED;
        const subtestFailures = started.flatMap((each) => each.subtestFailures);
        // The run failed when its end did, or any of its subtests: a
        // web-platform-test with subtests ends OK whenever the harness ran it,
        // and they decide.
        const success = !endUnexpected && !subtestFailures.length;
        const endFailure = (message) => ({
          status: line.status,
          message,
          logTime: end,
          stack: stackTextOf(line.stack),
        });
        // A failing end keeps its message beside the subtest ones: it names
        // the failure mode ("Test timed out") and is a line of the classic
        // Failure Summary too. Each stays separate so the Summary tab renders
        // one failure line per message. The message of an end that passed is
        // the text of its run.
        let failures;
        if (endUnexpected) {
          const text = failureText(line);
          cover(testFailureLine(line.status, testName, text));
          failures = [...subtestFailures, endFailure(text)];
        } else if (subtestFailures.length) {
          failures = subtestFailures;
        } else {
          failures = line.message ? [endFailure(line.message)] : [];
        }
        failures = dedupeFailures(failures);
        const messages = failures.map((failure) => failure.message);
        const message = messages.length ? messages.join(' | ') : null;
        // The status of the run is its end's, unless only subtests failed:
        // then the most severe of theirs.
        const status =
          endUnexpected || success
            ? line.status
            : worstStatus(subtestFailures.map((failure) => failure.status));
        const knownIntermittents = started.flatMap(
          (each) => each.knownIntermittents,
        );
        if (outcome === KNOWN_INTERMITTENT) {
          knownIntermittents.push({
            status: line.status,
            expected: line.expected,
            subtest: null,
          });
        }
        const result = recordEntry(
          {
            test: testName,
            group: line.group || run?.group || currentGroup,
            status,
            success,
            knownIntermittent: success && knownIntermittents.length > 0,
            knownIntermittents,
            message,
            messages,
            statuses: failures.map((failure) => failure.status),
            logTime: end,
            logTimes: failures.map((failure) => failure.logTime),
            stacks: failures.map((failure) => failure.stack),
            start,
            end,
            duration: durationOf(start, end),
          },
          runKey,
        );
        lastClosed.set(runKey, result);
        suiteOf.set(result, run ? run.suite : currentSuite);
        if (success && outcome === WILL_RETRY) {
          retryFlagged.set(result, true);
        } else if (success && isUnflaggedRetry(line)) {
          retryFlagged.set(result, false);
        }
        return;
      }
      case 'crash': {
        const testName = line.test || line.signature || '(unknown test)';
        const { message, classicLine, logText } = crashLineOf(line);
        cover(classicLine);
        // A crash is a line of its own, not a run of the test it names: that
        // test's `test_end` says how the run came out (the harness can expect
        // the crash, or know it as an intermittent), and two crashes of one
        // test are two lines.
        crashes += 1;
        recordEntry(
          {
            test: testName,
            group: line.group || currentGroup,
            status: 'CRASH',
            success: false,
            message,
            logTime: logTimeOf(line),
            start: null,
            end: null,
            duration: null,
            classicLine,
            logText,
            crash: true,
          },
          `crash:${crashes}`,
        );
        return;
      }
      case 'log': {
        // Only ERROR/CRITICAL lines reach the artifact (mozlog's
        // TestSummaryFormatter filters the rest); be defensive anyway.
        if (!line.message || !FAILURE_LOG_LEVELS.has(line.level)) return;
        const [message, ...moreLines] = line.message
          .split(PYTHON_LINE_BREAK_RE)
          .map((part) => part.trimEnd())
          .filter((part) => part.trim());
        if (!message) return;
        const tokens = message.split(' | ');
        const scope = tokens.length > 1 ? tokens[tokens.length - 1].trim() : '';
        recordHarnessLine({
          message,
          moreLines,
          stack: stackTextOf(line.stack),
          // The TBPL formatter prints a text stack under the message, each
          // line of it logged at the record's level.
          classicStackLines:
            typeof line.stack === 'string' ? stackLinesOf(line.stack) : [],
          group: knownGroups.has(scope) ? scope : currentGroup,
          logTime: logTimeOf(line),
        });
        return;
      }
      case 'ubsan_error': {
        // Shown as "UndefinedBehaviorSanitizer | <test> | <message> at
        // <file>:<lineno>:<column>", the failure-line shape whose middle token
        // is the test path, so bugs match on it and the bug filer names the
        // test. The test path is unknown between tests.
        if (!line.message) return;
        const location = sourceLocationOf(line, true);
        const detail = location
          ? `${line.message} at ${location}`
          : line.message;
        const message = line.test
          ? `UndefinedBehaviorSanitizer | ${line.test} | ${detail}`
          : `UndefinedBehaviorSanitizer | ${detail}`;
        recordHarnessLine({
          message,
          stack: stackTextOf(line.stack),
          group:
            line.group ||
            (knownGroups.has(line.scope) ? line.scope : currentGroup),
          logTime: logTimeOf(line),
          classicLine: ubsanClassicLine(line),
        });
        return;
      }
      case 'mozleak_total': {
        // Shown as the line the TBPL formatter prints, which is what the
        // classic Failure Summary has for it.
        const message = leakcheckLine(line);
        if (!message) return;
        recordHarnessLine({
          message,
          group: knownGroups.has(line.scope) ? line.scope : currentGroup,
          logTime: logTimeOf(line),
        });
        return;
      }
      case 'lsan_summary': {
        // The report's totals carry no scope: filed under the open group.
        const message = lsanSummaryLine(line);
        if (!message) return;
        recordHarnessLine({
          message,
          group: currentGroup,
          logTime: logTimeOf(line),
        });
        return;
      }
      case 'lsan_leak': {
        const message = lsanLeakLine(line);
        if (!message) return;
        recordHarnessLine({
          message,
          stack: stackTextOf(line.stack),
          group: knownGroups.has(line.scope) ? line.scope : currentGroup,
          logTime: logTimeOf(line),
        });
        return;
      }
      case 'error_line': {
        const printed = (line.message || '').trimEnd();
        const covered = coveredLines.has(comparableLine(printed));
        if (!printed.trim() || covered) return;
        // Shown as the classic Failure Summary shows it, which also gives it
        // the backend's path_end; a line it cut is matched on the cut text.
        const message = cleanedLine(printed);
        const classicLine = cleanedLine(
          printed.slice(0, CLASSIC_MESSAGE_LENGTH),
        );
        recordHarnessLine({
          message,
          group: openRun?.group || currentGroup,
          logTime: logTimeOf(line),
          classicLine: classicLine === message ? undefined : classicLine,
          logText: printed === message ? undefined : printed,
          consoleLine: true,
        });
        return;
      }
      default:
    }
  });

  // Any `test_start` still open was followed by no `test_end` of its test: the
  // run did not finish, which we surface as a crash so it is not silently
  // dropped.
  pending.forEach((queue, runKey) => {
    const [, testName] = JSON.parse(runKey);
    queue.forEach((run) => {
      const result = recordEntry(
        {
          test: testName,
          group: run.group,
          status: INCOMPLETE_STATUS,
          success: false,
          message: 'Test started but never finished',
          logTime: run.start,
          start: run.start,
          end: null,
          duration: null,
        },
        runKey,
      );
      suiteOf.set(result, run.suite);
      incompleteResults.add(result);
    });
  });

  // Why the last run of a test left it with no result, if it did: the harness
  // stopped while running it, or before the retry it owed it. A record
  // flagged `will_retry` with no run after it says so on its own; the end
  // xpcshell logs for a timeout it will retry is only told from an expected
  // timeout by its suite never ending.
  const notFinishedReason = (result) => {
    const cut = suiteNeverEnded(suiteOf.get(result) ?? null);
    if (incompleteResults.has(result)) return cut ? INTERRUPTED : null;
    if (retryFlagged.has(result)) {
      return retryFlagged.get(result) || cut ? AWAITING_RETRY : null;
    }
    return null;
  };

  const overallCounts = emptyCounts();
  // Per-status counts of every failing entry, tests or not.
  const overallRealFailCounts = {};
  // Failing entries that are not tests (harness lines, sanitizer and leak
  // reports, console lines, crashes): the harness does not count them as
  // failed tests, and a job can pass with some.
  let otherFailures = 0;

  const groupList = Array.from(groups.entries()).map(([name, tests]) => {
    const groupCounts = emptyCounts();

    const testList = Array.from(tests.values()).map((test) => {
      // The "final" status/success is the last run of the test (handles retries).
      const lastResult = test.results[test.results.length - 1];
      // A test the harness did not finish is not a failure: no line, and a
      // count of its own.
      const notFinished = notFinishedReason(lastResult);
      if (notFinished) {
        lastResult.notFinished = notFinished;
        lastResult.success = true;
      }
      const { status, success } = lastResult;
      // Harness failures and crashes are not tests: they stay out of the test
      // tallies, so "N tests" keeps meaning tests.
      if (test.harness || test.crash) {
        otherFailures += 1;
      } else {
        tallyStatus(groupCounts, status);
        tallyStatus(overallCounts, status);
        tallyOutcome(groupCounts, lastResult);
        tallyOutcome(overallCounts, lastResult);
      }
      if (!success) {
        overallRealFailCounts[status] =
          (overallRealFailCounts[status] || 0) + 1;
      }
      return {
        ...test,
        status,
        success,
        retried: test.results.length > 1,
        ...(notFinished ? { notFinished } : {}),
      };
    });

    return { name, counts: groupCounts, tests: testList };
  });

  return {
    groups: groupList,
    counts: overallCounts,
    realFailCounts: overallRealFailCounts,
    otherFailures,
    // A suite never ended: something stopped the harness in the middle of it.
    interrupted: suiteCount > endedSuites.size,
  };
};

// What the list of known intermittents says of one: the status it gave in
// place of the expected one, and the subtest when it is not the test itself.
const knownIntermittentText = ({ status, expected, subtest }) =>
  `${status} (expected ${expected})${subtest ? ` - ${subtest}` : ''}`;

// What the list of tests not finished says of one: what the harness still
// owed it when it stopped.
const notFinishedText = ({ status, notFinished }) =>
  notFinished === AWAITING_RETRY
    ? `awaiting retry after ${status}`
    : 'running when the harness stopped';

/**
 * The tests behind the `skipped`, `knownIntermittent` and `notFinished` counts
 * of a `buildTestSummary()` result, by group and in the order of the artifact,
 * for the Summary tab to list them. A skipped test comes with the reason its
 * `test_end` gave, when it gave one; a known intermittent with the statuses
 * that made it one; a test not finished with what the harness still owed it.
 *
 * @param {ReturnType<typeof buildTestSummary>|null} summary
 * @returns {{ skipped: Array<{ name: string, tests: Array<{ name: string, details: string[] }> }>, knownIntermittent: Array<{ name: string, tests: Array<{ name: string, details: string[] }> }>, notFinished: Array<{ name: string, tests: Array<{ name: string, details: string[] }> }> }}
 */
export const listTestsByOutcome = (summary) => {
  const lists = { skipped: [], knownIntermittent: [], notFinished: [] };
  (summary?.groups || []).forEach((group) => {
    const tests = { skipped: [], knownIntermittent: [], notFinished: [] };
    group.tests.forEach((test) => {
      // Not tests, and not counted as such.
      if (test.harness || test.crash) return;
      const lastResult = test.results[test.results.length - 1];
      const outcome = outcomeOf(lastResult);
      if (outcome === 'skipped') {
        tests.skipped.push({
          name: test.name,
          details: lastResult.message ? [lastResult.message] : [],
        });
      } else if (outcome === 'knownIntermittent') {
        const details = (lastResult.knownIntermittents || []).map(
          knownIntermittentText,
        );
        tests.knownIntermittent.push({
          name: test.name,
          details: [...new Set(details)],
        });
      } else if (outcome === 'notFinished') {
        tests.notFinished.push({
          name: test.name,
          details: [notFinishedText(lastResult)],
        });
      }
    });
    Object.keys(lists).forEach((outcome) => {
      if (tests[outcome].length) {
        lists[outcome].push({ name: group.name, tests: tests[outcome] });
      }
    });
  });
  return lists;
};

/**
 * Build a flat, `bug_suggestions`-API-shaped list of the failing tests in a
 * `buildTestSummary()` result, for use by the Summary tab (which
 * reuses BugFiler/InternalIssueFiler but has no Bugzilla suggestion data).
 *
 * @param {ReturnType<typeof buildTestSummary>|null} summary
 * @returns {Array<{ search: string, path_end: ?string, search_terms: string[], logTarget: { texts: string[], time: ?number, after?: string[] }, primary: boolean, testLine?: boolean, classicLine?: string, stack?: string, classicStackLines?: string[], bugs: { open_recent: [], all_others: [] } }>}
 */
export const buildFailureSuggestions = (summary) => {
  if (!summary) return [];

  const suggestions = [];
  summary.groups.forEach((group) => {
    group.tests.forEach((test) => {
      if (test.success) return;
      const lastResult = test.results[test.results.length - 1];
      // A single failing test can emit several unexpected messages (e.g. one
      // subtest failure per line). Render each as its own failure line, mirroring
      // FailureSummaryTab, instead of collapsing them into one joined line.
      const messages = lastResult.messages?.length
        ? lastResult.messages
        : [lastResult.message].filter(Boolean);
      if (!messages.length) messages.push(null);
      const logTextsOf = (message) => [
        ...(test.harness ? [] : [test.name]),
        ...[lastResult.logText ?? lastResult.classicLine ?? message]
          .filter(Boolean)
          .map(firstLogLineOf),
      ];
      messages.forEach((message, index) => {
        // A harness line already is a complete failure line, and a crash
        // record shows as the PROCESS-CRASH line the log printed, so that its
        // minidump name is linked; a test result is rebuilt into the classic
        // "TEST-UNEXPECTED-<status> | test | msg".
        const search = test.harness
          ? message
          : (lastResult.status === 'CRASH' && lastResult.classicLine) ||
            testFailureLine(
              lastResult.statuses?.[index] ?? test.status,
              test.name,
              message,
            );
        const suggestion = {
          search,
          path_end: test.harness ? test.pathEnd : test.name,
          search_terms: getSearchWords(search),
          // What the log viewer needs to find the record behind this message
          // in the task log: the text it printed, the test path first (on its
          // own it still finds the test), and when.
          logTarget: {
            texts: logTextsOf(message),
            time: lastResult.logTimes?.[index] ?? lastResult.logTime ?? null,
            // The later lines of a harness entry (the rest of a multi-line
            // message) were printed right under its first one, and are looked
            // for from there: a short line is found elsewhere in the log.
            ...(test.harness && index > 0
              ? { after: logTextsOf(messages[0]) }
              : {}),
          },
          // Bug suggestions match on test path, so every line of a test would
          // otherwise get the same bugs. Only the first line carries them.
          primary: index === 0,
          bugs: { open_recent: [], all_others: [] },
        };
        // A line of a test, which can have many (one per failing subtest): the
        // Summary tab folds them past the first few. Not a harness error or a
        // crash.
        if (!test.harness && !test.crash) suggestion.testLine = true;
        // What the classic Failure Summary shows for this line when that is
        // not `search` itself (a UBSan report), to match the two summaries.
        if (lastResult.classicLine) {
          suggestion.classicLine = lastResult.classicLine;
        }
        // The stack of the record behind this line, shown over it.
        const stack = lastResult.stacks?.[index];
        if (stack) suggestion.stack = stack;
        // The lines of that stack the classic Failure Summary lists under it,
        // to match the two summaries.
        if (index === 0 && lastResult.classicStackLines) {
          suggestion.classicStackLines = lastResult.classicStackLines;
        }
        suggestions.push(suggestion);
      });
    });
  });
  return suggestions;
};

// Normalize a test path so the testsummary test name and the bug_suggestions
// `path_end` (which the backend trims/cleans) can be compared. We keep only the
// trailing slash-free form so a full manifest path matches its `path_end`.
const normalizePath = (path) =>
  (path || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

// True when a bug_suggestion's path matches a failing test's path. The backend
// may store either the full path or only its tail in `path_end`, so we accept
// an exact match or one being the suffix of the other.
const pathsMatch = (testPath, bugPath) => {
  if (!testPath || !bugPath) return false;
  const a = normalizePath(testPath);
  const b = normalizePath(bugPath);
  if (!a || !b) return false;
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
};

const bugKey = (bug) => bug.id ?? bug.internal_id;

const mergeBugs = (target, incoming) => {
  const seen = new Set(target.map(bugKey));
  incoming.forEach((bug) => {
    const key = bugKey(bug);
    if (!seen.has(key)) {
      seen.add(key);
      target.push(bug);
    }
  });
};

// Mirror the validity flags FailureSummaryTab derives from the bug_suggestions
// API, so SummaryItem can reuse the same display logic.
const decorateBugs = (suggestion) => {
  const { bugs } = suggestion;
  bugs.too_many_open_recent = bugs.open_recent.length > thBugSuggestionLimit;
  bugs.too_many_all_others = bugs.all_others.length > thBugSuggestionLimit;
  suggestion.valid_open_recent =
    bugs.open_recent.length > 0 && !bugs.too_many_open_recent;
  suggestion.valid_all_others =
    bugs.all_others.length > 0 &&
    !bugs.too_many_all_others &&
    !bugs.too_many_open_recent;
  suggestion.showBugSuggestions =
    suggestion.valid_open_recent || suggestion.valid_all_others;
};

/**
 * A "new failure" line: a three-part `search` that is either flagged new in
 * the revision or, on try, has never been seen before (`counter === 0`).
 * Shared by the Summary and the classic Failure Summary tabs so both flag the
 * same lines.
 *
 * @param {{ search: string, failure_new_in_rev: ?boolean, counter: ?number }} suggestion
 * @param {string} repoName
 * @returns {boolean}
 */
export const isNewFailureLine = (suggestion, repoName) =>
  suggestion.search.split(' | ').length === 3 &&
  (suggestion.failure_new_in_rev === true ||
    (suggestion.counter === 0 && thTryRepos.includes(repoName)));

/**
 * Where the new failure lines of a list are: how many there are, for the
 * banner, and the index of the first one, the only line flagged "NEW".
 *
 * @param {Array<{ search: string, failure_new_in_rev: ?boolean, counter: ?number }>} suggestions
 * @param {string} repoName
 * @returns {{ count: number, firstIndex: number }}
 */
export const findNewFailureLines = (suggestions, repoName) => {
  const isNew = (suggestion) => isNewFailureLine(suggestion, repoName);

  return {
    count: suggestions.filter(isNew).length,
    firstIndex: suggestions.findIndex(isNew),
  };
};

// The text a line is compared on: cleaned as the backend cleans the classic
// line, however it is spaced.
const normalizeSearchLine = (search) =>
  cleanedLine((search || '').replace(/\s+/g, ' '));

// The minidump name TbplFormatter puts after PROCESS-CRASH: artifacts written
// before `minidump_path` was kept have none, so crash lines are compared
// without it.
const MINIDUMP_NAME_RE =
  /^PROCESS-CRASH \| [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} \| /i;

// The text two summaries are compared on: what a line says, not how it is
// spaced or which minidump it names.
const comparableLine = (search) =>
  normalizeSearchLine(search).replace(MINIDUMP_NAME_RE, 'PROCESS-CRASH | ');

/**
 * Enrich the testsummary-derived failure suggestions with the Bugzilla bug
 * suggestions returned by the `/bug_suggestions/` API.
 *
 * The testsummary artifact gives us the canonical list of failing tests, but
 * carries no Bugzilla data; the API gives us bugs keyed by log error line. A
 * classic line the summary holds with the same text gives its bugs to that
 * line (to the first line of its test, the one carrying the bugs) and to no
 * other: the leakcheck line of each process shares the path "leakcheck" with
 * the others yet keeps its own bugs, and a line with no path at all (a leak
 * total, a LeakSanitizer report) still gets them. The classic lines left,
 * worded differently or missing from the artifact, go by test path
 * (`path_end`) to every failing test they match, merging when several map to
 * one test.
 *
 * Whether a line is new (`failure_new_in_rev` / `counter`) is copied from the
 * API line with the same text too: the backend decides it per line, so
 * another message of the same test being new says nothing about this one. A
 * line the classic summary prints differently is matched on that classic
 * text.
 *
 * @param {ReturnType<typeof buildFailureSuggestions>} failureSuggestions
 * @param {Array<{ search: string, path_end: ?string, failure_new_in_rev: ?boolean, counter: ?number, bugs: { open_recent: [], all_others: [] } }>} bugSuggestions
 * @returns {typeof failureSuggestions} the same suggestions, bugs attached.
 */
export const matchBugSuggestions = (failureSuggestions, bugSuggestions) => {
  if (!failureSuggestions || !failureSuggestions.length)
    return failureSuggestions;
  if (!bugSuggestions || !bugSuggestions.length) {
    failureSuggestions.forEach(decorateBugs);
    return failureSuggestions;
  }

  // The text a summary line is matched on: the classic one when it differs.
  const textOf = (suggestion) =>
    normalizeSearchLine(suggestion.classicLine ?? suggestion.search);

  const classicByLine = new Map();
  bugSuggestions.forEach((bugSuggestion) => {
    const key = normalizeSearchLine(bugSuggestion.search);
    if (!classicByLine.has(key)) classicByLine.set(key, bugSuggestion);
  });

  // The texts of each test's lines, under the first line of the test, which
  // carries the bugs: a test's other lines follow its first one.
  const textsByPrimary = new Map();
  let primary = null;
  failureSuggestions.forEach((suggestion) => {
    if (suggestion.primary !== false || !primary) {
      primary = suggestion;
      textsByPrimary.set(primary, new Set());
    }
    textsByPrimary.get(primary).add(textOf(suggestion));
  });
  // A classic line with one of these texts belongs to that line's test only.
  const claimedTexts = new Set(failureSuggestions.map(textOf).filter(Boolean));

  failureSuggestions.forEach((suggestion) => {
    // Every line gets this, primary or not: each one is its own message.
    const classic = classicByLine.get(textOf(suggestion));
    suggestion.failure_new_in_rev = classic?.failure_new_in_rev ?? false;
    suggestion.counter = classic?.counter ?? null;

    // Non-primary lines share a test path with the primary one; attaching bugs
    // to them too would duplicate the suggestions under every message line.
    if (suggestion.primary === false) {
      decorateBugs(suggestion);
      return;
    }
    const texts = textsByPrimary.get(suggestion);
    const matches = bugSuggestions.filter((bugSuggestion) => {
      const text = normalizeSearchLine(bugSuggestion.search);
      return claimedTexts.has(text)
        ? texts.has(text)
        : pathsMatch(suggestion.path_end, bugSuggestion.path_end);
    });
    matches.forEach((match) => {
      mergeBugs(suggestion.bugs.open_recent, match.bugs?.open_recent || []);
      mergeBugs(suggestion.bugs.all_others, match.bugs?.all_others || []);
    });
    decorateBugs(suggestion);
  });

  return failureSuggestions;
};

/**
 * Most lines sent to the `/line_bug_suggestions/` API at once, the backend's
 * cap (`MAX_ERROR_LINES`, the classic failure summary's too).
 */
export const MAX_LINE_BUG_SUGGESTIONS = 40;

// What a line is looked up by in the `/line_bug_suggestions/` API: the text
// the log printed, which the backend's search-term rules were written for.
const lookupTextOf = (suggestion) =>
  suggestion.classicLine ?? suggestion.search;

/**
 * The texts of the summary's failure lines the classic `/bug_suggestions/`
 * list holds no line for, by the text match `matchBugSuggestions` copies the
 * "new" flags with. That is every line when the log was not parsed (too big,
 * failed), otherwise the lines worded differently or past the classic list's
 * cap. Distinct texts, at most MAX_LINE_BUG_SUGGESTIONS of them.
 *
 * @param {ReturnType<typeof buildFailureSuggestions>} failureSuggestions
 * @param {Array<{ search: string }>} bugSuggestions
 * @returns {string[]}
 */
export const linesWithoutClassicMatch = (
  failureSuggestions,
  bugSuggestions,
) => {
  const classicLines = new Set(
    (bugSuggestions || []).map((suggestion) =>
      normalizeSearchLine(suggestion.search),
    ),
  );
  const texts = new Set();
  (failureSuggestions || []).forEach((suggestion) => {
    const text = lookupTextOf(suggestion);
    if (text && !classicLines.has(normalizeSearchLine(text))) {
      texts.add(text);
    }
  });
  return [...texts].slice(0, MAX_LINE_BUG_SUGGESTIONS);
};

/**
 * Complete the summary's failure lines with the `/line_bug_suggestions/`
 * results for their text: each line gets its `counter` and
 * `failure_new_in_rev`, and the first line of a test also gets the bugs,
 * merged with any found by test path. The inputs are not modified.
 *
 * @param {ReturnType<typeof matchBugSuggestions>} suggestions
 * @param {?Map<string, { counter: number, failure_new_in_rev: boolean, bugs: { open_recent: [], all_others: [] } }>} resultsByText
 * @returns {typeof suggestions}
 */
export const withLineBugSuggestions = (suggestions, resultsByText) => {
  if (!resultsByText?.size) return suggestions;

  return suggestions.map((suggestion) => {
    const result = resultsByText.get(lookupTextOf(suggestion));
    if (!result) return suggestion;

    const completed = {
      ...suggestion,
      counter: result.counter,
      failure_new_in_rev: result.failure_new_in_rev,
      bugs: {
        open_recent: [...suggestion.bugs.open_recent],
        all_others: [...suggestion.bugs.all_others],
      },
    };
    if (suggestion.primary !== false) {
      mergeBugs(completed.bugs.open_recent, result.bugs?.open_recent || []);
      mergeBugs(completed.bugs.all_others, result.bugs?.all_others || []);
    }
    decorateBugs(completed);
    return completed;
  });
};

// ---------------------------------------------------------------------------
// Classic Failure Summary (`/bug_suggestions/` API) helpers, shared with the
// Summary tab so both views normalize their failure lines identically.

// True when a failure line is the generic per-test noise line ("finished in
// Nms" / "xpcshell return code") for its own test path.
export const isGenericFailure = (search, pathEnd) => {
  const match =
    search.match(/^TEST-UNEXPECTED-\w+ \| (.+?) \| finished in \d+ms$/) ||
    search.match(
      /^TEST-UNEXPECTED-\w+ \| (.+?) \| xpcshell return code: -?\d+$/,
    );

  return match && match[1] === pathEnd;
};

// Drop the lines that carry no signal of their own: `[taskcluster:error] exit
// status N` lines, and generic per-test lines when a specific error exists for
// the same `path_end`. Pure and idempotent — safe to apply to a list that was
// already filtered. A single-line list is returned as-is (matching the classic
// Failure Summary, which only filters when other messages exist).
export const filterGenericFailureLines = (suggestions) => {
  const list = suggestions || [];
  if (list.length <= 1) {
    return [...list];
  }

  // First pass: collect test paths with at least one non-generic error
  const testPathsWithSpecificErrors = new Set();
  list.forEach((suggestion) => {
    if (
      suggestion.path_end &&
      !isGenericFailure(suggestion.search, suggestion.path_end)
    ) {
      testPathsWithSpecificErrors.add(suggestion.path_end);
    }
  });

  // Second pass: filter out generic errors
  return list.filter((suggestion) => {
    // Filter taskcluster errors since there are other messages (length > 1)
    if (/^\[taskcluster:error\] exit status -?\d+$/.test(suggestion.search)) {
      return false;
    }

    // Filter generic per-test errors if this test has specific errors
    return (
      !isGenericFailure(suggestion.search, suggestion.path_end) ||
      !testPathsWithSpecificErrors.has(suggestion.path_end)
    );
  });
};

// A line the Taskcluster worker wrote itself, e.g. `[taskcluster:error] task
// aborted - max run time exceeded`. The worker writes it outside the harness,
// after it killed the task's processes, so no summary.jsonl can hold it.
export const isWorkerLine = (search) =>
  /^\[taskcluster:error\] /.test(search || '');

/**
 * Append the worker lines of the classic `/bug_suggestions/` list, with their
 * bugs and line numbers, to the summary's failure lines. A line is taken only
 * when the classic Failure Summary shows it (`exit status N` is dropped when
 * other lines exist). Returns a new array; the inputs are not modified.
 *
 * @param {ReturnType<typeof matchBugSuggestions>} failureSuggestions
 * @param {Array<{ search: string, line_number: number, bugs: { open_recent: [], all_others: [] } }>} bugSuggestions
 * @returns {typeof failureSuggestions}
 */
export const withWorkerLines = (failureSuggestions, bugSuggestions) => {
  const workerLines = filterGenericFailureLines(bugSuggestions)
    .filter((suggestion) => isWorkerLine(suggestion.search))
    .map((suggestion) => {
      const workerLine = {
        ...suggestion,
        bugs: {
          open_recent: [...(suggestion.bugs?.open_recent || [])],
          all_others: [...(suggestion.bugs?.all_others || [])],
        },
      };
      decorateBugs(workerLine);
      return workerLine;
    });

  return [...(failureSuggestions || []), ...workerLines];
};

/**
 * Most failure lines of one test the Summary tab shows before it folds the
 * rest.
 */
export const MAX_TEST_LINES = 3;

// The line a Python traceback starts with, whatever is printed before it on
// that line ("Error: Traceback (most recent call last):").
const TRACEBACK_START_RE = /Traceback \(most recent call last\):\s*$/;

const indentOf = (text) => text.length - text.trimStart().length;

// Where, in the lines of an error, its tracebacks name their exception: the
// first line less indented than the frame under "Traceback (most recent call
// last):". Empty for an error that holds no traceback.
const exceptionPlaces = (lines) => {
  const places = new Set();
  let inTraceback = false;
  // The indent of the frames of the traceback being read, known from the line
  // under its start.
  let frameIndent = null;
  lines.forEach(({ suggestion }, place) => {
    const text = suggestion.search ?? '';
    if (TRACEBACK_START_RE.test(text)) {
      inTraceback = true;
      frameIndent = null;
    } else if (inTraceback && frameIndent === null) {
      frameIndent = indentOf(text);
    } else if (inTraceback && indentOf(text) < frameIndent) {
      places.add(place);
      inTraceback = false;
    }
  });
  return places;
};

/**
 * The failure lines of the Summary tab by the entry they come from, in order:
 * a test with the lines of its subtests, a harness error with the rest of its
 * message, a line of the worker. A test with many failing subtests buries the
 * other tests, so its lines past the first `limit` are `hidden`, for the tab
 * to fold; never a single line, which the fold would only replace. A line
 * with bug suggestions and the line flagged new are what the reader looks
 * for, and a line read without the ones before it is misread ("Test timed
 * out" has many causes): the test stays `visible` down to the last of them,
 * so a fold only holds the end of a test. A harness error that is a traceback
 * keeps what names it, its first line and the line of each exception, and
 * folds the frames and anything printed after (a whole log, for some); any
 * other long error folds as a test does.
 *
 * @param {?Array<{ primary?: boolean, testLine?: boolean, bugs?: { open_recent: [], all_others: [] } }>} suggestions
 * @param {{ limit?: number, newIndex?: number }} [options] `newIndex` is the place in `suggestions` of the line flagged new (see findNewFailureLines).
 * @returns {Array<{ visible: Array<{ suggestion: object, index: number }>, hidden: Array<{ suggestion: object, index: number }> }>} `index` is the place of the line in `suggestions`.
 */
export const groupFailureLines = (
  suggestions,
  { limit = MAX_TEST_LINES, newIndex = -1 } = {},
) => {
  const entries = [];
  (suggestions || []).forEach((suggestion, index) => {
    // The lines of an entry follow its first one, the only one that is not
    // `primary: false` (see buildFailureSuggestions).
    if (suggestion.primary !== false || !entries.length) entries.push([]);
    entries[entries.length - 1].push({ suggestion, index });
  });
  const pinned = ({ suggestion, index }) =>
    index === newIndex ||
    suggestion.bugs?.open_recent?.length > 0 ||
    suggestion.bugs?.all_others?.length > 0;

  return entries.map((lines) => {
    const exceptions =
      lines[0].suggestion.testLine === true
        ? new Set()
        : exceptionPlaces(lines);
    // The frames of a traceback are the stack of one error, not failure lines
    // of their own: they fold between the lines that name it. Anything else
    // folds from the line after the last one that has to be read.
    const lastPinned = lines.reduce(
      (last, line, place) => (pinned(line) ? place : last),
      -1,
    );
    const hidden = exceptions.size
      ? lines.filter(
          (line, place) =>
            place !== 0 && !exceptions.has(place) && !pinned(line),
        )
      : lines.slice(Math.max(limit, lastPinned + 1));
    if (hidden.length < 2) return { visible: lines, hidden: [] };

    return { visible: lines.filter((line) => !hidden.includes(line)), hidden };
  });
};

// Exact behavior of the classic Failure Summary's filtering: drop generic
// lines, then mark the first occurrence of each test path to show its bugs.
// Mutates `showBugSuggestions` on the kept suggestions.
export const filterGenericFailures = (suggestions) => {
  if (suggestions.length <= 1) {
    return suggestions;
  }

  const filtered = filterGenericFailureLines(suggestions);

  // Mark first occurrence of each test path to show bugs
  const seenTestPaths = new Set();
  filtered.forEach((suggestion) => {
    if (!suggestion.path_end) {
      suggestion.showBugSuggestions = true;
      return;
    }

    suggestion.showBugSuggestions = !seenTestPaths.has(suggestion.path_end);
    seenTestPaths.add(suggestion.path_end);
  });

  return filtered;
};

/**
 * Prepare the raw `/bug_suggestions/` API response for display: derive the
 * bug-validity flags and filter the generic failure lines — the exact
 * processing the classic Failure Summary applies before rendering. Mutates
 * the suggestions (flags) and returns the filtered array.
 */
export const prepareBugSuggestions = (suggestions) => {
  const list = Array.isArray(suggestions) ? suggestions : [];
  list.forEach((suggestion) => {
    suggestion.bugs.too_many_open_recent =
      suggestion.bugs.open_recent.length > thBugSuggestionLimit;
    suggestion.bugs.too_many_all_others =
      suggestion.bugs.all_others.length > thBugSuggestionLimit;
    suggestion.valid_open_recent =
      suggestion.bugs.open_recent.length > 0 &&
      !suggestion.bugs.too_many_open_recent;
    suggestion.valid_all_others =
      suggestion.bugs.all_others.length > 0 &&
      !suggestion.bugs.too_many_all_others &&
      // If we have too many open_recent bugs, we're unlikely to have
      // relevant all_others bugs, so don't show them either.
      !suggestion.bugs.too_many_open_recent;
  });

  return filterGenericFailures(list);
};

// A classic line that is only mozharness's "HH:MM:SS LEVEL -" prefix: the
// empty line printed for a message's trailing newline, which the summary
// drops.
const BARE_PREFIX_LINE_RE = /^\d\d:\d\d:\d\d (?:ERROR|CRITICAL|FATAL) -$/;

/**
 * Compare the testsummary-derived failure lines with the classic
 * `/bug_suggestions/` ones. Both sides go through the same generic-line
 * filter, so noise lines (`finished in Nms`, `[taskcluster:error] exit status
 * N`, a bare mozharness prefix) never count as a divergence; the normalized
 * `search` strings are then set-diffed. Other worker lines only match once
 * withWorkerLines added them. The frames the classic summary lists for a
 * harness error's stack are on the summary's side too, shown over its line.
 *
 * @param {ReturnType<typeof buildFailureSuggestions>} failureSuggestions
 * @param {Array<{ search: string, path_end: ?string }>} bugSuggestions
 * @returns {{ diverged: boolean, onlyInSummary: string[], onlyInClassic: string[] }}
 */
export const computeSummaryDivergence = (
  failureSuggestions,
  bugSuggestions,
) => {
  const toLineSet = (suggestions) =>
    new Set(
      filterGenericFailureLines(suggestions || [])
        .flatMap((suggestion) => [
          suggestion.classicLine ?? suggestion.search,
          ...(suggestion.classicStackLines ?? []),
        ])
        .map((line) => comparableLine(line))
        .filter((line) => line && !BARE_PREFIX_LINE_RE.test(line)),
    );

  const summaryLines = toLineSet(failureSuggestions);
  const classicLines = toLineSet(bugSuggestions);

  const onlyInSummary = [...summaryLines].filter(
    (line) => !classicLines.has(line),
  );
  const onlyInClassic = [...classicLines].filter(
    (line) => !summaryLines.has(line),
  );

  return {
    diverged: onlyInSummary.length > 0 || onlyInClassic.length > 0,
    onlyInSummary,
    onlyInClassic,
  };
};

export default buildTestSummary;
