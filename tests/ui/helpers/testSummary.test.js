import {
  buildTestSummary,
  buildFailureSuggestions,
  matchBugSuggestions,
  filterGenericFailures,
  prepareBugSuggestions,
  computeSummaryDivergence,
  isNewFailureLine,
  findNewFailureLines,
  isWorkerLine,
  withWorkerLines,
  linesWithoutClassicMatch,
  withLineBugSuggestions,
  MAX_LINE_BUG_SUGGESTIONS,
  MAX_STACK_LINES,
  NO_GROUP,
  INCOMPLETE_STATUS,
  HARNESS_STATUS,
  listTestsByOutcome,
  groupFailureLines,
  MAX_TEST_LINES,
} from '../../../ui/helpers/testSummary';
import { thBugSuggestionLimit } from '../../../ui/helpers/constants';

const lines = [
  {
    action: 'test_start',
    time: 100,
    group: 'dom/manifest.ini',
    test: 'dom/tests/test_pass.html',
  },
  {
    action: 'test_end',
    time: 150,
    group: 'dom/manifest.ini',
    test: 'dom/tests/test_pass.html',
    status: 'PASS',
  },
  {
    action: 'test_start',
    time: 200,
    group: 'dom/manifest.ini',
    test: 'dom/tests/test_fail.html',
  },
  {
    action: 'test_end',
    time: 260,
    group: 'dom/manifest.ini',
    test: 'dom/tests/test_fail.html',
    status: 'FAIL',
    expected: 'PASS',
    message: 'assertion failed',
  },
  {
    action: 'test_start',
    time: 300,
    group: 'layout/manifest.ini',
    test: 'layout/tests/test_other.html',
  },
  {
    action: 'test_end',
    time: 400,
    group: 'layout/manifest.ini',
    test: 'layout/tests/test_other.html',
    status: 'TIMEOUT',
    expected: 'PASS',
  },
];

describe('buildTestSummary', () => {
  const findTest = (summary, groupName, testName) =>
    summary.groups
      .find((g) => g.name === groupName)
      .tests.find((t) => t.name === testName);

  test('pairs test_start/test_end into a single run with a duration', () => {
    const summary = buildTestSummary(lines);
    const pass = findTest(
      summary,
      'dom/manifest.ini',
      'dom/tests/test_pass.html',
    );

    expect(pass.status).toBe('PASS');
    expect(pass.success).toBe(true);
    expect(pass.retried).toBe(false);
    expect(pass.results).toHaveLength(1);
    expect(pass.results[0].duration).toBe(50);
  });

  test('marks a test_end without `expected` as a success', () => {
    const summary = buildTestSummary(lines);
    const fail = findTest(
      summary,
      'dom/manifest.ini',
      'dom/tests/test_fail.html',
    );
    expect(fail.success).toBe(false);
    expect(fail.status).toBe('FAIL');
  });

  test('collapses repeated start/end pairs of one test into a retried entry', () => {
    const retried = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 't' },
      {
        action: 'test_end',
        time: 10,
        group: 'g',
        test: 't',
        status: 'FAIL',
        expected: 'PASS',
      },
      { action: 'test_start', time: 20, group: 'g', test: 't' },
      { action: 'test_end', time: 25, group: 'g', test: 't', status: 'PASS' },
    ]);
    const test = findTest(retried, 'g', 't');
    expect(test.results).toHaveLength(2);
    expect(test.retried).toBe(true);
    // Final status comes from the last run.
    expect(test.status).toBe('PASS');
    expect(test.success).toBe(true);
  });

  test('treats a test_start with no test_end as an unfinished (crashed) run', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 'never_ends' },
    ]);
    const test = findTest(summary, 'g', 'never_ends');
    expect(test.status).toBe(INCOMPLETE_STATUS);
    expect(test.success).toBe(false);
    expect(test.results[0].duration).toBe(null);
  });

  test('does not count the starts of a test the harness started over once it ends', () => {
    // The harness restarted the manifest three times, each time right after
    // this test's `test_start`: only the fourth run ended, and it passed.
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 't' },
      { action: 'test_start', time: 10, group: 'g', test: 't' },
      { action: 'test_start', time: 20, group: 'g', test: 't' },
      { action: 'test_start', time: 30, group: 'g', test: 't' },
      { action: 'test_end', time: 35, group: 'g', test: 't', status: 'PASS' },
    ]);
    const test = findTest(summary, 'g', 't');
    expect(test.status).toBe('PASS');
    expect(test.success).toBe(true);
    expect(test.results).toHaveLength(1);
    // The run that ended is the one started last.
    expect(test.results[0].start).toBe(30);
    expect(test.results[0].duration).toBe(5);
    expect(summary.counts).toMatchObject({ total: 1, passed: 1, failed: 0 });
    expect(buildFailureSuggestions(summary)).toEqual([]);
  });

  test('keeps the subtest failure of a run the harness started over', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 't' },
      {
        action: 'test_status',
        time: 5,
        test: 't',
        subtest: 'first attempt',
        status: 'FAIL',
        expected: 'PASS',
        message: 'broke before the restart',
      },
      { action: 'test_start', time: 10, group: 'g', test: 't' },
      { action: 'test_end', time: 15, group: 'g', test: 't', status: 'OK' },
    ]);
    const test = findTest(summary, 'g', 't');
    expect(test.success).toBe(false);
    expect(test.status).toBe('FAIL');
    expect(test.results).toHaveLength(1);
    expect(test.results[0].messages).toEqual([
      'first attempt - broke before the restart',
    ]);
  });

  test('still reports a start left open after the last end of its test', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 't' },
      { action: 'test_end', time: 5, group: 'g', test: 't', status: 'PASS' },
      { action: 'test_start', time: 10, group: 'g', test: 't' },
    ]);
    const test = findTest(summary, 'g', 't');
    expect(test.results).toHaveLength(2);
    expect(test.status).toBe(INCOMPLETE_STATUS);
    expect(test.success).toBe(false);
  });

  test('falls back to the group_start group when a test event omits `group`', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 0, name: 'manifest.toml' },
      { action: 'test_start', time: 1, test: 'orphan' },
      { action: 'test_end', time: 2, test: 'orphan', status: 'PASS' },
    ]);
    expect(findTest(summary, 'manifest.toml', 'orphan')).toBeTruthy();
  });

  test('keeps the unexpected subtest messages before the failing test_end one', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 'browser_x.js' },
      {
        action: 'test_status',
        time: 5,
        group: 'g',
        test: 'browser_x.js',
        subtest: null,
        status: 'FAIL',
        expected: 'PASS',
        message: 'This test exceeded the timeout threshold.',
      },
      {
        action: 'test_end',
        time: 10,
        group: 'g',
        test: 'browser_x.js',
        status: 'FAIL',
        expected: 'PASS',
        message: 'finished in 452487ms',
      },
    ]);
    const test = findTest(summary, 'g', 'browser_x.js');
    expect(test.success).toBe(false);
    expect(test.results[0].messages).toEqual([
      'This test exceeded the timeout threshold.',
      'finished in 452487ms',
    ]);
  });

  test('prints a message-less subtest as TBPL does, beside the test_end message', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 'browser_t.js' },
      {
        action: 'test_status',
        time: 5,
        group: 'g',
        test: 'browser_t.js',
        subtest: 'Test timed out.',
        status: 'FAIL',
        expected: 'PASS',
        message: '',
      },
      {
        action: 'test_end',
        time: 10,
        group: 'g',
        test: 'browser_t.js',
        status: 'TIMEOUT',
        expected: 'PASS',
        message: 'Test timed out',
      },
    ]);
    const test = findTest(summary, 'g', 'browser_t.js');
    expect(test.results[0].messages).toEqual([
      'Test timed out. - expected PASS',
      'Test timed out',
    ]);
    expect(test.results[0].statuses).toEqual(['FAIL', 'TIMEOUT']);
    expect(test.results[0].logTimes).toEqual([5, 10]);
  });

  test('keeps an unexpected subtest status that carries no message', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 'browser_slow.js' },
      {
        action: 'test_status',
        time: 5,
        group: 'g',
        test: 'browser_slow.js',
        subtest: 'Test timed out',
        status: 'FAIL',
        expected: 'PASS',
        message: '',
      },
      {
        action: 'test_end',
        time: 10,
        group: 'g',
        test: 'browser_slow.js',
        status: 'FAIL',
        expected: 'PASS',
      },
    ]);
    const test = findTest(summary, 'g', 'browser_slow.js');
    expect(test.results[0].messages).toEqual([
      'Test timed out - expected PASS',
      'expected PASS',
    ]);
  });

  test('ignores passing (expected) subtest statuses', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 'browser_y.js' },
      {
        action: 'test_status',
        time: 5,
        group: 'g',
        test: 'browser_y.js',
        subtest: 'checks a thing',
        status: 'PASS',
      },
      {
        action: 'test_end',
        time: 10,
        group: 'g',
        test: 'browser_y.js',
        status: 'OK',
        message: 'done',
      },
    ]);
    const test = findTest(summary, 'g', 'browser_y.js');
    expect(test.success).toBe(true);
    expect(test.results[0].message).toBe('done');
  });

  test('files a result with no resolvable group under NO_GROUP', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 1, test: 'lonely' },
      { action: 'test_end', time: 2, test: 'lonely', status: 'PASS' },
    ]);
    expect(findTest(summary, NO_GROUP, 'lonely')).toBeTruthy();
  });
});

describe('buildFailureSuggestions', () => {
  test('emits one failure line per unexpected subtest message', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 'browser_all.js' },
      {
        action: 'test_status',
        time: 3,
        group: 'g',
        test: 'browser_all.js',
        subtest: null,
        status: 'FAIL',
        expected: 'PASS',
        message: 'there should be no unreferenced files - Got 1, expected +0',
      },
      {
        action: 'test_status',
        time: 4,
        group: 'g',
        test: 'browser_all.js',
        subtest: null,
        status: 'FAIL',
        expected: 'PASS',
        message: 'file only referenced from unreferenced files',
      },
      {
        action: 'test_end',
        time: 10,
        group: 'g',
        test: 'browser_all.js',
        status: 'FAIL',
        expected: 'PASS',
        message: 'finished',
      },
    ]);

    const suggestions = buildFailureSuggestions(summary);
    expect(suggestions.map((s) => s.search)).toEqual([
      'TEST-UNEXPECTED-FAIL | browser_all.js | there should be no unreferenced files - Got 1, expected +0',
      'TEST-UNEXPECTED-FAIL | browser_all.js | file only referenced from unreferenced files',
      'TEST-UNEXPECTED-FAIL | browser_all.js | finished',
    ]);
    // Both lines point at the same test path for bug matching / path filtering.
    expect(suggestions.every((s) => s.path_end === 'browser_all.js')).toBe(
      true,
    );
  });

  test('uses the subtest messages a failing xpcshell test replays after its end', () => {
    // xpcshell buffers a failing test's output and replays it after the
    // test_end, so the informative statuses arrive once the run is closed.
    const summary = buildTestSummary([
      {
        action: 'test_start',
        time: 0,
        group: 'netwerk/test/unit/xpcshell.toml',
        test: 'netwerk/test/unit/test_retry.js',
      },
      {
        action: 'test_end',
        time: 10,
        group: 'netwerk/test/unit/xpcshell.toml',
        test: 'netwerk/test/unit/test_retry.js',
        status: 'FAIL',
        expected: 'PASS',
        message: 'xpcshell return code: 0',
      },
      {
        action: 'group_start',
        name: 'replaying full log for netwerk/test/unit/test_retry.js',
      },
      {
        action: 'test_status',
        time: 8,
        test: 'netwerk/test/unit/test_retry.js',
        subtest: 'test_intentional_failure',
        status: 'FAIL',
        expected: 'PASS',
        message: 'Intentional failure - false == true',
      },
      {
        action: 'test_status',
        time: 9,
        test: 'netwerk/test/unit/test_retry.js',
        subtest: null,
        status: 'FAIL',
        expected: 'PASS',
        message: 'profile uploaded in profile_test_retry.js.json',
      },
      {
        action: 'group_end',
        name: 'replaying full log for netwerk/test/unit/test_retry.js',
      },
    ]);

    const suggestions = buildFailureSuggestions(summary);
    expect(suggestions.map((s) => s.search)).toEqual([
      'TEST-UNEXPECTED-FAIL | netwerk/test/unit/test_retry.js | test_intentional_failure - Intentional failure - false == true',
      'TEST-UNEXPECTED-FAIL | netwerk/test/unit/test_retry.js | profile uploaded in profile_test_retry.js.json',
    ]);
    // Each line links to its own status, recorded before the test_end.
    expect(suggestions.map((s) => s.logTarget.time)).toEqual([8, 9]);
    // The test stays filed under its manifest, not the replay group.
    const [group] = summary.groups;
    expect(group.name).toBe('netwerk/test/unit/xpcshell.toml');
    expect(group.tests[0].results[0].logTimes).toEqual([8, 9]);
  });

  test('ignores the replayed statuses of a run the harness will retry', () => {
    // A test_end with no `expected` is not a reported failure: the harness
    // reruns the test, and that later run is the authoritative result.
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 'test_retry.js' },
      {
        action: 'test_end',
        time: 10,
        group: 'g',
        test: 'test_retry.js',
        status: 'FAIL',
        message: 'Test failed or timed out, will retry',
      },
      {
        action: 'test_status',
        time: 8,
        test: 'test_retry.js',
        subtest: 'sub',
        status: 'FAIL',
        expected: 'PASS',
        message: 'replayed noise',
      },
      { action: 'test_start', time: 20, group: 'g', test: 'test_retry.js' },
      {
        action: 'test_end',
        time: 30,
        group: 'g',
        test: 'test_retry.js',
        status: 'PASS',
      },
    ]);

    expect(buildFailureSuggestions(summary)).toEqual([]);
    const [test] = summary.groups[0].tests;
    expect(test.retried).toBe(true);
    expect(test.results[0].messages).toEqual([
      'Test failed or timed out, will retry',
    ]);
  });

  test('does not fail a run whose unexpected end the harness will retry', () => {
    // mozlog flags the record with `will_retry`, a field of its own: the
    // rerun is the result, whatever this end expected.
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 'test_retry.js' },
      {
        action: 'test_end',
        time: 10,
        group: 'g',
        test: 'test_retry.js',
        status: 'FAIL',
        expected: 'PASS',
        message: 'Test had failures, will retry',
        will_retry: true,
      },
      { action: 'test_start', time: 20, group: 'g', test: 'test_retry.js' },
      {
        action: 'test_end',
        time: 30,
        group: 'g',
        test: 'test_retry.js',
        status: 'PASS',
      },
    ]);

    expect(buildFailureSuggestions(summary)).toEqual([]);
    const [test] = summary.groups[0].tests;
    expect(test.retried).toBe(true);
    expect(test.results.map((result) => result.success)).toEqual([true, true]);
    expect(summary.counts).toMatchObject({ total: 1, passed: 1, failed: 0 });
  });

  test('lists no line for the unexpected subtest of a run the harness will retry', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 'test_retry.js' },
      {
        action: 'test_status',
        time: 5,
        test: 'test_retry.js',
        subtest: 'sub',
        status: 'FAIL',
        expected: 'PASS',
        message: 'failed on the first run',
        will_retry: true,
      },
      {
        action: 'test_end',
        time: 10,
        group: 'g',
        test: 'test_retry.js',
        status: 'OK',
      },
    ]);

    expect(buildFailureSuggestions(summary)).toEqual([]);
    expect(summary.counts).toMatchObject({ total: 1, passed: 1, failed: 0 });
  });

  test('fails a run whose unexpected end is not flagged for a retry', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 'test_fail.js' },
      {
        action: 'test_end',
        time: 10,
        group: 'g',
        test: 'test_fail.js',
        status: 'FAIL',
        expected: 'PASS',
        message: 'boom',
        will_retry: false,
      },
    ]);

    expect(buildFailureSuggestions(summary).map((line) => line.search)).toEqual(
      ['TEST-UNEXPECTED-FAIL | test_fail.js | boom'],
    );
    expect(summary.counts).toMatchObject({ total: 1, passed: 0, failed: 1 });
  });

  test('fails a passed run on the shutdown leaks mochitest reports after its test_end', () => {
    // mochitest finds shutdown leaks once the browser has exited, so it reports
    // them after the test_end of the test they name, which passed. The first
    // pass leaked too but recorded nothing: the harness retried the test.
    const manifest = 'browser/components/aiwindow/ui/test/browser/browser.toml';
    const testPath =
      'browser/components/aiwindow/ui/test/browser/browser_aiwindow_group_tabs_button_model.js';
    const summary = buildTestSummary([
      { action: 'group_start', name: manifest },
      { action: 'test_start', time: 0, group: manifest, test: testPath },
      {
        action: 'test_end',
        time: 10,
        group: manifest,
        test: testPath,
        status: 'PASS',
        message: 'finished in 10ms',
      },
      { action: 'group_start', name: 'retry' },
      {
        action: 'test_start',
        time: 20,
        group: manifest,
        test: testPath,
      },
      {
        action: 'test_end',
        time: 30,
        group: manifest,
        test: testPath,
        status: 'PASS',
        message: 'finished in 10ms',
      },
      {
        action: 'test_status',
        time: 31,
        group: manifest,
        test: testPath,
        subtest: 'Shutdown',
        status: 'FAIL',
        expected: 'PASS',
        message:
          'leaked window until shutdown [url = chrome://browser/content/browser.xhtml]',
      },
      // The harness synthesizes some of these records without a group.
      {
        action: 'test_status',
        time: 32,
        test: testPath,
        subtest: 'Shutdown',
        status: 'FAIL',
        expected: 'PASS',
        message: 'leaked 1 window(s) until shutdown [url = about:blank]',
      },
      { action: 'group_end', name: 'retry' },
      { action: 'group_end', name: manifest },
    ]);

    const suggestions = buildFailureSuggestions(summary);
    expect(suggestions.map((s) => s.search)).toEqual([
      `TEST-UNEXPECTED-FAIL | ${testPath} | Shutdown - leaked window until shutdown [url = chrome://browser/content/browser.xhtml]`,
      `TEST-UNEXPECTED-FAIL | ${testPath} | Shutdown - leaked 1 window(s) until shutdown [url = about:blank]`,
    ]);
    // Each line links to its own status, not the test_end.
    expect(suggestions.map((s) => s.logTarget.time)).toEqual([31, 32]);
    expect(summary.realFailCounts).toEqual({ FAIL: 1 });
    // The test stays filed under its manifest, not the retry group.
    expect(summary.groups.map((g) => g.name)).toEqual([manifest]);
    const [entry] = summary.groups[0].tests;
    expect(entry.status).toBe('FAIL');
    expect(entry.success).toBe(false);
    expect(entry.retried).toBe(true);
    expect(entry.results[0].status).toBe('PASS');
    expect(entry.results[1].message).not.toContain('finished in');
  });

  test('attributes a shutdown leak to a test that ended several tests earlier', () => {
    // A regular chunk exits the browser once, after its last test: the leak
    // names a test that ended before others, which passed for good.
    const summary = buildTestSummary([
      { action: 'group_start', name: 'g' },
      { action: 'test_start', time: 0, group: 'g', test: 'browser_leaks.js' },
      {
        action: 'test_end',
        time: 10,
        group: 'g',
        test: 'browser_leaks.js',
        status: 'PASS',
        message: 'finished in 10ms',
      },
      { action: 'test_start', time: 20, group: 'g', test: 'browser_clean.js' },
      {
        action: 'test_end',
        time: 30,
        group: 'g',
        test: 'browser_clean.js',
        status: 'PASS',
        message: 'finished in 10ms',
      },
      { action: 'group_end', name: 'g' },
      {
        action: 'test_status',
        time: 40,
        test: 'browser_leaks.js',
        subtest: 'Shutdown',
        status: 'FAIL',
        expected: 'PASS',
        message: 'leaked 1 docShell(s) until shutdown',
      },
    ]);

    expect(buildFailureSuggestions(summary).map((s) => s.search)).toEqual([
      'TEST-UNEXPECTED-FAIL | browser_leaks.js | Shutdown - leaked 1 docShell(s) until shutdown',
    ]);
    const byName = Object.fromEntries(
      summary.groups[0].tests.map((t) => [t.name, t]),
    );
    expect(byName['browser_leaks.js'].status).toBe('FAIL');
    expect(byName['browser_clean.js'].success).toBe(true);
    expect(summary.counts).toMatchObject({ total: 2, PASS: 1, FAIL: 1 });
  });

  test('emits a single line for a failure with one message', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 'browser_one.js' },
      {
        action: 'test_end',
        time: 10,
        group: 'g',
        test: 'browser_one.js',
        status: 'FAIL',
        expected: 'PASS',
        message: 'boom',
      },
    ]);

    const suggestions = buildFailureSuggestions(summary);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].search).toBe(
      'TEST-UNEXPECTED-FAIL | browser_one.js | boom',
    );
  });
});

describe('matchBugSuggestions', () => {
  const buildFailures = () => buildFailureSuggestions(buildTestSummary(lines));

  test('attaches bugs whose path_end matches a failing test', () => {
    const bugSuggestions = [
      {
        path_end: 'dom/tests/test_fail.html',
        bugs: {
          open_recent: [{ id: 123, internal_id: 1, summary: 'bug A' }],
          all_others: [],
        },
      },
    ];

    const failures = matchBugSuggestions(buildFailures(), bugSuggestions);
    const failed = failures.find(
      (s) => s.path_end === 'dom/tests/test_fail.html',
    );

    expect(failed.bugs.open_recent).toHaveLength(1);
    expect(failed.valid_open_recent).toBe(true);
    expect(failed.showBugSuggestions).toBe(true);

    const unmatched = failures.find(
      (s) => s.path_end === 'layout/tests/test_other.html',
    );
    expect(unmatched.bugs.open_recent).toHaveLength(0);
    expect(unmatched.showBugSuggestions).toBe(false);
  });

  test('matches when the API only stores the path tail', () => {
    const bugSuggestions = [
      {
        path_end: 'test_fail.html',
        bugs: { open_recent: [{ id: 9, internal_id: 9 }], all_others: [] },
      },
    ];

    const failures = matchBugSuggestions(buildFailures(), bugSuggestions);
    const failed = failures.find(
      (s) => s.path_end === 'dom/tests/test_fail.html',
    );
    expect(failed.bugs.open_recent).toHaveLength(1);
  });

  test('merges and de-dupes bugs from multiple error lines of one test', () => {
    const bugSuggestions = [
      {
        path_end: 'dom/tests/test_fail.html',
        bugs: { open_recent: [{ id: 1, internal_id: 1 }], all_others: [] },
      },
      {
        path_end: 'dom/tests/test_fail.html',
        bugs: {
          open_recent: [
            { id: 1, internal_id: 1 },
            { id: 2, internal_id: 2 },
          ],
          all_others: [],
        },
      },
    ];

    const failures = matchBugSuggestions(buildFailures(), bugSuggestions);
    const failed = failures.find(
      (s) => s.path_end === 'dom/tests/test_fail.html',
    );
    expect(failed.bugs.open_recent.map((b) => b.id)).toEqual([1, 2]);
  });

  test('returns decorated suggestions even with no bug suggestions', () => {
    const failures = matchBugSuggestions(buildFailures(), []);
    expect(failures).toHaveLength(2);
    failures.forEach((s) => {
      expect(s.showBugSuggestions).toBe(false);
      expect(s.valid_open_recent).toBe(false);
    });
  });

  test('attaches bugs only to the first line of a multi-message test', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, group: 'g', test: 'browser_all.js' },
      {
        action: 'test_status',
        time: 3,
        group: 'g',
        test: 'browser_all.js',
        subtest: null,
        status: 'FAIL',
        expected: 'PASS',
        message: 'first failure',
      },
      {
        action: 'test_status',
        time: 4,
        group: 'g',
        test: 'browser_all.js',
        subtest: null,
        status: 'FAIL',
        expected: 'PASS',
        message: 'second failure',
      },
      {
        action: 'test_end',
        time: 10,
        group: 'g',
        test: 'browser_all.js',
        status: 'FAIL',
        expected: 'PASS',
        message: 'finished',
      },
    ]);
    const bugSuggestions = [
      {
        path_end: 'browser_all.js',
        bugs: { open_recent: [{ id: 7, internal_id: 7 }], all_others: [] },
      },
    ];

    const failures = matchBugSuggestions(
      buildFailureSuggestions(summary),
      bugSuggestions,
    );
    expect(failures).toHaveLength(3);
    expect(failures[0].bugs.open_recent).toHaveLength(1);
    expect(failures[0].showBugSuggestions).toBe(true);
    expect(failures[1].bugs.open_recent).toHaveLength(0);
    expect(failures[1].showBugSuggestions).toBe(false);
    expect(failures[2].showBugSuggestions).toBe(false);
  });

  describe('new failure fields', () => {
    const noBugs = { open_recent: [], all_others: [] };

    test('copies them from the API line with the same text', () => {
      const failures = matchBugSuggestions(buildFailures(), [
        {
          // Spacing differs from the summary line; the text is the same.
          search:
            'TEST-UNEXPECTED-FAIL |  dom/tests/test_fail.html | assertion failed ',
          path_end: 'dom/tests/test_fail.html',
          failure_new_in_rev: true,
          counter: 0,
          bugs: noBugs,
        },
      ]);
      const failed = failures.find(
        (s) => s.path_end === 'dom/tests/test_fail.html',
      );

      expect(failed.failure_new_in_rev).toBe(true);
      expect(failed.counter).toBe(0);
    });

    test('does not copy them from another line of the same test', () => {
      const failures = matchBugSuggestions(buildFailures(), [
        {
          search:
            'PROCESS-CRASH | application crashed | dom/tests/test_fail.html',
          path_end: 'dom/tests/test_fail.html',
          failure_new_in_rev: true,
          counter: 0,
          bugs: noBugs,
        },
      ]);
      const failed = failures.find(
        (s) => s.path_end === 'dom/tests/test_fail.html',
      );

      expect(failed.failure_new_in_rev).toBe(false);
      expect(failed.counter).toBeNull();
    });

    test('copies them onto every line of a multi-message test', () => {
      const summary = buildTestSummary([
        { action: 'test_start', time: 0, group: 'g', test: 'browser_all.js' },
        ...['first failure', 'second failure'].map((message) => ({
          action: 'test_status',
          time: 3,
          group: 'g',
          test: 'browser_all.js',
          subtest: null,
          status: 'FAIL',
          expected: 'PASS',
          message,
        })),
        {
          action: 'test_end',
          time: 10,
          group: 'g',
          test: 'browser_all.js',
          status: 'FAIL',
          expected: 'PASS',
        },
      ]);

      const failures = matchBugSuggestions(buildFailureSuggestions(summary), [
        {
          search: 'TEST-UNEXPECTED-FAIL | browser_all.js | second failure',
          path_end: 'browser_all.js',
          failure_new_in_rev: true,
          bugs: noBugs,
        },
      ]);

      // Only the second line is new, though the first one carries the bugs;
      // the test_end's own line ("expected PASS") is neither.
      expect(failures.map((s) => s.failure_new_in_rev)).toEqual([
        false,
        true,
        false,
      ]);
    });
  });

  describe('classic lines with the text of a summary line', () => {
    const classic = (search, pathEnd, bugId) => ({
      search,
      path_end: pathEnd,
      bugs: {
        open_recent: [{ id: bugId, internal_id: bugId }],
        all_others: [],
      },
    });
    const bugIdsOf = (failures) =>
      failures.map((s) => s.bugs.open_recent.map((b) => b.id));

    const group = 'dom/manifest.ini';
    // A process whose log had no leak total line.
    const total = {
      action: 'mozleak_total',
      time: 3,
      process: 'tab',
      bytes: null,
      threshold: 0,
      objects: [],
      scope: group,
      induced_crash: false,
      ignore_missing: false,
    };

    test('give their bugs to a line with no path', () => {
      // A leak total and a LeakSanitizer report get no path, in the artifact
      // as in the backend: nothing matches them by path.
      const totalLine =
        'TEST-UNEXPECTED-FAIL | leakcheck | tab 856 bytes leaked (CondVar, Mutex)';
      const lsanLine =
        'TEST-UNEXPECTED-FAIL | LeakSanitizer | leak at Alloc, nsTSubstring, Append';
      const summary = buildTestSummary([
        { action: 'group_start', time: 1, name: group },
        { ...total, bytes: 856, objects: ['CondVar', 'Mutex'] },
        { action: 'log', time: 4, level: 'ERROR', message: lsanLine },
      ]);

      const failures = matchBugSuggestions(buildFailureSuggestions(summary), [
        classic(totalLine, null, 1),
        classic(lsanLine, null, 2),
      ]);

      expect(failures.map((s) => s.search)).toEqual([totalLine, lsanLine]);
      expect(failures.map((s) => s.path_end)).toEqual([null, null]);
      expect(bugIdsOf(failures)).toEqual([[1], [2]]);
      expect(failures.every((s) => s.showBugSuggestions)).toBe(true);
    });

    test('give their bugs to that line only, not to every line of its path', () => {
      // The leakcheck line of every process has the path "leakcheck".
      const line = (process) =>
        `TEST-UNEXPECTED-FAIL | leakcheck | ${process} missing output line for total leaks!`;
      const summary = buildTestSummary([
        { action: 'group_start', time: 1, name: group },
        total,
        { ...total, process: 'default' },
      ]);

      const failures = matchBugSuggestions(buildFailureSuggestions(summary), [
        classic(line('tab'), 'leakcheck', 1),
        classic(line('default'), 'leakcheck', 2),
      ]);

      expect(failures.map((s) => s.search)).toEqual([
        line('tab'),
        line('default'),
      ]);
      expect(failures.map((s) => s.path_end)).toEqual([
        'leakcheck',
        'leakcheck',
      ]);
      expect(bugIdsOf(failures)).toEqual([[1], [2]]);
    });

    test('leave a classic line the summary lacks to go by test path', () => {
      const failures = matchBugSuggestions(buildFailures(), [
        classic(
          'TEST-UNEXPECTED-FAIL | dom/tests/test_fail.html | assertion failed',
          'dom/tests/test_fail.html',
          1,
        ),
        classic(
          'PROCESS-CRASH | application crashed | dom/tests/test_fail.html',
          'dom/tests/test_fail.html',
          2,
        ),
      ]);
      const failed = failures.find(
        (s) => s.path_end === 'dom/tests/test_fail.html',
      );

      expect(failed.bugs.open_recent.map((b) => b.id)).toEqual([1, 2]);
    });

    test('give the first line of a test the bugs of its other lines', () => {
      const summary = buildTestSummary([
        { action: 'test_start', time: 0, group: 'g', test: 'browser_all.js' },
        ...['first failure', 'second failure'].map((message) => ({
          action: 'test_status',
          time: 3,
          group: 'g',
          test: 'browser_all.js',
          subtest: null,
          status: 'FAIL',
          expected: 'PASS',
          message,
        })),
        {
          action: 'test_end',
          time: 10,
          group: 'g',
          test: 'browser_all.js',
          status: 'FAIL',
          expected: 'PASS',
        },
      ]);

      const failures = matchBugSuggestions(buildFailureSuggestions(summary), [
        classic(
          'TEST-UNEXPECTED-FAIL | browser_all.js | first failure',
          'browser_all.js',
          1,
        ),
        classic(
          'TEST-UNEXPECTED-FAIL | browser_all.js | second failure',
          'browser_all.js',
          2,
        ),
      ]);

      // The test_end's own line ("expected PASS") carries none either.
      expect(bugIdsOf(failures)).toEqual([[1, 2], [], []]);
    });
  });
});

describe('bug suggestions for lines the classic list lacks', () => {
  // The two leaks of autoland task c4ckHFUPQ9WEu3-ExyqXmg (linux asan wpt),
  // whose 95 MB log was not parsed: its /bug_suggestions/ list was empty.
  const windowFrames = [
    'mozilla::dom::AllocateProtoAndIfaceCache',
    'mozilla::dom::CreateGlobal',
    'mozilla::dom::Window_Binding::Wrap',
    'CreateNativeGlobalForInner',
  ];
  const cacheFrames = [
    'ProtoAndIfaceCache',
    'mozilla::dom::AllocateProtoAndIfaceCache',
    'mozilla::dom::CreateGlobal',
    'mozilla::dom::Window_Binding::Wrap',
  ];
  const leak = (time, frames) => ({
    action: 'lsan_leak',
    time,
    frames,
    kind: 'Direct',
    bytes: 1024,
    objects: 1,
    scope: '/webrtc',
  });
  const windowLine = `TEST-UNEXPECTED-FAIL | LeakSanitizer | leak at ${windowFrames.join(', ')}`;
  const cacheLine = `TEST-UNEXPECTED-FAIL | LeakSanitizer | leak at ${cacheFrames.join(', ')}`;
  const leakFailures = () =>
    matchBugSuggestions(
      buildFailureSuggestions(
        buildTestSummary([
          { action: 'group_start', time: 1, name: '/webrtc' },
          leak(2, windowFrames),
          leak(3, cacheFrames),
          leak(4, cacheFrames),
          { action: 'group_end', time: 5, name: '/webrtc' },
        ]),
      ),
      [],
    );
  const bug = (id) => ({ id, internal_id: id, summary: `bug ${id}` });
  const result = (overrides = {}) => ({
    counter: 2,
    failure_new_in_rev: false,
    bugs: { open_recent: [], all_others: [] },
    ...overrides,
  });

  describe('linesWithoutClassicMatch', () => {
    test('asks for every line, once each, when the log was not parsed', () => {
      expect(linesWithoutClassicMatch(leakFailures(), [])).toEqual([
        windowLine,
        cacheLine,
      ]);
    });

    test('leaves out the lines the classic list holds, however spaced', () => {
      const failures = buildFailureSuggestions(buildTestSummary(lines));
      const [failLine, timeoutLine] = failures.map((s) => s.search);

      expect(
        linesWithoutClassicMatch(failures, [
          { search: ` ${failLine.replace(' | ', '  |  ')}`, path_end: null },
        ]),
      ).toEqual([timeoutLine]);
      expect(
        linesWithoutClassicMatch(
          failures,
          failures.map((s) => ({ search: s.search })),
        ),
      ).toEqual([]);
    });

    test('asks by the text the classic summary prints', () => {
      const failures = [
        {
          search: 'UBSan: shift exponent is too large | gfx/a.cpp:1:2',
          classicLine: 'gfx/a.cpp:1:2: runtime error: shift exponent',
        },
      ];

      expect(linesWithoutClassicMatch(failures, [])).toEqual([
        'gfx/a.cpp:1:2: runtime error: shift exponent',
      ]);
    });

    test(`asks for ${MAX_LINE_BUG_SUGGESTIONS} lines at most`, () => {
      const failures = Array.from({ length: 50 }, (_, i) => ({
        search: `TEST-UNEXPECTED-FAIL | test_${i}.js | boom`,
      }));

      expect(linesWithoutClassicMatch(failures, [])).toHaveLength(
        MAX_LINE_BUG_SUGGESTIONS,
      );
    });

    test('treats missing inputs as empty', () => {
      expect(linesWithoutClassicMatch(null, null)).toEqual([]);
    });
  });

  describe('withLineBugSuggestions', () => {
    test('attaches the bugs and new failure fields found for each line', () => {
      const completed = withLineBugSuggestions(
        leakFailures(),
        new Map([
          [
            windowLine,
            result({
              counter: 0,
              failure_new_in_rev: true,
              bugs: { open_recent: [bug(1)], all_others: [bug(2)] },
            }),
          ],
          [cacheLine, result({ bugs: { open_recent: [], all_others: [] } })],
        ]),
      );

      expect(completed.map((s) => s.search)).toEqual([
        windowLine,
        cacheLine,
        cacheLine,
      ]);
      expect(completed[0]).toMatchObject({
        counter: 0,
        failure_new_in_rev: true,
        valid_open_recent: true,
        showBugSuggestions: true,
      });
      expect(completed[0].bugs.open_recent).toEqual([bug(1)]);
      expect(completed[0].bugs.all_others).toEqual([bug(2)]);
      expect(completed[1]).toMatchObject({
        counter: 2,
        failure_new_in_rev: false,
        showBugSuggestions: false,
      });
      expect(isNewFailureLine(completed[0], 'autoland')).toBe(true);
      expect(isNewFailureLine(completed[1], 'try')).toBe(false);
    });

    test('merges the bugs into those found by test path', () => {
      const failures = matchBugSuggestions(
        buildFailureSuggestions(buildTestSummary(lines)),
        [
          {
            search: 'TEST-UNEXPECTED-FAIL | dom/tests/test_fail.html | other',
            path_end: 'dom/tests/test_fail.html',
            bugs: { open_recent: [bug(1)], all_others: [] },
          },
        ],
      );
      const failLine = failures[0].search;

      const [completed] = withLineBugSuggestions(
        failures,
        new Map([
          [
            failLine,
            result({ bugs: { open_recent: [bug(1), bug(3)], all_others: [] } }),
          ],
        ]),
      );

      expect(completed.bugs.open_recent.map((b) => b.id)).toEqual([1, 3]);
      expect(completed.counter).toBe(2);
    });

    test('gives the bugs to the first line of a test only', () => {
      const summary = buildTestSummary([
        { action: 'test_start', time: 0, group: 'g', test: 'browser_all.js' },
        ...['first failure', 'second failure'].map((message) => ({
          action: 'test_status',
          time: 3,
          group: 'g',
          test: 'browser_all.js',
          subtest: null,
          status: 'FAIL',
          expected: 'PASS',
          message,
        })),
        {
          action: 'test_end',
          time: 10,
          group: 'g',
          test: 'browser_all.js',
          status: 'FAIL',
          expected: 'PASS',
        },
      ]);
      const failures = matchBugSuggestions(
        buildFailureSuggestions(summary),
        [],
      );
      const results = new Map(
        failures.map((s) => [
          s.search,
          result({
            counter: 0,
            bugs: { open_recent: [bug(7)], all_others: [] },
          }),
        ]),
      );

      const completed = withLineBugSuggestions(failures, results);

      expect(completed.map((s) => s.bugs.open_recent.length)).toEqual([
        1, 0, 0,
      ]);
      expect(completed.map((s) => s.counter)).toEqual([0, 0, 0]);
    });

    test('leaves its inputs untouched', () => {
      const failures = leakFailures();
      const results = new Map([
        [
          windowLine,
          result({ bugs: { open_recent: [bug(1)], all_others: [] } }),
        ],
      ]);

      const completed = withLineBugSuggestions(failures, results);

      expect(completed[0]).not.toBe(failures[0]);
      expect(failures[0].bugs.open_recent).toEqual([]);
      expect(failures[0].counter).toBeUndefined();
      expect(completed[1]).toBe(failures[1]);
    });

    test('returns the lines as they are without results', () => {
      const failures = leakFailures();

      expect(withLineBugSuggestions(failures, null)).toBe(failures);
      expect(withLineBugSuggestions(failures, new Map())).toBe(failures);
    });
  });
});

describe('harness failures (ERROR/CRITICAL log lines)', () => {
  const group = 'netwerk/test/browser/browser.toml';
  const leakLines = [
    `TEST-UNEXPECTED-FAIL | LeakSanitizer leak at Alloc, nsTSubstring, nsTSubstring, Append | ${group}`,
    `TEST-UNEXPECTED-FAIL | LeakSanitizer leak at nsTimer, nsTimer::WithEventTarget, NS_NewTimer, NS_NewTimer | ${group}`,
  ];
  const summaryLines = [
    { action: 'suite_start', time: 0, name: 'mochitest-browser' },
    { action: 'group_start', time: 1, name: group },
    {
      action: 'test_start',
      time: 2,
      group,
      test: 'netwerk/test/browser/browser_test_offline_tab.js',
    },
    {
      action: 'test_end',
      time: 5,
      group,
      test: 'netwerk/test/browser/browser_test_offline_tab.js',
      status: 'PASS',
      message: 'finished in 3ms',
    },
    { action: 'log', time: 6, level: 'ERROR', message: leakLines[0] },
    { action: 'log', time: 7, level: 'ERROR', message: leakLines[1] },
    { action: 'group_end', time: 8, name: group },
    { action: 'suite_end', time: 9 },
  ];

  const harnessEntries = (summary, groupName) =>
    summary.groups
      .find((g) => g.name === groupName)
      .tests.filter((t) => t.harness);

  test('files each line as its own ERROR entry under the open group', () => {
    const summary = buildTestSummary(summaryLines);
    const entries = harnessEntries(summary, group);

    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.name)).toEqual([
      'LeakSanitizer leak at Alloc, nsTSubstring, nsTSubstring, Append',
      'LeakSanitizer leak at nsTimer, nsTimer::WithEventTarget, NS_NewTimer, NS_NewTimer',
    ]);
    entries.forEach((entry, index) => {
      expect(entry.status).toBe(HARNESS_STATUS);
      expect(entry.success).toBe(false);
      expect(entry.retried).toBe(false);
      expect(entry.results).toHaveLength(1);
      expect(entry.results[0].message).toBe(leakLines[index]);
    });
    // The passing test in the same group is untouched, and the harness
    // lines count as failures without inflating the test tallies.
    expect(summary.groups[0].tests).toHaveLength(3);
    expect(summary.counts).toMatchObject({ total: 1, PASS: 1, ERROR: 0 });
    expect(summary.groups[0].counts).toMatchObject({ total: 1, ERROR: 0 });
    expect(summary.realFailCounts).toEqual({ ERROR: 2 });
  });

  test('does not collapse identical lines into one retried entry', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 0, name: 'g' },
      {
        action: 'log',
        time: 1,
        level: 'ERROR',
        message: 'TEST-UNEXPECTED-FAIL | leakcheck | 1288 bytes leaked (nsFoo)',
      },
      {
        action: 'log',
        time: 2,
        level: 'ERROR',
        message: 'TEST-UNEXPECTED-FAIL | leakcheck | 1288 bytes leaked (nsFoo)',
      },
    ]);
    const entries = harnessEntries(summary, 'g');
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.retried === false)).toBe(true);
  });

  test('ignores log lines that are not failures', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 0, name: 'g' },
      { action: 'log', time: 1, level: 'INFO', message: 'TEST-INFO | noise' },
      { action: 'log', time: 2, level: 'WARNING', message: 'careful' },
      { action: 'log', time: 3, level: 'ERROR' },
      {
        action: 'log',
        time: 4,
        level: 'CRITICAL',
        message: 'TEST-UNEXPECTED-FAIL | leakcheck | 12 bytes leaked (nsBar)',
      },
    ]);
    const entries = harnessEntries(summary, 'g');
    expect(entries).toHaveLength(1);
    expect(entries[0].results[0].message).toBe(
      'TEST-UNEXPECTED-FAIL | leakcheck | 12 bytes leaked (nsBar)',
    );
  });

  test('files a line under the manifest it names, or NO_GROUP when it names none', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 0, name: 'a/browser.toml' },
      { action: 'group_end', time: 1, name: 'a/browser.toml' },
      {
        action: 'log',
        time: 2,
        level: 'ERROR',
        message:
          'TEST-UNEXPECTED-FAIL | LeakSanitizer leak at X | a/browser.toml',
      },
      {
        action: 'log',
        time: 3,
        level: 'ERROR',
        message:
          'TEST-UNEXPECTED-FAIL | Shutdown | Main app process exited abnormally',
      },
    ]);
    expect(harnessEntries(summary, 'a/browser.toml')).toHaveLength(1);
    expect(harnessEntries(summary, NO_GROUP)).toHaveLength(1);
  });

  test('names the entry after the message when the line has no path token', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 0, name: 'g' },
      {
        action: 'log',
        time: 1,
        level: 'ERROR',
        message: 'TEST-UNEXPECTED-FAIL | leakcheck | 1288 bytes leaked (nsFoo)',
      },
      {
        action: 'log',
        time: 2,
        level: 'ERROR',
        message: 'Automation Error: mozprocess timed out',
      },
    ]);
    const [leak, timeout] = harnessEntries(summary, 'g');
    expect(leak.name).toBe(
      'TEST-UNEXPECTED-FAIL | leakcheck | 1288 bytes leaked (nsFoo)',
    );
    expect(leak.pathEnd).toBe(null);
    expect(timeout.name).toBe('Automation Error: mozprocess timed out');
    expect(timeout.pathEnd).toBe(null);
  });

  test('emits the raw line as the suggestion, with the backend path_end', () => {
    const suggestions = buildFailureSuggestions(buildTestSummary(summaryLines));

    expect(suggestions).toHaveLength(2);
    expect(suggestions.map((s) => s.search)).toEqual(leakLines);
    expect(suggestions.map((s) => s.path_end)).toEqual([
      'LeakSanitizer leak at Alloc, nsTSubstring, nsTSubstring, Append',
      'LeakSanitizer leak at nsTimer, nsTimer::WithEventTarget, NS_NewTimer, NS_NewTimer',
    ]);
    expect(suggestions.every((s) => s.primary)).toBe(true);
  });

  test('derives path_end the way the backend does for crash and leakcheck lines', () => {
    const suggestions = buildFailureSuggestions(
      buildTestSummary([
        { action: 'group_start', time: 0, name: 'g' },
        {
          action: 'log',
          time: 1,
          level: 'ERROR',
          message:
            'PROCESS-CRASH | application crashed [@ mozalloc_abort] | dom/tests/test_x.html',
        },
        {
          action: 'log',
          time: 2,
          level: 'ERROR',
          message:
            'TEST-UNEXPECTED-FAIL | leakcheck | 1288 bytes leaked (nsFoo)',
        },
        {
          action: 'log',
          time: 3,
          level: 'ERROR',
          message:
            'TEST-UNEXPECTED-FAIL | layout\\reftests\\a.html == layout\\reftests\\a-ref.html | image comparison',
        },
      ]),
    );

    expect(suggestions.map((s) => s.path_end)).toEqual([
      'dom/tests/test_x.html',
      null,
      'layout/reftests/a.html',
    ]);
  });

  test("attaches the API's bugs to the line with the same path_end", () => {
    const bugSuggestions = [
      {
        search: leakLines[0],
        path_end:
          'LeakSanitizer leak at Alloc, nsTSubstring, nsTSubstring, Append',
        bugs: {
          open_recent: [],
          all_others: [{ id: 1979140, internal_id: 42 }],
        },
      },
    ];
    const failures = matchBugSuggestions(
      buildFailureSuggestions(buildTestSummary(summaryLines)),
      bugSuggestions,
    );

    expect(failures[0].bugs.all_others.map((b) => b.id)).toEqual([1979140]);
    expect(failures[0].showBugSuggestions).toBe(true);
    expect(failures[1].bugs.all_others).toHaveLength(0);
    expect(failures[1].showBugSuggestions).toBe(false);
  });
});

describe('the stack of a harness failure (log records)', () => {
  // The record of try task W5irUugIQUCRa8vxFV1OXg (linux tsan xpcshell): an
  // unexpected exception xpcshell's head.js reports with its stack.
  const group = 'toolkit/components/downloads/test/unit/xpcshell.toml';
  const message =
    'Unexpected exception NS_ERROR_FAILURE: Component returned failure code: 0x80004005 (NS_ERROR_FAILURE) [nsIGIOService.createHandlerAppFromAppId]';
  const frames = [
    'promiseStartLegacyDownload@/builds/worker/workspace/build/tests/xpcshell/tests/toolkit/components/downloads/test/unit/head.js:282:8',
    'test_launch_id@file:///builds/worker/workspace/build/tests/xpcshell/tests/toolkit/components/downloads/test/unit/common_test_Download.js:2629:26',
    'async*_run_next_test/<@/builds/worker/workspace/build/tests/xpcshell/head.js:1875:22',
    '_run_next_test@/builds/worker/workspace/build/tests/xpcshell/head.js:1875:38',
    'run@/builds/worker/workspace/build/tests/xpcshell/head.js:897:9',
    '_do_main@/builds/worker/workspace/build/tests/xpcshell/head.js:287:6',
    '_execute_test@/builds/worker/workspace/build/tests/xpcshell/head.js:675:5',
    '@-e:1:1',
  ];
  const logRecord = (stack) => ({
    action: 'log',
    time: 1791156063780,
    level: 'ERROR',
    message,
    exc_info: false,
    test: 'toolkit/components/downloads/test/unit/test_DownloadLegacy.js',
    stack,
  });
  const summaryLines = [
    { action: 'group_start', time: 1791156058700, name: group },
    logRecord(`${frames.join('\n')}\n`),
  ];

  const harnessEntries = (summary) =>
    summary.groups.find((g) => g.name === group).tests.filter((t) => t.harness);

  test('shows the stack over the message, not as lines of its own', () => {
    const summary = buildTestSummary(summaryLines);
    const entries = harnessEntries(summary);

    expect(entries).toHaveLength(1);
    expect(entries[0].name).toBe(message);
    expect(entries[0].results[0].message).toBe(message);
    expect(entries[0].results[0].messages).toEqual([message]);
    expect(summary.realFailCounts).toEqual({ ERROR: 1 });

    const suggestions = buildFailureSuggestions(summary);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].search).toBe(message);
    // Without the empty line of the stack's trailing newline.
    expect(suggestions[0].stack).toBe(frames.join('\n'));
    expect(suggestions[0].logTarget).toEqual({
      texts: [message],
      time: 1791156063780,
    });
  });

  test('shows the stack over the first line of a multi-line message', () => {
    const summary = buildTestSummary([
      summaryLines[0],
      { ...logRecord(frames.join('\n')), message: `${message}\nsecond line` },
    ]);
    const suggestions = buildFailureSuggestions(summary);

    expect(suggestions.map((s) => s.search)).toEqual([message, 'second line']);
    expect(suggestions.map((s) => s.stack)).toEqual([
      frames.join('\n'),
      undefined,
    ]);
  });

  test('keeps the indentation of a Python traceback', () => {
    // mozlog joins the lines of traceback.format_exception(), which already
    // end with a newline, with another one.
    const traceback = [
      'Traceback (most recent call last):\n',
      '  File "runtests.py", line 12, in run\n    self.start()\n',
      'RuntimeError: boom\n',
    ].join('\n');
    const [suggestion] = buildFailureSuggestions(
      buildTestSummary([summaryLines[0], logRecord(traceback)]),
    );

    expect(suggestion.stack).toBe(
      [
        'Traceback (most recent call last):',
        '  File "runtests.py", line 12, in run',
        '    self.start()',
        'RuntimeError: boom',
      ].join('\n'),
    );
  });

  test('shows no stack for a value that is not one', () => {
    [{ function: 'run_test' }, 42, '', '\n'].forEach((stack) => {
      const [suggestion] = buildFailureSuggestions(
        buildTestSummary([summaryLines[0], logRecord(stack)]),
      );

      expect(suggestion.search).toBe(message);
      expect(suggestion.stack).toBeUndefined();
    });
  });

  test('drops the console lines repeating the stack', () => {
    const errorLine = (line) => ({
      action: 'error_line',
      time: 1791156065628,
      level: 'ERROR',
      message: line,
    });
    const summary = buildTestSummary([
      ...summaryLines,
      ...[message, ...frames, ''].map(errorLine),
    ]);

    expect(harnessEntries(summary)).toHaveLength(1);
  });

  test('matches the classic summary of the same job', () => {
    // The job's /bug_suggestions/ for these lines.
    const classic = [message, ...frames, '23:21:05    ERROR -'].map(
      (search) => ({
        search,
        path_end: null,
        bugs: { open_recent: [], all_others: [] },
      }),
    );
    const divergence = (stack) =>
      computeSummaryDivergence(
        buildFailureSuggestions(
          buildTestSummary([summaryLines[0], logRecord(stack)]),
        ),
        classic,
      );

    expect(divergence(`${frames.join('\n')}\n`).diverged).toBe(false);
    expect(divergence(undefined).onlyInClassic).toEqual(frames);
  });
});

describe('the stack shown over a failure line', () => {
  const testPath = 'dom/tests/test_fail.html';
  const stackOf = (name) => `${name}@${testPath}:10:3\n@${testPath}:20:1\n`;
  const shownStackOf = (name) => `${name}@${testPath}:10:3\n@${testPath}:20:1`;
  const subtestStatus = (time, subtest, stack) => ({
    action: 'test_status',
    time,
    test: testPath,
    subtest,
    status: 'FAIL',
    expected: 'PASS',
    message: 'false == true',
    stack,
  });
  const testRun = (statuses) => [
    { action: 'test_start', time: 1, group: 'g', test: testPath },
    ...statuses,
    {
      action: 'test_end',
      time: 9,
      group: 'g',
      test: testPath,
      status: 'FAIL',
      expected: 'PASS',
      message: 'Test failed',
      stack: stackOf('end'),
    },
  ];
  const suggestionsOf = (summaryLines) =>
    buildFailureSuggestions(buildTestSummary(summaryLines));
  const stacksOf = (summaryLines) =>
    suggestionsOf(summaryLines).map((s) => s.stack);

  test('gives each failure of a test the stack of its own record', () => {
    const stacks = stacksOf(
      testRun([
        subtestStatus(2, 'first', stackOf('first')),
        subtestStatus(3, 'second', undefined),
        subtestStatus(4, 'third', stackOf('third')),
      ]),
    );

    expect(stacks).toEqual([
      shownStackOf('first'),
      undefined,
      shownStackOf('third'),
      shownStackOf('end'),
    ]);
  });

  test('keeps the stack of the first of two identical failures', () => {
    const stacks = stacksOf(
      testRun([
        subtestStatus(2, 'same', stackOf('first')),
        subtestStatus(3, 'same', stackOf('second')),
      ]),
    );

    expect(stacks).toEqual([shownStackOf('first'), shownStackOf('end')]);
  });

  test('gives a failure replayed after its test ended its stack', () => {
    const [testStart, testEnd] = testRun([]);
    const stacks = stacksOf([
      testStart,
      testEnd,
      subtestStatus(5, 'replayed', stackOf('replayed')),
    ]);

    expect(stacks).toEqual([shownStackOf('replayed')]);
  });

  test('never counts the stack of a test as a divergence', () => {
    // The TBPL formatter prints it at INFO level: the classic Failure Summary
    // only has the TEST-UNEXPECTED line.
    const suggestions = suggestionsOf(
      testRun([subtestStatus(2, 'first', stackOf('first'))]),
    );
    const classic = suggestions.map((s) => ({
      search: s.search,
      path_end: testPath,
      bugs: { open_recent: [], all_others: [] },
    }));

    expect(suggestions[0].classicStackLines).toBeUndefined();
    expect(computeSummaryDivergence(suggestions, classic).diverged).toBe(false);
  });

  test('lists the frames of a sanitizer report, one per line', () => {
    const file =
      '/builds/worker/checkouts/gecko/third_party/llama.cpp/ggml/src/ggml-c.c';
    const [ubsan, lsan] = suggestionsOf([
      { action: 'group_start', time: 1, name: 'g' },
      {
        action: 'ubsan_error',
        time: 2,
        kind: 'undefined-behavior',
        message: 'applying non-zero offset 96 to null pointer',
        file,
        lineno: 7106,
        column: 33,
        stack: [
          { function: 'incr_ptr_aligned', file, line: 7106, column: 33 },
          { function: 'ggml_compute_forward', file, line: 12 },
          { module: 'libxul.so', module_offset: '0x1a2b' },
        ],
        scope: 'g',
      },
      {
        action: 'lsan_leak',
        time: 3,
        frames: ['Ensure', 'GetRootHandle'],
        kind: 'Direct',
        bytes: 168,
        objects: 1,
        stack: [
          { function: 'Ensure', file: 'MozPromise.h', line: 1550 },
          { function: 'GetRootHandle', module: 'libxul.so', offset: '0x42' },
        ],
        scope: 'g',
      },
    ]);

    expect(ubsan.stack).toBe(
      [
        'incr_ptr_aligned third_party/llama.cpp/ggml/src/ggml-c.c:7106:33',
        'ggml_compute_forward third_party/llama.cpp/ggml/src/ggml-c.c:12',
        'libxul.so+0x1a2b',
      ].join('\n'),
    );
    expect(lsan.stack).toBe(
      ['Ensure MozPromise.h:1550', 'GetRootHandle libxul.so+0x42'].join('\n'),
    );
  });

  test('cuts a stack longer than its tooltip can show', () => {
    const frames = Array.from(
      { length: MAX_STACK_LINES + 5 },
      (_, index) => `frame${index}@${testPath}:${index}:1`,
    );
    const [stack] = stacksOf(
      testRun([subtestStatus(2, 'deep', frames.join('\n'))]),
    );

    expect(stack.split('\n')).toEqual([
      ...frames.slice(0, MAX_STACK_LINES),
      '… 5 more lines',
    ]);
  });
});

describe('UBSan reports (ubsan_error records)', () => {
  const group =
    'toolkit/components/ml/tests/browser_models/browser_models.toml';
  const testPath =
    'toolkit/components/ml/tests/browser_models/browser_ml_smollm2_chat.js';
  const file =
    '/builds/worker/checkouts/gecko/third_party/llama.cpp/ggml/src/ggml-c.c';
  const report = {
    action: 'ubsan_error',
    time: 3,
    kind: 'undefined-behavior',
    message: 'applying non-zero offset 96 to null pointer',
    file,
    lineno: 7106,
    column: 33,
    stack: [{ function: 'incr_ptr_aligned', file, line: 7106, column: 33 }],
    scope: testPath,
    test: testPath,
  };
  const displayLine = `UndefinedBehaviorSanitizer | ${testPath} | applying non-zero offset 96 to null pointer at third_party/llama.cpp/ggml/src/ggml-c.c:7106:33`;
  const classicLine = `SUMMARY: UndefinedBehaviorSanitizer: undefined-behavior ${file}:7106:33`;
  const summaryLines = [
    { action: 'group_start', time: 1, name: group },
    { action: 'test_start', time: 2, group, test: testPath },
    report,
    { action: 'test_end', time: 5, group, test: testPath, status: 'PASS' },
    { action: 'group_end', time: 6, name: group },
  ];

  const harnessEntries = (summary, groupName) =>
    summary.groups
      .find((g) => g.name === groupName)
      .tests.filter((t) => t.harness);

  test("files a report as its own failure under the running test's group", () => {
    const summary = buildTestSummary(summaryLines);
    const entries = harnessEntries(summary, group);

    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry.name).toBe(testPath);
    expect(entry.pathEnd).toBe(testPath);
    expect(entry.status).toBe(HARNESS_STATUS);
    expect(entry.success).toBe(false);
    expect(entry.retried).toBe(false);
    expect(entry.results).toHaveLength(1);
    expect(entry.results[0].message).toBe(displayLine);
    expect(entry.results[0].classicLine).toBe(classicLine);
    // The test the report interrupted still passed: a report is not a test.
    expect(summary.counts).toMatchObject({ total: 1, PASS: 1, ERROR: 0 });
    expect(summary.realFailCounts).toEqual({ ERROR: 1 });
  });

  test('files a report between tests under the manifest its scope names', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 1, name: group },
      { action: 'group_end', time: 2, name: group },
      { ...report, test: undefined, scope: group },
    ]);
    const [entry] = harnessEntries(summary, group);

    expect(entry.results[0].message).toBe(
      'UndefinedBehaviorSanitizer | applying non-zero offset 96 to null pointer at third_party/llama.cpp/ggml/src/ggml-c.c:7106:33',
    );
    expect(entry.pathEnd).toBe(null);
  });

  test('keeps two reports apart and prints only the location the runtime gave', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 1, name: 'g' },
      { ...report, file: '/src/a.c', lineno: 12, column: undefined },
      {
        action: 'ubsan_error',
        time: 4,
        kind: 'pointer-overflow',
        message: 'division by zero',
        test: 'b.js',
      },
    ]);
    const entries = harnessEntries(summary, 'g');

    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.retried === false)).toBe(true);
    expect(entries[0].results[0].message).toBe(
      `UndefinedBehaviorSanitizer | ${testPath} | applying non-zero offset 96 to null pointer at /src/a.c:12`,
    );
    expect(entries[0].results[0].classicLine).toBe(
      'SUMMARY: UndefinedBehaviorSanitizer: undefined-behavior /src/a.c:12',
    );
    expect(entries[1].results[0].message).toBe(
      'UndefinedBehaviorSanitizer | b.js | division by zero',
    );
    expect(entries[1].results[0].classicLine).toBe(
      'SUMMARY: UndefinedBehaviorSanitizer: pointer-overflow',
    );
  });

  test('ignores a report with no message', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 1, name: 'g' },
      {
        action: 'ubsan_error',
        time: 2,
        kind: 'undefined-behavior',
        test: testPath,
      },
    ]);

    expect(summary.groups).toEqual([]);
  });

  test('emits the display line as the suggestion, with the classic line alongside', () => {
    const suggestions = buildFailureSuggestions(buildTestSummary(summaryLines));

    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].search).toBe(displayLine);
    expect(suggestions[0].path_end).toBe(testPath);
    expect(suggestions[0].classicLine).toBe(classicLine);
    // The log has the classic line, not the display one.
    expect(suggestions[0].logTarget.texts).toEqual([classicLine]);
  });

  test('leaves other suggestions without a classic line', () => {
    const [suggestion] = buildFailureSuggestions(buildTestSummary(lines));

    expect(suggestion).not.toHaveProperty('classicLine');
  });

  test('matches the classic SUMMARY line for newness and divergence', () => {
    const failures = buildFailureSuggestions(buildTestSummary(summaryLines));
    const classic = [
      {
        search: classicLine,
        path_end: null,
        failure_new_in_rev: true,
        counter: 3,
        bugs: { open_recent: [], all_others: [] },
      },
    ];

    expect(computeSummaryDivergence(failures, classic).diverged).toBe(false);
    const [matched] = matchBugSuggestions(failures, classic);
    expect(matched.failure_new_in_rev).toBe(true);
    expect(matched.counter).toBe(3);
    expect(isNewFailureLine(matched, 'autoland')).toBe(true);
  });

  test('diverges when the classic summary lacks the report', () => {
    const failures = buildFailureSuggestions(buildTestSummary(summaryLines));

    const divergence = computeSummaryDivergence(failures, []);
    expect(divergence.diverged).toBe(true);
    expect(divergence.onlyInSummary).toEqual([classicLine]);
  });
});

describe('leak totals (mozleak_total records)', () => {
  const group = 'browser/components/aiwindow/ui/test/browser/browser.toml';
  const total = {
    action: 'mozleak_total',
    time: 3,
    process: 'default',
    bytes: 856,
    threshold: 0,
    objects: [
      'CondVar',
      'MozPromiseRefcountable',
      'Mutex',
      'ThreadEventTarget',
      'ThreadTargetSink',
      'nsThread',
    ],
    scope: group,
    induced_crash: false,
    ignore_missing: false,
  };
  const classicLine =
    'TEST-UNEXPECTED-FAIL | leakcheck | default 856 bytes leaked (CondVar, MozPromiseRefcountable, Mutex, ThreadEventTarget, ThreadTargetSink, ...)';
  const summaryLines = [
    { action: 'group_start', time: 1, name: group },
    { action: 'test_start', time: 2, group, test: 'browser_a.js' },
    {
      action: 'test_end',
      time: 4,
      group,
      test: 'browser_a.js',
      status: 'PASS',
    },
    total,
    { action: 'group_end', time: 6, name: group },
  ];

  const harnessEntries = (summary, groupName) =>
    summary.groups
      .find((g) => g.name === groupName)
      .tests.filter((t) => t.harness);

  test('files a failing total as the classic line under the manifest it is scoped to', () => {
    const summary = buildTestSummary(summaryLines);
    const entries = harnessEntries(summary, group);

    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry.name).toBe(classicLine);
    expect(entry.pathEnd).toBe(null);
    expect(entry.status).toBe(HARNESS_STATUS);
    expect(entry.success).toBe(false);
    expect(entry.results[0].message).toBe(classicLine);
    expect(entry.results[0]).not.toHaveProperty('classicLine');
    // The test that ran in that browser still passed: a leak is not a test.
    expect(summary.counts).toMatchObject({ total: 1, PASS: 1, ERROR: 0 });
    expect(summary.realFailCounts).toEqual({ ERROR: 1 });
  });

  test('keeps two totals apart and matches the classic summary', () => {
    const summary = buildTestSummary([...summaryLines, { ...total, time: 7 }]);
    const failures = buildFailureSuggestions(summary);

    expect(failures.map((f) => f.search)).toEqual([classicLine, classicLine]);
    expect(failures.every((f) => f.path_end === null)).toBe(true);
    const classic = [classicLine, classicLine].map((search) => ({
      search,
      path_end: null,
      bugs: { open_recent: [], all_others: [] },
    }));
    expect(computeSummaryDivergence(failures, classic).diverged).toBe(false);
  });

  test('lists the first five objects only, or names a big leaker instead', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 1, name: group },
      { ...total, objects: ['A', 'B'] },
      { ...total, objects: ['A', 'B', 'C', 'D', 'E'] },
      { ...total, objects: ['Mutex', 'nsDocShell', 'nsGlobalWindowInner'] },
    ]);

    expect(
      harnessEntries(summary, group).map((e) => e.results[0].message),
    ).toEqual([
      'TEST-UNEXPECTED-FAIL | leakcheck | default 856 bytes leaked (A, B)',
      'TEST-UNEXPECTED-FAIL | leakcheck | default 856 bytes leaked (A, B, C, D, E)',
      `TEST-UNEXPECTED-FAIL | leakcheck large nsGlobalWindowInner | ${group}`,
    ]);
  });

  test('reports a process log with no total line unless that is expected', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 1, name: group },
      { ...total, process: 'tab', bytes: null, objects: [] },
      {
        ...total,
        process: 'gpu',
        bytes: null,
        objects: [],
        ignore_missing: true,
      },
      {
        ...total,
        process: 'rdd',
        bytes: null,
        objects: [],
        induced_crash: true,
      },
    ]);

    expect(
      harnessEntries(summary, group).map((e) => e.results[0].message),
    ).toEqual([
      'TEST-UNEXPECTED-FAIL | leakcheck | tab missing output line for total leaks!',
    ]);
  });

  test('ignores a total that is not a failure', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 1, name: group },
      { ...total, bytes: 0, objects: [] },
      { ...total, process: 'gmplugin', bytes: 1000, threshold: 20000 },
    ]);

    expect(summary.groups).toEqual([]);
  });

  test('files a total whose scope is unknown under the open group', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 1, name: 'g' },
      { ...total, scope: 'elsewhere.toml' },
    ]);

    expect(harnessEntries(summary, 'g')).toHaveLength(1);
  });
});

describe('LeakSanitizer reports (lsan_summary and lsan_leak records)', () => {
  // Records of try task WAXPZP4HQ92mvK6TJYvNgg (linux asan bc-swr-40).
  const group =
    'browser/components/aiwindow/ui/test/browser/browser_smartwindow.toml';
  const ensureFrames = [
    'Ensure',
    'mozilla::dom::FileSystemBackgroundRequestHandler::CreateFileSystemManagerChild',
    'mozilla::dom::FileSystemManager::BeginRequest',
    'mozilla::dom::fs::FileSystemRequestHandler::GetRootHandle',
  ];
  const thenFrames = [
    'Then',
    'mozilla::dom::FileSystemManager::BeginRequest',
    'mozilla::dom::fs::FileSystemRequestHandler::GetRootHandle',
    'mozilla::dom::FileSystemManager::GetDirectory',
  ];
  const lsanSummary = {
    action: 'lsan_summary',
    time: 3,
    bytes: 488,
    allocations: 3,
  };
  const ensureLeak = {
    action: 'lsan_leak',
    time: 4,
    frames: ensureFrames,
    kind: 'Direct',
    bytes: 168,
    objects: 1,
    scope: group,
  };
  const thenLeak = {
    ...ensureLeak,
    time: 5,
    frames: thenFrames,
    kind: 'Indirect',
    bytes: 160,
  };
  const summaryClassic =
    'ERROR | LeakSanitizer | SUMMARY: AddressSanitizer: 488 byte(s) leaked in 3 allocation(s).';
  const ensureClassic = `TEST-UNEXPECTED-FAIL | LeakSanitizer | leak at ${ensureFrames.join(', ')}`;
  const thenClassic = `TEST-UNEXPECTED-FAIL | LeakSanitizer | leak at ${thenFrames.join(', ')}`;
  const ensureLog = `TEST-UNEXPECTED-FAIL | LeakSanitizer leak at ${ensureFrames.join(', ')} | ${group}`;
  const thenLog = `TEST-UNEXPECTED-FAIL | LeakSanitizer leak at ${thenFrames.join(', ')} | ${group}`;
  const summaryLines = [
    { action: 'group_start', time: 1, name: group },
    { action: 'test_start', time: 1, group, test: 'browser_smartwindow_a.js' },
    {
      action: 'test_end',
      time: 2,
      group,
      test: 'browser_smartwindow_a.js',
      status: 'PASS',
    },
    lsanSummary,
    ensureLeak,
    thenLeak,
    { ...thenLeak, time: 6 },
    { action: 'log', time: 7, level: 'ERROR', message: ensureLog },
    { action: 'log', time: 7, level: 'ERROR', message: thenLog },
    { action: 'group_end', time: 8, name: group },
  ];

  const harnessEntries = (summary, groupName) =>
    summary.groups
      .find((g) => g.name === groupName)
      .tests.filter((t) => t.harness);

  test('files the SUMMARY line and each leak as the classic lines', () => {
    const summary = buildTestSummary(summaryLines);
    const entries = harnessEntries(summary, group);

    expect(entries.map((e) => e.results[0].message)).toEqual([
      summaryClassic,
      ensureClassic,
      thenClassic,
      thenClassic,
      ensureLog,
      thenLog,
    ]);
    expect(entries.map((e) => e.pathEnd).slice(0, 4)).toEqual([
      'LeakSanitizer',
      null,
      null,
      null,
    ]);
    expect(entries.every((e) => e.status === HARNESS_STATUS)).toBe(true);
    expect(entries[0].results[0].logTime).toBe(3);
    // The test that ran in that browser still passed: a leak is not a test.
    expect(summary.counts).toMatchObject({ total: 1, PASS: 1, ERROR: 0 });
  });

  test('matches the classic summary of the same job', () => {
    const failures = buildFailureSuggestions(buildTestSummary(summaryLines));
    // The job's /bug_suggestions/ for these lines (Treeherder collapses the
    // two identical "leak at Then" lines into one).
    const classic = [
      [summaryClassic, 'LeakSanitizer'],
      [ensureClassic, null],
      [thenClassic, null],
      [ensureLog, `LeakSanitizer leak at ${ensureFrames.join(', ')}`],
      [thenLog, `LeakSanitizer leak at ${thenFrames.join(', ')}`],
    ].map(([search, pathEnd]) => ({
      search,
      path_end: pathEnd,
      bugs: { open_recent: [], all_others: [] },
    }));

    expect(computeSummaryDivergence(failures, classic).diverged).toBe(false);
  });

  test('ignores an allowed summary and a leak that matched an allow rule', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 1, name: group },
      { ...lsanSummary, allowed: true },
      { ...ensureLeak, allowed_match: 'Ensure' },
    ]);

    expect(summary.groups).toEqual([]);
  });

  test('files a leak whose scope is unknown under the open group', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 1, name: 'g' },
      lsanSummary,
      { ...ensureLeak, scope: 'elsewhere.toml' },
    ]);

    expect(harnessEntries(summary, 'g')).toHaveLength(2);
  });
});

describe('crashes (crash records)', () => {
  // The crash of try task RhowshF1Rv-t91R27yTs5A (linux debug
  // mochitest-chrome), as summary.jsonl holds it.
  const testPath = 'dom/base/test/fullscreen/test_fullscreen.xhtml';
  const reason =
    'MOZ_ASSERT(mFullscreenChangeState == FullscreenChangeState::NotChanging)';
  const signature = '@ mozilla::AppWindow::FullscreenWillChange';
  const minidumpName = '1575f4b0-c85b-f593-605b-156884ade80b';
  const crash = {
    action: 'crash',
    time: 2,
    process: null,
    test: testPath,
    signature,
    minidump_path: `/tmp/tmpk2x1_profile/minidumps/${minidumpName}.dmp`,
    process_type: 'main',
    reason,
  };
  const classicLine = `PROCESS-CRASH | ${minidumpName} | ${reason} [${signature}] | ${testPath}`;
  // The line TbplFormatter printed, trailing space included.
  const printed = `${classicLine} `;
  const crashFailures = (records) =>
    buildFailureSuggestions(
      buildTestSummary([
        { action: 'group_start', time: 1, name: 'g' },
        ...records,
      ]),
    );

  test('shows the PROCESS-CRASH line with its minidump name, linked by the text the log holds', () => {
    const [failure] = crashFailures([crash]);

    expect(failure.search).toBe(classicLine);
    expect(failure.classicLine).toBe(classicLine);
    expect(failure.path_end).toBe(testPath);
    expect(failure.logTarget.texts).toEqual([
      testPath,
      `${reason} [${signature}] | ${testPath}`,
    ]);
    failure.logTarget.texts.forEach((text) => expect(printed).toContain(text));
  });

  test('shows the crash of an older artifact without a minidump name', () => {
    const [failure] = crashFailures([
      {
        action: 'crash',
        time: 2,
        process: null,
        test: testPath,
        signature,
        process_type: 'main',
        reason,
      },
    ]);
    const withoutName = `PROCESS-CRASH | ${reason} [${signature}] | ${testPath}`;

    expect(failure.search).toBe(withoutName);
    expect(failure.classicLine).toBe(withoutName);
    expect(failure.logTarget.texts).toEqual([
      testPath,
      `${reason} [${signature}] | ${testPath}`,
    ]);
    failure.logTarget.texts.forEach((text) => expect(printed).toContain(text));
  });

  test('cleans the line as the classic summary does and drops its console copy', () => {
    // The crash of try task O7RJtXo4SC6g731Ol6FIuA (linux opt xpcshell).
    const abortTest = 'xpcom/tests/unit/test_bug476919.js';
    const abortReason =
      '[Parent 11300, Main Thread] ###!!! ABORT: file test_bug476919.js:1';
    const abortSignature = '@ nsDebugImpl::Abort';
    const abortName = '71ef68ad-c2e0-e855-c70c-bb48ad18d809';
    const cleaned = `PROCESS-CRASH | ${abortName} | [Parent X, Y Thread] ###!!! ABORT: file test_bug476919.js:1 [${abortSignature}] | ${abortTest}`;
    const abortCrash = {
      action: 'crash',
      time: 2,
      process: null,
      test: abortTest,
      signature: abortSignature,
      minidump_path: `/tmp/xpc-nyuy9yj2/xpc-other-ujkwbu04/${abortName}.dmp`,
      process_type: 'main',
      reason: abortReason,
    };
    const [failure] = matchBugSuggestions(crashFailures([abortCrash]), [
      {
        search: cleaned,
        path_end: `[Parent X, Y Thread] ###!!! ABORT: file test_bug476919.js:1 [${abortSignature}]`,
        counter: 3,
        failure_new_in_rev: true,
        bugs: { open_recent: [], all_others: [] },
      },
    ]);

    expect(failure.search).toBe(cleaned);
    expect(failure.classicLine).toBe(cleaned);
    expect(failure.path_end).toBe(abortTest);
    expect(failure.logTarget.texts).toEqual([
      abortTest,
      `${abortReason} [${abortSignature}] | ${abortTest}`,
    ]);
    expect(failure.counter).toBe(3);
    expect(failure.failure_new_in_rev).toBe(true);

    const consoleCopy = {
      action: 'error_line',
      time: 3,
      level: 'INFO',
      message: `PROCESS-CRASH | ${abortName} | ${abortReason} [${abortSignature}] | ${abortTest} `,
    };
    expect(crashFailures([abortCrash, consoleCopy])).toEqual(
      crashFailures([abortCrash]),
    );
  });

  test('falls back as TbplFormatter does without a reason, signature or test', () => {
    const [failure] = crashFailures([
      { action: 'crash', time: 2, process: '6374', signature: '' },
    ]);

    expect(failure.classicLine).toBe(
      'PROCESS-CRASH | application crashed [unknown top frame] | pid: 6374',
    );
  });

  test('shows a Java exception by its first two lines', () => {
    const [failure] = crashFailures([
      {
        action: 'crash',
        time: 2,
        process: 'org.mozilla.geckoview.test',
        test: testPath,
        signature: 'java-exception',
        minidump_path: `C:\\tasks\\minidumps\\${minidumpName}.dmp`,
        java_stack:
          'java.lang.IllegalStateException: boom\n\tat org.mozilla.Foo.bar(Foo.java:12)\n\tat org.mozilla.Foo.baz(Foo.java:34)',
      },
    ]);

    expect(failure.classicLine).toBe(
      `PROCESS-CRASH | ${minidumpName} | ${testPath} | java.lang.IllegalStateException: boom \tat org.mozilla.Foo.bar(Foo.java:12)`,
    );
  });

  test('drops the console line of the crash it repeats', () => {
    const consoleLine = {
      action: 'error_line',
      time: 3,
      level: 'INFO',
      message: printed,
    };

    expect(crashFailures([crash, consoleLine])).toEqual(crashFailures([crash]));
  });

  test('takes the new flag and counter of the classic line with its text', () => {
    const [failure] = matchBugSuggestions(crashFailures([crash]), [
      {
        search: printed.trim(),
        path_end: 'MOZ_ASSERT(mFullscreenChangeState',
        failure_new_in_rev: true,
        counter: 0,
        bugs: { open_recent: [], all_others: [] },
      },
    ]);

    expect(failure.failure_new_in_rev).toBe(true);
    expect(failure.counter).toBe(0);
  });

  test('matches the classic summary of the same job', () => {
    const crashGroup = 'processing 1 crash';
    const failures = crashFailures([
      { action: 'test_start', time: 1, test: testPath },
      { action: 'group_start', time: 2, name: crashGroup },
      crash,
      { action: 'group_end', time: 3, name: crashGroup },
      {
        action: 'test_end',
        time: 4,
        status: 'CRASH',
        expected: 'PASS',
        test: testPath,
        message: 'application terminated with exit code 1',
      },
    ]);
    const classic = [
      { search: printed.trim(), path_end: 'MOZ_ASSERT(mFullscreenChangeState' },
      {
        search: `TEST-UNEXPECTED-CRASH | ${testPath} | application terminated with exit code 1`,
        path_end: testPath,
      },
    ];

    expect(computeSummaryDivergence(failures, classic).diverged).toBe(false);
  });
});

describe('console lines (error_line records)', () => {
  // Records of try task RhowshF1Rv-t91R27yTs5A (linux debug mochitest-chrome),
  // with the error_line records mozharness writes since bug 2071871.
  const group = 'dom/canvas/test/chrome/chrome.toml';
  const testPath = 'dom/canvas/test/chrome/test_drawWindow_widget_layers.html';
  const subrect =
    'reftest comparison: == draw of subrect of source with different background reference';
  const reftestLine =
    'REFTEST TEST-UNEXPECTED-FAIL | draw of subrect of source with different background | image comparison (==), max difference: 1, number of differing pixels: 1175';
  const image1 = 'REFTEST   IMAGE 1 (TEST): data:image/png;base64,iVBORw0KGgo=';
  const image2 =
    'REFTEST   IMAGE 2 (REFERENCE): data:image/png;base64,iVBORw0KGgp=';
  const errorLine = (time, message, level = 'ERROR') => ({
    action: 'error_line',
    time,
    level,
    message,
  });
  // The image comparison report assertSnapshots() logs at INFO level, which
  // mozharness raises to ERROR: no other record holds it.
  const reportLines = (time) => [
    errorLine(time, reftestLine),
    errorLine(time, image1),
    errorLine(time, image2),
    errorLine(time, ''),
  ];
  const summaryLines = [
    { action: 'group_start', time: 1, name: group },
    { action: 'test_start', time: 2, group, test: testPath },
    {
      action: 'test_status',
      time: 3,
      group,
      test: testPath,
      subtest: null,
      status: 'FAIL',
      expected: 'PASS',
      message: subrect,
    },
    errorLine(4, `TEST-UNEXPECTED-FAIL | ${testPath} | ${subrect}`, 'INFO'),
    ...reportLines(5),
    {
      action: 'test_end',
      time: 6,
      group,
      test: testPath,
      status: 'FAIL',
      expected: 'PASS',
      message: 'Finished in 468ms',
    },
    errorLine(
      7,
      `TEST-UNEXPECTED-FAIL | ${testPath} | Finished in 468ms`,
      'INFO',
    ),
    { action: 'group_end', time: 8, name: group },
  ];
  const withoutConsoleLines = (records) =>
    records.filter((record) => record.action !== 'error_line');

  const harnessEntries = (summary, groupName) =>
    summary.groups
      .find((g) => g.name === groupName)
      .tests.filter((t) => t.harness);

  test('files the lines no record holds under the group of the test', () => {
    const summary = buildTestSummary(summaryLines);
    const entries = harnessEntries(summary, group);

    expect(entries.map((e) => e.results[0].message)).toEqual([
      reftestLine,
      image1,
      image2,
    ]);
    entries.forEach((entry) => {
      expect(entry.status).toBe(HARNESS_STATUS);
      expect(entry.results[0].logTime).toBe(5);
    });
    expect(summary.counts).toMatchObject({ total: 1, FAIL: 1, ERROR: 0 });
    expect(summary.realFailCounts).toEqual({ FAIL: 1, ERROR: 3 });
  });

  test('drops the lines repeating a failing test result', () => {
    const covered = summaryLines.filter(
      (record) => !reportLines(5).some((r) => r.message === record.message),
    );

    expect(buildFailureSuggestions(buildTestSummary(covered))).toEqual(
      buildFailureSuggestions(buildTestSummary(withoutConsoleLines(covered))),
    );
  });

  test('drops the lines of a multi-line ERROR log record', () => {
    const message =
      'TEST-UNEXPECTED-FAIL | leakcheck | default 856 bytes leaked (CondVar)\n  first frame';
    const summary = buildTestSummary([
      { action: 'group_start', time: 1, name: 'g' },
      { action: 'log', time: 2, level: 'ERROR', message },
      errorLine(
        3,
        'TEST-UNEXPECTED-FAIL | leakcheck | default 856 bytes leaked (CondVar)',
      ),
      errorLine(3, '  first frame'),
    ]);

    expect(harnessEntries(summary, 'g')).toHaveLength(1);
  });

  test('keeps two identical lines as two entries', () => {
    const summary = buildTestSummary([
      { action: 'group_start', time: 1, name: 'g' },
      errorLine(2, reftestLine),
      errorLine(3, reftestLine),
    ]);

    expect(harnessEntries(summary, 'g')).toHaveLength(2);
  });

  test('files a line printed between tests under the open group', () => {
    const summary = buildTestSummary([
      ...summaryLines.slice(0, -1),
      errorLine(
        9,
        "PID 1456 | DBG-TEST: head.js:287: error: NotFoundError: No such JSProcessActor 'BrowserToolboxDevToolsProcess'",
        'INFO',
      ),
    ]);

    expect(harnessEntries(summary, group)).toHaveLength(4);
  });

  test('shows a line as the classic summary does, linked by its printed text', () => {
    const printed =
      'PID 20070 | TEST-UNEXPECTED-FAIL | shutdown hang | profile uploaded in profile_shutdown_hang_20089.json';
    const assertion =
      'GECKO(6374) | [6374] Assertion failure: mFullscreenChangeState == FullscreenChangeState::NotChanging, at checkouts/gecko/xpfe/appshell/AppWindow.cpp:285';
    const failures = buildFailureSuggestions(
      buildTestSummary([
        { action: 'group_start', time: 1, name: 'g' },
        errorLine(2, printed, 'INFO'),
        errorLine(3, assertion, 'INFO'),
      ]),
    );

    expect(
      failures.map((f) => [f.search, f.path_end, f.logTarget.texts]),
    ).toEqual([
      [
        'TEST-UNEXPECTED-FAIL | shutdown hang | profile uploaded in profile_shutdown_hang_20089.json',
        'shutdown hang',
        [printed],
      ],
      [
        'Assertion failure: mFullscreenChangeState == FullscreenChangeState::NotChanging, at checkouts/gecko/xpfe/appshell/AppWindow.cpp:X',
        null,
        [assertion],
      ],
    ]);
  });

  test('matches a line the classic summary cut on its first 443 characters', () => {
    const printed = `REFTEST   IMAGE 1 (TEST): data:image/png;base64,${'A'.repeat(600)}`;
    const failures = buildFailureSuggestions(
      buildTestSummary([
        { action: 'group_start', time: 1, name: 'g' },
        errorLine(2, printed),
      ]),
    );
    const classic = [
      {
        search: printed.slice(0, 443),
        path_end: null,
        bugs: { open_recent: [], all_others: [] },
      },
    ];

    expect(failures[0].search).toBe(printed);
    expect(computeSummaryDivergence(failures, classic).diverged).toBe(false);
  });

  test('matches the classic summary of the same job', () => {
    const failures = buildFailureSuggestions(buildTestSummary(summaryLines));
    // The job's /bug_suggestions/ for these lines.
    const classic = [
      `TEST-UNEXPECTED-FAIL | ${testPath} | ${subrect}`,
      reftestLine,
      image1,
      image2,
      '23:04:03    ERROR -',
      `TEST-UNEXPECTED-FAIL | ${testPath} | Finished in 468ms`,
    ].map((search) => ({
      search,
      path_end: null,
      bugs: { open_recent: [], all_others: [] },
    }));

    expect(computeSummaryDivergence(failures, classic).diverged).toBe(false);
    expect(
      computeSummaryDivergence(
        buildFailureSuggestions(
          buildTestSummary(withoutConsoleLines(summaryLines)),
        ),
        classic,
      ).onlyInClassic,
    ).toEqual([reftestLine, image1, image2].map((l) => l.replace(/\s+/g, ' ')));
  });
});

describe('classic failure summary helpers', () => {
  const line = (search, pathEnd = null, extra = {}) => ({
    search,
    path_end: pathEnd,
    bugs: { open_recent: [], all_others: [] },
    ...extra,
  });

  const genericLine = (path) =>
    line(`TEST-UNEXPECTED-FAIL | ${path} | finished in 12ms`, path);

  describe('filterGenericFailures', () => {
    test('drops generic lines when a specific error exists for the path', () => {
      const specific = line(
        'TEST-UNEXPECTED-FAIL | path/a.js | assertion failed',
        'path/a.js',
      );
      const filtered = filterGenericFailures([
        specific,
        genericLine('path/a.js'),
      ]);

      expect(filtered).toEqual([specific]);
    });

    test('keeps a generic line when it is the only error for its path', () => {
      const other = line(
        'TEST-UNEXPECTED-FAIL | path/b.js | assertion failed',
        'path/b.js',
      );
      const filtered = filterGenericFailures([other, genericLine('path/a.js')]);

      expect(filtered).toHaveLength(2);
    });

    test('drops taskcluster exit-status lines', () => {
      const specific = line(
        'TEST-UNEXPECTED-FAIL | path/a.js | assertion failed',
        'path/a.js',
      );
      const filtered = filterGenericFailures([
        specific,
        line('[taskcluster:error] exit status 1'),
      ]);

      expect(filtered).toEqual([specific]);
    });

    test('marks only the first occurrence of each path to show bugs', () => {
      const first = line(
        'TEST-UNEXPECTED-FAIL | path/a.js | first error',
        'path/a.js',
      );
      const second = line(
        'TEST-UNEXPECTED-FAIL | path/a.js | second error',
        'path/a.js',
      );
      const pathless = line('some harness error');

      filterGenericFailures([first, second, pathless]);

      expect(first.showBugSuggestions).toBe(true);
      expect(second.showBugSuggestions).toBe(false);
      expect(pathless.showBugSuggestions).toBe(true);
    });
  });

  describe('prepareBugSuggestions', () => {
    test('derives the bug-validity flags', () => {
      const bug = { id: 1, internal_id: 1, occurrences: 1, resolution: '' };
      const withBugs = line(
        'TEST-UNEXPECTED-FAIL | path/a.js | assertion failed',
        'path/a.js',
        { bugs: { open_recent: [bug], all_others: [] } },
      );

      const [prepared] = prepareBugSuggestions([withBugs]);

      expect(prepared.valid_open_recent).toBe(true);
      expect(prepared.valid_all_others).toBe(false);
      expect(prepared.bugs.too_many_open_recent).toBe(false);
    });

    describe('older bugs (all_others)', () => {
      const bugs = (count) =>
        Array.from({ length: count }, (_, index) => ({
          id: index + 1,
          internal_id: index + 1,
          occurrences: 1,
          resolution: '',
        }));
      const prepare = (openRecent, allOthers) =>
        prepareBugSuggestions([
          line(
            'TEST-UNEXPECTED-FAIL | path/a.js | assertion failed',
            'path/a.js',
            { bugs: { open_recent: openRecent, all_others: allOthers } },
          ),
        ])[0];

      test('are shown when there are few enough of them', () => {
        const prepared = prepare([], bugs(1));

        expect(prepared.valid_all_others).toBe(true);
        expect(prepared.bugs.too_many_all_others).toBe(false);
      });

      test('are hidden when there are too many of them', () => {
        const prepared = prepare([], bugs(thBugSuggestionLimit + 1));

        expect(prepared.bugs.too_many_all_others).toBe(true);
        expect(prepared.valid_all_others).toBe(false);
      });

      test('are hidden when there are too many recent bugs', () => {
        const prepared = prepare(bugs(thBugSuggestionLimit + 1), bugs(1));

        expect(prepared.bugs.too_many_open_recent).toBe(true);
        expect(prepared.valid_open_recent).toBe(false);
        expect(prepared.valid_all_others).toBe(false);
      });
    });

    test('filters generic lines and handles a non-array input', () => {
      const specific = line(
        'TEST-UNEXPECTED-FAIL | path/a.js | assertion failed',
        'path/a.js',
      );

      expect(
        prepareBugSuggestions([specific, genericLine('path/a.js')]),
      ).toEqual([specific]);
      expect(prepareBugSuggestions(undefined)).toEqual([]);
    });
  });

  describe('isNewFailureLine', () => {
    const line = (overrides) => ({
      search: 'TEST-UNEXPECTED-FAIL | test_fail.html | boom',
      ...overrides,
    });

    test('flags a line marked new in the revision', () => {
      expect(
        isNewFailureLine(line({ failure_new_in_rev: true }), 'autoland'),
      ).toBe(true);
    });

    test('flags a never-seen line on try only', () => {
      expect(isNewFailureLine(line({ counter: 0 }), 'try')).toBe(true);
      expect(isNewFailureLine(line({ counter: 0 }), 'autoland')).toBe(false);
    });

    test('ignores a line that is not a three-part failure', () => {
      expect(
        isNewFailureLine(
          {
            search: '[taskcluster:error] exit status 1',
            failure_new_in_rev: true,
          },
          'try',
        ),
      ).toBe(false);
    });

    test('ignores a known line', () => {
      expect(isNewFailureLine(line({ counter: 12 }), 'try')).toBe(false);
    });
  });

  describe('findNewFailureLines', () => {
    const line = (overrides) => ({
      search: 'TEST-UNEXPECTED-FAIL | test_fail.html | boom',
      ...overrides,
    });

    test('counts every new line and points at the first one', () => {
      expect(
        findNewFailureLines(
          [
            line({ counter: 3 }),
            line({ failure_new_in_rev: true }),
            line({ counter: 0 }),
          ],
          'try',
        ),
      ).toEqual({ count: 2, firstIndex: 1 });
    });

    test('finds nothing in a list with no new line', () => {
      expect(findNewFailureLines([line({ counter: 3 })], 'try')).toEqual({
        count: 0,
        firstIndex: -1,
      });
    });
  });

  describe('computeSummaryDivergence', () => {
    const summarySide = (search, pathEnd = null) => ({
      search,
      path_end: pathEnd,
    });

    test('identical failure lines do not diverge', () => {
      const result = computeSummaryDivergence(
        [summarySide('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js')],
        [line('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js')],
      );

      expect(result.diverged).toBe(false);
      expect(result.onlyInSummary).toEqual([]);
      expect(result.onlyInClassic).toEqual([]);
    });

    test('a line only in the classic summary is reported', () => {
      const result = computeSummaryDivergence(
        [summarySide('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js')],
        [
          line('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js'),
          line('PROCESS-CRASH | app crashed | path/a.js', 'path/a.js'),
        ],
      );

      expect(result.diverged).toBe(true);
      expect(result.onlyInClassic).toEqual([
        'PROCESS-CRASH | app crashed | path/a.js',
      ]);
      expect(result.onlyInSummary).toEqual([]);
    });

    test('a line only in the summary is reported', () => {
      const result = computeSummaryDivergence(
        [
          summarySide('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js'),
          summarySide('TEST-UNEXPECTED-FAIL | path/b.js | boom', 'path/b.js'),
        ],
        [line('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js')],
      );

      expect(result.diverged).toBe(true);
      expect(result.onlyInSummary).toEqual([
        'TEST-UNEXPECTED-FAIL | path/b.js | boom',
      ]);
    });

    test('generic lines are ignored on both sides', () => {
      const result = computeSummaryDivergence(
        [summarySide('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js')],
        [
          line('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js'),
          line(
            'TEST-UNEXPECTED-FAIL | path/a.js | finished in 12ms',
            'path/a.js',
          ),
          line('[taskcluster:error] exit status 1'),
        ],
      );

      expect(result.diverged).toBe(false);
    });

    test('whitespace-only differences do not diverge', () => {
      const result = computeSummaryDivergence(
        [summarySide('TEST-UNEXPECTED-FAIL | path/a.js |  oops ', 'path/a.js')],
        [line('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js')],
      );

      expect(result.diverged).toBe(false);
    });

    test('a bare mozharness prefix line is not a divergence', () => {
      const result = computeSummaryDivergence(
        [summarySide('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js')],
        [
          line('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js'),
          line('23:04:03    ERROR -'),
        ],
      );

      expect(result.diverged).toBe(false);
    });

    test('null inputs are treated as empty and do not diverge', () => {
      expect(computeSummaryDivergence(null, null).diverged).toBe(false);
      expect(computeSummaryDivergence(undefined, []).diverged).toBe(false);
    });

    test('worker lines added by withWorkerLines do not diverge', () => {
      const classic = [
        line('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js'),
        line('[taskcluster:error] Aborting task...'),
        line('[taskcluster:error] task aborted - max run time exceeded'),
      ];
      const summary = [
        summarySide('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js'),
      ];

      expect(computeSummaryDivergence(summary, classic).onlyInClassic).toEqual([
        '[taskcluster:error] Aborting task...',
        '[taskcluster:error] task aborted - max run time exceeded',
      ]);
      expect(
        computeSummaryDivergence(withWorkerLines(summary, classic), classic)
          .diverged,
      ).toBe(false);
    });
  });

  describe('withWorkerLines', () => {
    const internalIssue = {
      id: null,
      internal_id: 1964836,
      summary: 'Intermittent [taskcluster:error] Aborting task...',
      resolution: '',
      occurrences: 0,
    };
    const abortLine = () =>
      line('[taskcluster:error] Aborting task...', null, {
        line_number: 17752,
        bugs: {
          open_recent: [
            internalIssue,
            {
              id: 2073425,
              summary: 'Talos [taskcluster:error] Aborting task...',
              resolution: '',
            },
          ],
          all_others: [],
        },
      });
    const maxRunTimeLine = () =>
      line('[taskcluster:error] task aborted - max run time exceeded', null, {
        line_number: 17768,
      });
    const summaryLine = () => ({
      search: 'TEST-UNEXPECTED-FAIL | path/a.js | oops',
      path_end: 'path/a.js',
      bugs: { open_recent: [], all_others: [] },
    });

    test('recognizes the lines the worker writes', () => {
      expect(isWorkerLine('[taskcluster:error] Aborting task...')).toBe(true);
      expect(isWorkerLine('[taskcluster:error] exit status 1')).toBe(true);
      expect(
        isWorkerLine('TEST-UNEXPECTED-FAIL | a.js | [taskcluster:error] x'),
      ).toBe(false);
      expect(isWorkerLine(undefined)).toBe(false);
    });

    test('appends the worker lines after the summary lines, with their bugs', () => {
      const result = withWorkerLines(
        [summaryLine()],
        [
          line('TEST-UNEXPECTED-FAIL | path/a.js | oops', 'path/a.js'),
          abortLine(),
          maxRunTimeLine(),
        ],
      );

      expect(result.map((suggestion) => suggestion.search)).toEqual([
        'TEST-UNEXPECTED-FAIL | path/a.js | oops',
        '[taskcluster:error] Aborting task...',
        '[taskcluster:error] task aborted - max run time exceeded',
      ]);
      expect(result[1].line_number).toBe(17752);
      expect(result[1].bugs.open_recent).toEqual([
        internalIssue,
        expect.objectContaining({ id: 2073425 }),
      ]);
      expect(result[1].showBugSuggestions).toBe(true);
      expect(result[2].showBugSuggestions).toBe(false);
    });

    test('never adds a classic line the worker did not write', () => {
      const result = withWorkerLines(
        [summaryLine()],
        [line('PROCESS-CRASH | application crashed | path/a.js', 'path/a.js')],
      );

      expect(result).toEqual([summaryLine()]);
    });

    test('drops `exit status N` when other lines exist, like the classic tab', () => {
      const exitStatus = line('[taskcluster:error] exit status 2', null, {
        line_number: 17769,
      });

      expect(
        withWorkerLines([summaryLine()], [abortLine(), exitStatus]).map(
          (suggestion) => suggestion.search,
        ),
      ).toEqual([
        'TEST-UNEXPECTED-FAIL | path/a.js | oops',
        '[taskcluster:error] Aborting task...',
      ]);
      expect(
        withWorkerLines([], [exitStatus]).map(
          (suggestion) => suggestion.search,
        ),
      ).toEqual(['[taskcluster:error] exit status 2']);
    });

    test('leaves its inputs untouched, so a second call adds nothing twice', () => {
      const summary = [summaryLine()];
      const classic = [abortLine()];

      withWorkerLines(summary, classic);
      const result = withWorkerLines(summary, classic);

      expect(summary).toHaveLength(1);
      expect(result).toHaveLength(2);
      expect(result[1]).not.toBe(classic[0]);
      expect(result[1].bugs).not.toBe(classic[0].bugs);
      expect(classic[0].showBugSuggestions).toBeUndefined();
    });

    test('treats missing inputs as empty', () => {
      expect(withWorkerLines(null, null)).toEqual([]);
      expect(withWorkerLines(undefined, [abortLine()])).toHaveLength(1);
    });
  });
});

describe('log targets', () => {
  test('ignores the console_anchor record of older artifacts', () => {
    const anchorLine = {
      action: 'console_anchor',
      line: 1,
      message: 'ConsoleLogger online at 20260904 in /builds/worker',
    };
    const summary = buildTestSummary([anchorLine, ...lines]);

    expect(summary.counts.total).toBe(3);
    expect(summary).not.toHaveProperty('anchor');
  });

  test('targets a failing test_end by its test, message and time', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 1, test: 'a.html' },
      {
        action: 'test_end',
        time: 2,
        test: 'a.html',
        status: 'FAIL',
        expected: 'PASS',
        message: 'boom',
      },
    ]);
    const [suggestion] = buildFailureSuggestions(summary);

    expect(suggestion.logTarget).toEqual({
      texts: ['a.html', 'boom'],
      time: 2,
    });
    expect(summary.groups[0].tests[0].results[0].logTimes).toEqual([2]);
  });

  test('targets each unexpected subtest message by its own time', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 1, test: 'a.html' },
      {
        action: 'test_status',
        time: 3,
        test: 'a.html',
        subtest: 'first',
        status: 'FAIL',
        expected: 'PASS',
        message: 'one',
      },
      {
        action: 'test_status',
        time: 5,
        test: 'a.html',
        subtest: 'second',
        status: 'FAIL',
        expected: 'PASS',
        message: 'two',
      },
      {
        action: 'test_end',
        time: 9,
        test: 'a.html',
        status: 'OK',
        expected: 'OK',
      },
    ]);
    const suggestions = buildFailureSuggestions(summary);

    expect(suggestions.map((s) => s.logTarget)).toEqual([
      { texts: ['a.html', 'first - one'], time: 3 },
      { texts: ['a.html', 'second - two'], time: 5 },
    ]);
  });

  test('targets crashes, harness lines and unfinished tests', () => {
    const leak =
      'TEST-UNEXPECTED-FAIL | leakcheck | tab process: 12 bytes leaked (Foo)';
    const summary = buildTestSummary([
      { action: 'group_start', name: 'dir/manifest.toml' },
      { action: 'test_start', time: 1, test: 'hung.html' },
      { action: 'crash', time: 4, test: 'crashed.html', signature: 'sig' },
      { action: 'log', time: 6, level: 'ERROR', message: leak },
    ]);
    const byTest = Object.fromEntries(
      buildFailureSuggestions(summary).map((s) => [s.search, s.logTarget]),
    );

    expect(
      byTest['PROCESS-CRASH | application crashed [sig] | crashed.html'],
    ).toEqual({
      texts: ['crashed.html', 'application crashed [sig] | crashed.html'],
      time: 4,
    });
    // A harness line is searched for as it is: it names no test.
    expect(byTest[leak]).toEqual({ texts: [leak], time: 6 });
    // The message is ours, not the log's: the test path alone finds the test.
    expect(
      byTest[
        'TEST-UNEXPECTED-CRASH | hung.html | Test started but never finished'
      ],
    ).toEqual({
      texts: ['hung.html', 'Test started but never finished'],
      time: 1,
    });
  });

  test('searches for the first log line of a message only, capped', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 1, test: 'a.html' },
      {
        action: 'test_end',
        time: 2,
        test: 'a.html',
        status: 'FAIL',
        expected: 'PASS',
        message: `${'x'.repeat(300)}\nsecond line`,
      },
      { action: 'test_start', time: 3, test: 'b.html' },
      {
        action: 'test_end',
        time: 4,
        test: 'b.html',
        status: 'FAIL',
        expected: 'PASS',
        message: 'first\u2028second',
      },
    ]);
    const [long, split] = buildFailureSuggestions(summary);

    expect(long.logTarget.texts).toEqual(['a.html', 'x'.repeat(200)]);
    expect(split.logTarget.texts).toEqual(['b.html', 'first']);
  });

  test('leaves the time null when the record has none', () => {
    const summary = buildTestSummary([
      { action: 'test_start', test: 'a.html' },
      {
        action: 'test_end',
        test: 'a.html',
        status: 'FAIL',
        expected: 'PASS',
        message: 'boom',
      },
    ]);

    expect(buildFailureSuggestions(summary)[0].logTarget.time).toBeNull();
  });
});

describe('buildTestSummary with web-platform-tests records', () => {
  const testsNamed = (summary, testName) =>
    summary.groups.flatMap((g) => g.tests).filter((t) => t.name === testName);
  const findTest = (summary, testName) => testsNamed(summary, testName)[0];
  // wptrunner always sends the two fields, an empty list and the default
  // subsuite included.
  const wpt = (records) =>
    records.map((record) =>
      record.action === 'test_status' || record.action === 'test_end'
        ? { subsuite: '', known_intermittent: [], ...record }
        : record,
    );

  test('fails a test ending OK on an unexpected subtest, with its status', () => {
    const summary = buildTestSummary(
      wpt([
        { action: 'test_start', time: 0, test: '/css/a.html' },
        {
          action: 'test_status',
          time: 5,
          test: '/css/a.html',
          subtest: 'passes',
          status: 'PASS',
        },
        {
          action: 'test_status',
          time: 6,
          test: '/css/a.html',
          subtest: 'fails',
          status: 'FAIL',
          expected: 'PASS',
          message: 'assert_equals: expected 1 but got 2',
        },
        { action: 'test_end', time: 9, test: '/css/a.html', status: 'OK' },
      ]),
    );
    const test = findTest(summary, '/css/a.html');
    expect(test.success).toBe(false);
    expect(test.status).toBe('FAIL');
    expect(test.results[0].messages).toEqual([
      'fails - assert_equals: expected 1 but got 2',
    ]);
    expect(test.results[0].statuses).toEqual(['FAIL']);
    expect(test.results[0].logTimes).toEqual([6]);
    expect(summary.counts).toMatchObject({
      total: 1,
      PASS: 0,
      FAIL: 1,
      knownIntermittent: 0,
    });
    expect(summary.realFailCounts).toEqual({ FAIL: 1 });
    expect(buildFailureSuggestions(summary).map((s) => s.search)).toEqual([
      'TEST-UNEXPECTED-FAIL | /css/a.html | fails - assert_equals: expected 1 but got 2',
    ]);
  });

  test('counts a test ending OK with expected subtests as passed', () => {
    const summary = buildTestSummary(
      wpt([
        { action: 'test_start', time: 0, test: '/css/a.html' },
        {
          action: 'test_status',
          time: 5,
          test: '/css/a.html',
          subtest: 'passes',
          status: 'PASS',
        },
        {
          action: 'test_status',
          time: 6,
          test: '/css/a.html',
          subtest: 'known to fail',
          status: 'FAIL',
        },
        { action: 'test_end', time: 9, test: '/css/a.html', status: 'OK' },
      ]),
    );
    const test = findTest(summary, '/css/a.html');
    expect(test.success).toBe(true);
    expect(test.status).toBe('OK');
    expect(summary.counts).toMatchObject({
      total: 1,
      PASS: 1,
      knownIntermittent: 0,
    });
    expect(summary.realFailCounts).toEqual({});
    expect(buildFailureSuggestions(summary)).toEqual([]);
  });

  test('counts a known intermittent subtest status, without a line', () => {
    const summary = buildTestSummary(
      wpt([
        { action: 'test_start', time: 0, test: '/css/a.html' },
        {
          action: 'test_status',
          time: 5,
          test: '/css/a.html',
          subtest: 'flaky',
          status: 'FAIL',
          expected: 'PASS',
          known_intermittent: ['FAIL'],
          message: 'sometimes',
        },
        { action: 'test_end', time: 9, test: '/css/a.html', status: 'OK' },
      ]),
    );
    const test = findTest(summary, '/css/a.html');
    expect(test.success).toBe(true);
    expect(test.results[0].knownIntermittent).toBe(true);
    expect(summary.counts).toMatchObject({
      total: 1,
      PASS: 1,
      knownIntermittent: 1,
    });
    expect(summary.groups[0].counts.knownIntermittent).toBe(1);
    expect(buildFailureSuggestions(summary)).toEqual([]);
  });

  test('counts a known intermittent test end as passed', () => {
    // A reftest has no subtests: its end carries the result.
    const summary = buildTestSummary(
      wpt([
        { action: 'test_start', time: 0, test: '/css/ref.html' },
        {
          action: 'test_end',
          time: 9,
          test: '/css/ref.html',
          status: 'FAIL',
          expected: 'PASS',
          known_intermittent: ['FAIL'],
        },
      ]),
    );
    const test = findTest(summary, '/css/ref.html');
    expect(test.success).toBe(true);
    expect(test.status).toBe('FAIL');
    expect(summary.counts).toMatchObject({
      total: 1,
      PASS: 0,
      FAIL: 1,
      knownIntermittent: 1,
    });
    expect(summary.realFailCounts).toEqual({});
    expect(buildFailureSuggestions(summary)).toEqual([]);
  });

  test('prints the expected status when an unexpected record has no message', () => {
    const summary = buildTestSummary(
      wpt([
        { action: 'test_start', time: 0, test: '/css/slow.html' },
        {
          action: 'test_status',
          time: 5,
          test: '/css/slow.html',
          subtest: 'never ran',
          status: 'NOTRUN',
          expected: 'PASS',
        },
        {
          action: 'test_end',
          time: 9,
          test: '/css/slow.html',
          status: 'TIMEOUT',
          expected: 'OK',
        },
      ]),
    );
    const test = findTest(summary, '/css/slow.html');
    expect(test.status).toBe('TIMEOUT');
    expect(test.results[0].messages).toEqual([
      'never ran - expected PASS',
      'expected OK',
    ]);
    expect(test.results[0].statuses).toEqual(['NOTRUN', 'TIMEOUT']);
    expect(buildFailureSuggestions(summary).map((s) => s.search)).toEqual([
      'TEST-UNEXPECTED-NOTRUN | /css/slow.html | never ran - expected PASS',
      'TEST-UNEXPECTED-TIMEOUT | /css/slow.html | expected OK',
    ]);
  });

  test('keeps a harness error beside the subtest failures, each with its status', () => {
    const summary = buildTestSummary(
      wpt([
        { action: 'test_start', time: 0, test: '/dom/b.html' },
        {
          action: 'test_status',
          time: 5,
          test: '/dom/b.html',
          subtest: 'first',
          status: 'FAIL',
          expected: 'PASS',
          message: 'nope',
        },
        {
          action: 'test_end',
          time: 9,
          test: '/dom/b.html',
          status: 'ERROR',
          expected: 'OK',
          message: 'Uncaught TypeError',
        },
      ]),
    );
    const test = findTest(summary, '/dom/b.html');
    expect(test.status).toBe('ERROR');
    expect(test.results[0].messages).toEqual([
      'first - nope',
      'Uncaught TypeError',
    ]);
    expect(test.results[0].statuses).toEqual(['FAIL', 'ERROR']);
    expect(summary.realFailCounts).toEqual({ ERROR: 1 });
  });

  test('reports an unexpected pass', () => {
    const summary = buildTestSummary(
      wpt([
        { action: 'test_start', time: 0, test: '/css/ref.html' },
        {
          action: 'test_end',
          time: 9,
          test: '/css/ref.html',
          status: 'PASS',
          expected: 'FAIL',
        },
      ]),
    );
    expect(findTest(summary, '/css/ref.html').success).toBe(false);
    expect(buildFailureSuggestions(summary).map((s) => s.search)).toEqual([
      'TEST-UNEXPECTED-PASS | /css/ref.html | expected FAIL',
    ]);
  });

  test('keeps the runs of a test in two subsuites apart', () => {
    const summary = buildTestSummary(
      wpt([
        { action: 'test_start', time: 0, test: '/x.html', subsuite: '' },
        { action: 'test_start', time: 1, test: '/x.html', subsuite: 'private' },
        {
          action: 'test_status',
          time: 2,
          test: '/x.html',
          subsuite: 'private',
          subtest: 'a',
          status: 'FAIL',
          expected: 'PASS',
          message: 'in private browsing',
        },
        {
          action: 'test_end',
          time: 3,
          test: '/x.html',
          subsuite: '',
          status: 'OK',
        },
        {
          action: 'test_end',
          time: 4,
          test: '/x.html',
          subsuite: 'private',
          status: 'OK',
        },
      ]),
    );
    const runs = testsNamed(summary, '/x.html');
    expect(runs.map((t) => t.success)).toEqual([true, false]);
    expect(runs.map((t) => t.results[0].start)).toEqual([0, 1]);
    expect(runs.map((t) => t.retried)).toEqual([false, false]);
    expect(runs[1].results[0].messages).toEqual(['a - in private browsing']);
    expect(summary.counts).toMatchObject({ total: 2, PASS: 1, FAIL: 1 });
    expect(summary.realFailCounts).toEqual({ FAIL: 1 });
  });

  test('names a reftest by its joined id', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, test: ['a.html', '==', 'b.html'] },
      {
        action: 'test_end',
        time: 9,
        test: ['a.html', '==', 'b.html'],
        status: 'FAIL',
        expected: 'PASS',
        message: 'image comparison, max difference: 255',
      },
    ]);
    const test = findTest(summary, 'a.html == b.html');
    expect(test.success).toBe(false);
    expect(test.results[0].start).toBe(0);
    expect(buildFailureSuggestions(summary)[0].search).toBe(
      'TEST-UNEXPECTED-FAIL | a.html == b.html | image comparison, max difference: 255',
    );
  });

  test('counts each test once, by how it came out', () => {
    // An expected result can be any status: wpt metadata expects some tests
    // to ERROR or FAIL, and mozlog then omits `expected`.
    const summary = buildTestSummary(
      wpt([
        { action: 'test_start', time: 0, test: '/css/ok.html' },
        { action: 'test_end', time: 1, test: '/css/ok.html', status: 'OK' },
        { action: 'test_start', time: 2, test: '/css/error.html' },
        {
          action: 'test_end',
          time: 3,
          test: '/css/error.html',
          status: 'ERROR',
          message: 'TypeError: target.pseudo is not a function',
        },
        { action: 'test_start', time: 4, test: '/css/ref.html' },
        { action: 'test_end', time: 5, test: '/css/ref.html', status: 'FAIL' },
        { action: 'test_start', time: 6, test: '/css/skip.html' },
        { action: 'test_end', time: 6, test: '/css/skip.html', status: 'SKIP' },
        { action: 'test_start', time: 7, test: '/css/flaky.html' },
        {
          action: 'test_end',
          time: 8,
          test: '/css/flaky.html',
          status: 'OK',
          expected: 'ERROR',
          known_intermittent: ['OK'],
        },
        { action: 'test_start', time: 9, test: '/css/timeout.html' },
        {
          action: 'test_end',
          time: 10,
          test: '/css/timeout.html',
          status: 'TIMEOUT',
          expected: 'OK',
          message: 'TestRunner hit external timeout',
        },
      ]),
    );

    expect(summary.counts).toMatchObject({
      total: 6,
      passed: 3,
      failed: 1,
      skipped: 1,
      knownIntermittent: 1,
    });
    expect(summary.otherFailures).toBe(0);
    expect(buildFailureSuggestions(summary).map((s) => s.search)).toEqual([
      'TEST-UNEXPECTED-TIMEOUT | /css/timeout.html | TestRunner hit external timeout',
    ]);
  });

  test('lists a crash the harness knows as an intermittent without failing its test', () => {
    // The crash of try task bhIxr3MVRCW0N-lNLpbz5Q (windows opt wpt
    // crashtest), a job that passed.
    const testPath = '/svg/animations/end-of-time-001-crash.html';
    const summary = buildTestSummary(
      wpt([
        { action: 'test_start', time: 0, test: testPath },
        { action: 'group_start', time: 1, name: 'processing 1 crash' },
        {
          action: 'crash',
          time: 2,
          process: '6448',
          test: testPath,
          minidump_path:
            'C:\\Temp\\minidumps\\f3adf5e6-388a-418b-b6c8-fe8575c6ce3e.dmp',
          signature: '@ mozalloc_handle_oom',
          process_type: 'content',
          reason: 'out of memory: 0x0000000000000014 bytes requested',
        },
        { action: 'group_end', time: 3, name: 'processing 1 crash' },
        {
          action: 'test_end',
          time: 4,
          test: testPath,
          status: 'CRASH',
          expected: 'TIMEOUT',
          known_intermittent: ['CRASH'],
        },
      ]),
    );

    // The crash is a line, not a second test.
    expect(summary.counts).toMatchObject({
      total: 1,
      passed: 0,
      failed: 0,
      knownIntermittent: 1,
    });
    expect(summary.otherFailures).toBe(1);
    expect(buildFailureSuggestions(summary).map((s) => s.search)).toEqual([
      `PROCESS-CRASH | f3adf5e6-388a-418b-b6c8-fe8575c6ce3e | out of memory: 0x0000000000000014 bytes requested [@ mozalloc_handle_oom] | ${testPath}`,
    ]);
  });

  test('counts a test that crashed unexpectedly once', () => {
    const summary = buildTestSummary(
      wpt([
        { action: 'test_start', time: 0, test: '/dom/a.html' },
        { action: 'crash', time: 1, test: '/dom/a.html', signature: '@ f' },
        { action: 'crash', time: 2, test: '/dom/a.html', signature: '@ g' },
        {
          action: 'test_end',
          time: 3,
          test: '/dom/a.html',
          status: 'CRASH',
          expected: 'OK',
        },
      ]),
    );

    expect(summary.counts).toMatchObject({ total: 1, failed: 1, CRASH: 1 });
    // Each crash keeps its line.
    expect(summary.otherFailures).toBe(2);
    expect(buildFailureSuggestions(summary).map((s) => s.search)).toEqual([
      'PROCESS-CRASH | application crashed [@ f] | /dom/a.html',
      'PROCESS-CRASH | application crashed [@ g] | /dom/a.html',
      'TEST-UNEXPECTED-CRASH | /dom/a.html | expected OK',
    ]);
  });
});

describe('listTestsByOutcome', () => {
  const start = (test, group) => ({
    action: 'test_start',
    time: 0,
    test,
    group,
  });
  const end = (test, group, extra) => ({
    action: 'test_end',
    time: 1,
    test,
    group,
    ...extra,
  });

  test('lists the skipped tests under their manifest, with the reason given', () => {
    const summary = buildTestSummary([
      start('a/test_ran.html', 'a/mochitest.toml'),
      end('a/test_ran.html', 'a/mochitest.toml', { status: 'PASS' }),
      start('a/test_off.html', 'a/mochitest.toml'),
      end('a/test_off.html', 'a/mochitest.toml', {
        status: 'SKIP',
        message: "skip-if: os == 'android'",
      }),
      start('b/test_silent.html', 'b/mochitest.toml'),
      end('b/test_silent.html', 'b/mochitest.toml', { status: 'SKIP' }),
    ]);

    expect(listTestsByOutcome(summary).skipped).toEqual([
      {
        name: 'a/mochitest.toml',
        tests: [
          { name: 'a/test_off.html', details: ["skip-if: os == 'android'"] },
        ],
      },
      {
        name: 'b/mochitest.toml',
        tests: [{ name: 'b/test_silent.html', details: [] }],
      },
    ]);
    expect(listTestsByOutcome(summary).knownIntermittent).toEqual([]);
  });

  test('says which status made a test a known intermittent', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, test: '/css/print.html' },
      {
        action: 'test_end',
        time: 9,
        test: '/css/print.html',
        status: 'TIMEOUT',
        expected: 'PASS',
        known_intermittent: ['TIMEOUT'],
      },
    ]);

    expect(listTestsByOutcome(summary).knownIntermittent).toEqual([
      {
        name: NO_GROUP,
        tests: [
          { name: '/css/print.html', details: ['TIMEOUT (expected PASS)'] },
        ],
      },
    ]);
  });

  test('names the subtests that came out as known intermittents', () => {
    const subtest = (name, status) => ({
      action: 'test_status',
      time: 5,
      test: '/css/a.html',
      subtest: name,
      status,
      expected: 'PASS',
      known_intermittent: [status],
    });
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, test: '/css/a.html' },
      subtest('flaky', 'FAIL'),
      subtest('slow', 'TIMEOUT'),
      { action: 'test_end', time: 9, test: '/css/a.html', status: 'OK' },
    ]);

    expect(listTestsByOutcome(summary).knownIntermittent).toEqual([
      {
        name: NO_GROUP,
        tests: [
          {
            name: '/css/a.html',
            details: [
              'FAIL (expected PASS) - flaky',
              'TIMEOUT (expected PASS) - slow',
            ],
          },
        ],
      },
    ]);
  });

  test('names a known intermittent the harness replays after the end of its test', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, test: '/css/a.html' },
      { action: 'test_end', time: 9, test: '/css/a.html', status: 'OK' },
      {
        action: 'test_status',
        time: 10,
        test: '/css/a.html',
        subtest: 'late',
        status: 'FAIL',
        expected: 'PASS',
        known_intermittent: ['FAIL'],
      },
    ]);

    expect(listTestsByOutcome(summary).knownIntermittent[0].tests).toEqual([
      { name: '/css/a.html', details: ['FAIL (expected PASS) - late'] },
    ]);
  });

  test('leaves out a failed test, whatever its known intermittents', () => {
    const summary = buildTestSummary([
      { action: 'test_start', time: 0, test: '/css/a.html' },
      {
        action: 'test_status',
        time: 5,
        test: '/css/a.html',
        subtest: 'flaky',
        status: 'FAIL',
        expected: 'PASS',
        known_intermittent: ['FAIL'],
      },
      {
        action: 'test_end',
        time: 9,
        test: '/css/a.html',
        status: 'CRASH',
        expected: 'OK',
      },
    ]);

    expect(summary.counts).toMatchObject({ failed: 1, knownIntermittent: 0 });
    expect(listTestsByOutcome(summary)).toEqual({
      skipped: [],
      knownIntermittent: [],
      notFinished: [],
    });
  });

  test('lists as many tests as the counts say', () => {
    const summary = buildTestSummary([
      start('a/test_1.html', 'a/mochitest.toml'),
      end('a/test_1.html', 'a/mochitest.toml', { status: 'SKIP' }),
      start('a/test_2.html', 'a/mochitest.toml'),
      end('a/test_2.html', 'a/mochitest.toml', { status: 'SKIP' }),
      start('b/test_3.html', 'b/mochitest.toml'),
      end('b/test_3.html', 'b/mochitest.toml', {
        status: 'FAIL',
        expected: 'PASS',
        known_intermittent: ['FAIL'],
      }),
      start('b/test_4.html', 'b/mochitest.toml'),
      end('b/test_4.html', 'b/mochitest.toml', { status: 'PASS' }),
    ]);
    const lists = listTestsByOutcome(summary);
    const size = (groups) =>
      groups.reduce((total, group) => total + group.tests.length, 0);

    expect(size(lists.skipped)).toBe(summary.counts.skipped);
    expect(size(lists.knownIntermittent)).toBe(
      summary.counts.knownIntermittent,
    );
  });

  test('lists nothing without a summary', () => {
    expect(listTestsByOutcome(null)).toEqual({
      skipped: [],
      knownIntermittent: [],
      notFinished: [],
    });
  });
});

describe('runs the harness never finished', () => {
  const findTest = (summary, groupName, testName) =>
    summary.groups
      .find((group) => group.name === groupName)
      .tests.find((each) => each.name === testName);
  const GROUP = 'toolkit/components/extensions/test/xpcshell/xpcshell.toml';
  const suiteStart = (name = 'xpcshell') => ({
    action: 'suite_start',
    time: 0,
    name,
  });
  const suiteEnd = { action: 'suite_end', time: 99 };
  const start = (test, time = 1) => ({
    action: 'test_start',
    time,
    test,
    group: GROUP,
  });
  const end = (test, extra, time = 2) => ({
    action: 'test_end',
    time,
    test,
    group: GROUP,
    ...extra,
  });
  // The end xpcshell logs for a test that timed out in the parallel phase: it
  // expects the timeout, so mozlog omits `expected`, and nothing flags the
  // retry.
  const timedOut = (test) => ({
    action: 'test_end',
    time: 2,
    test,
    status: 'TIMEOUT',
    message: 'Test timed out',
  });
  const willRetry = (test) =>
    end(test, {
      status: 'FAIL',
      message: 'Test failed or timed out, will retry',
      will_retry: true,
    });

  test('does not fail the test running when the harness stopped', () => {
    // The worker aborted the task (max run time): the suite never ended.
    const summary = buildTestSummary([
      suiteStart('mochitest-browser'),
      start('test_done.js'),
      end('test_done.js', { status: 'PASS' }),
      start('test_running.js', 3),
    ]);

    const test = findTest(summary, GROUP, 'test_running.js');
    expect(test.notFinished).toBe('interrupted');
    expect(test.success).toBe(true);
    expect(buildFailureSuggestions(summary)).toEqual([]);
    expect(summary.interrupted).toBe(true);
    expect(summary.counts).toMatchObject({
      total: 2,
      passed: 1,
      failed: 0,
      notFinished: 1,
    });
    expect(summary.realFailCounts).toEqual({});
  });

  test('still fails a test that never ended in a suite that did', () => {
    const summary = buildTestSummary([
      suiteStart('mochitest-media'),
      start('test_lost.html'),
      suiteEnd,
    ]);

    const test = findTest(summary, GROUP, 'test_lost.html');
    expect(test.notFinished).toBeUndefined();
    expect(test.success).toBe(false);
    expect(buildFailureSuggestions(summary).map((line) => line.search)).toEqual(
      [
        'TEST-UNEXPECTED-CRASH | test_lost.html | Test started but never finished',
      ],
    );
    expect(summary.interrupted).toBe(false);
    expect(summary.counts).toMatchObject({
      total: 1,
      failed: 1,
      notFinished: 0,
    });
  });

  test('still fails a test that never ended when the artifact has no suite records', () => {
    const summary = buildTestSummary([start('test_lost.html')]);

    expect(findTest(summary, GROUP, 'test_lost.html').success).toBe(false);
    expect(summary.interrupted).toBe(false);
    expect(summary.counts).toMatchObject({ failed: 1, notFinished: 0 });
  });

  test('does not pass a test whose flagged retry never ran', () => {
    const summary = buildTestSummary([
      suiteStart(),
      start('test_retry.js'),
      willRetry('test_retry.js'),
    ]);

    const test = findTest(summary, GROUP, 'test_retry.js');
    expect(test.notFinished).toBe('awaitingRetry');
    expect(buildFailureSuggestions(summary)).toEqual([]);
    expect(summary.counts).toMatchObject({
      total: 1,
      passed: 0,
      failed: 0,
      notFinished: 1,
    });
  });

  test('takes the timeout xpcshell expects for a retry that never ran, in a suite that never ended', () => {
    const summary = buildTestSummary([
      suiteStart(),
      start('test_slow.js'),
      timedOut('test_slow.js'),
    ]);

    const test = findTest(summary, GROUP, 'test_slow.js');
    expect(test.notFinished).toBe('awaitingRetry');
    expect(summary.counts).toMatchObject({
      total: 1,
      passed: 0,
      failed: 0,
      notFinished: 1,
    });
  });

  test('leaves an expected timeout alone in a suite that ended', () => {
    const summary = buildTestSummary([
      suiteStart('web-platform-tests'),
      start('test_slow.js'),
      timedOut('test_slow.js'),
      suiteEnd,
    ]);

    expect(
      findTest(summary, GROUP, 'test_slow.js').notFinished,
    ).toBeUndefined();
    expect(summary.counts).toMatchObject({ passed: 1, notFinished: 0 });
  });

  test('takes the result of the retry when it ran', () => {
    const summary = buildTestSummary([
      suiteStart(),
      start('test_slow.js'),
      timedOut('test_slow.js'),
      start('test_retry.js'),
      willRetry('test_retry.js'),
      start('test_slow.js', 10),
      end('test_slow.js', { status: 'PASS' }, 11),
      start('test_retry.js', 12),
      end(
        'test_retry.js',
        { status: 'FAIL', expected: 'PASS', message: 'boom' },
        13,
      ),
    ]);

    expect(
      findTest(summary, GROUP, 'test_slow.js').notFinished,
    ).toBeUndefined();
    expect(buildFailureSuggestions(summary).map((line) => line.search)).toEqual(
      ['TEST-UNEXPECTED-FAIL | test_retry.js | boom'],
    );
    expect(summary.counts).toMatchObject({
      total: 2,
      passed: 1,
      failed: 1,
      notFinished: 0,
    });
  });

  test('does not fail a retry the harness was running when it stopped', () => {
    const summary = buildTestSummary([
      suiteStart(),
      start('test_retry.js'),
      willRetry('test_retry.js'),
      start('test_retry.js', 10),
    ]);

    const test = findTest(summary, GROUP, 'test_retry.js');
    expect(test.notFinished).toBe('interrupted');
    expect(test.retried).toBe(true);
    expect(buildFailureSuggestions(summary)).toEqual([]);
    expect(summary.counts).toMatchObject({ total: 1, notFinished: 1 });
  });

  test('goes by the suite of each test when only a later suite was cut', () => {
    const summary = buildTestSummary([
      suiteStart('xpcshell-selftest'),
      start('test_lost.js'),
      suiteEnd,
      suiteStart(),
      start('test_running.js'),
    ]);

    expect(
      findTest(summary, GROUP, 'test_lost.js').notFinished,
    ).toBeUndefined();
    expect(findTest(summary, GROUP, 'test_lost.js').success).toBe(false);
    expect(findTest(summary, GROUP, 'test_running.js').notFinished).toBe(
      'interrupted',
    );
    expect(summary.interrupted).toBe(true);
    expect(summary.counts).toMatchObject({
      total: 2,
      failed: 1,
      notFinished: 1,
    });
  });

  test('keeps the harness error that stopped the run as the failure lines', () => {
    // xpcshell could not launch its processes: every test started in the
    // parallel phase was left open, and the harness died on the first retry.
    const summary = buildTestSummary([
      suiteStart(),
      start('test_a.js'),
      start('test_b.js'),
      start('test_c.js'),
      timedOut('test_c.js'),
      {
        action: 'error_line',
        time: 5,
        level: 'ERROR',
        message: 'PermissionError: [WinError 5] Access is denied',
      },
    ]);

    expect(buildFailureSuggestions(summary).map((line) => line.search)).toEqual(
      ['PermissionError: [WinError 5] Access is denied'],
    );
    expect(summary.counts).toMatchObject({
      total: 3,
      passed: 0,
      failed: 0,
      notFinished: 3,
    });
    expect(summary.otherFailures).toBe(1);
  });

  test('lists the tests not finished with what cut each of them off', () => {
    const summary = buildTestSummary([
      suiteStart(),
      start('test_slow.js'),
      timedOut('test_slow.js'),
      start('test_retry.js'),
      willRetry('test_retry.js'),
      start('test_running.js'),
    ]);

    expect(listTestsByOutcome(summary).notFinished).toEqual([
      {
        name: GROUP,
        tests: [
          { name: 'test_slow.js', details: ['awaiting retry after TIMEOUT'] },
          { name: 'test_retry.js', details: ['awaiting retry after FAIL'] },
          {
            name: 'test_running.js',
            details: ['running when the harness stopped'],
          },
        ],
      },
    ]);
  });
});

describe('groupFailureLines', () => {
  // A web-platform-test whose subtests each fail with a line of their own.
  const subtestRecords = (test, count) => [
    { action: 'test_start', time: 0, test },
    ...Array.from({ length: count }, (_, index) => ({
      action: 'test_status',
      time: index + 1,
      test,
      subtest: `subtest ${index + 1}`,
      status: 'FAIL',
      expected: 'PASS',
      message: `reason ${index + 1}`,
    })),
    { action: 'test_end', time: count + 1, test, status: 'OK' },
  ];
  const linesOf = (records) =>
    buildFailureSuggestions(buildTestSummary(records));
  // The lines each group shows and folds.
  const sizesOf = (groups) =>
    groups.map(({ visible, hidden }) => [visible.length, hidden.length]);

  test('keeps three lines of a test', () => {
    expect(MAX_TEST_LINES).toBe(3);
  });

  test('makes one group per test, in the order of the lines', () => {
    const lines = linesOf([
      ...subtestRecords('/a/first.html', 2),
      ...subtestRecords('/a/second.html', 3),
    ]);
    const groups = groupFailureLines(lines);

    expect(sizesOf(groups)).toEqual([
      [2, 0],
      [3, 0],
    ]);
    expect(groups[0].visible.map(({ suggestion }) => suggestion)).toEqual(
      lines.slice(0, 2),
    );
    expect(groups[1].visible.map(({ suggestion }) => suggestion)).toEqual(
      lines.slice(2),
    );
  });

  test('gives each line its place in the list', () => {
    const groups = groupFailureLines(
      linesOf([
        ...subtestRecords('/a/first.html', 2),
        ...subtestRecords('/a/long.html', 8),
      ]),
    );

    expect(groups[0].visible.map(({ index }) => index)).toEqual([0, 1]);
    expect(groups[1].visible.map(({ index }) => index)).toEqual([2, 3, 4]);
    expect(groups[1].hidden.map(({ index }) => index)).toEqual([5, 6, 7, 8, 9]);
  });

  test('folds the lines of a test past its first three', () => {
    const lines = linesOf(subtestRecords('/a/long.html', 5));
    const [group] = groupFailureLines(lines);

    expect(group.visible.map(({ suggestion }) => suggestion)).toEqual(
      lines.slice(0, 3),
    );
    expect(group.hidden.map(({ suggestion }) => suggestion.search)).toEqual([
      'TEST-UNEXPECTED-FAIL | /a/long.html | subtest 4 - reason 4',
      'TEST-UNEXPECTED-FAIL | /a/long.html | subtest 5 - reason 5',
    ]);
  });

  test('shows a test whole when a fold would hide a single line', () => {
    expect(
      sizesOf(groupFailureLines(linesOf(subtestRecords('/a/three.html', 3)))),
    ).toEqual([[3, 0]]);
    expect(
      sizesOf(groupFailureLines(linesOf(subtestRecords('/a/four.html', 4)))),
    ).toEqual([[4, 0]]);
  });

  test('takes the number of lines to keep', () => {
    const lines = linesOf(subtestRecords('/a/long.html', 4));

    expect(sizesOf(groupFailureLines(lines, { limit: 1 }))).toEqual([[1, 3]]);
    expect(sizesOf(groupFailureLines(lines, { limit: 2 }))).toEqual([[2, 2]]);
  });

  test('never folds a line with bug suggestions', () => {
    const lines = linesOf(subtestRecords('/a/long.html', 10));
    lines[3].bugs.open_recent.push({ id: 1, summary: 'an open bug' });
    lines[5].bugs.all_others.push({ id: 2, summary: 'a resolved bug' });
    const [group] = groupFailureLines(lines);

    expect(group.visible.map(({ index }) => index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(group.hidden.map(({ index }) => index)).toEqual([6, 7, 8, 9]);
  });

  test('never folds the line flagged new', () => {
    const lines = linesOf(subtestRecords('/a/long.html', 8));
    const [group] = groupFailureLines(lines, { newIndex: 4 });

    expect(group.visible.map(({ index }) => index)).toEqual([0, 1, 2, 3, 4]);
    expect(group.hidden.map(({ index }) => index)).toEqual([5, 6, 7]);
  });

  // A line read without the ones before it is misread: "Test timed out" says
  // little when the lines that explain it are folded above it.
  test('never folds a line that comes before one it shows', () => {
    const lines = linesOf(subtestRecords('/a/long.html', 10));
    const [group] = groupFailureLines(lines, { newIndex: 6 });

    expect(group.visible.map(({ index }) => index)).toEqual([
      0, 1, 2, 3, 4, 5, 6,
    ]);
    expect(group.hidden.map(({ index }) => index)).toEqual([7, 8, 9]);
  });

  test('shows a test whole when the lines kept leave a single one to fold', () => {
    const lines = linesOf(subtestRecords('/a/long.html', 8));
    const [group] = groupFailureLines(lines, { newIndex: 6 });

    expect(group.visible.map(({ index }) => index)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7,
    ]);
    expect(group.hidden).toEqual([]);
  });

  describe('for an error of the harness', () => {
    // The lines of a harness error: a `log` record with this message.
    const errorLines = (message) =>
      linesOf([
        { action: 'log', time: 1, level: 'ERROR', message: message.join('\n') },
      ]);
    // The frames of a traceback, indented under its first line.
    const frames = (count, indent = '') =>
      Array.from({ length: count }, (_, index) => [
        `${indent}  File "run.py", line ${index}, in run`,
        `${indent}    self.run_test()`,
      ]).flat();
    const textsOf = (lines) => lines.map(({ suggestion }) => suggestion.search);

    test('keeps the first line and the exception of a traceback', () => {
      const [group] = groupFailureLines(
        errorLines([
          'Traceback (most recent call last):',
          ...frames(4),
          'PermissionError: [WinError 5] Access is denied',
        ]),
      );

      expect(textsOf(group.visible)).toEqual([
        'Traceback (most recent call last):',
        'PermissionError: [WinError 5] Access is denied',
      ]);
      expect(textsOf(group.hidden)).toEqual(frames(4));
    });

    test('folds what follows the exception too', () => {
      const [group] = groupFailureLines(
        errorLines([
          '  Failure: Traceback (most recent call last):',
          ...frames(2),
          'AssertionError: True != False : Tests should have passed, log:',
          '========',
          'SUITE-START | Running 1 tests',
          '    appname: firefox',
          'SUITE-END | took 51s',
          '========',
        ]),
      );

      expect(textsOf(group.visible)).toEqual([
        '  Failure: Traceback (most recent call last):',
        'AssertionError: True != False : Tests should have passed, log:',
      ]);
      expect(group.hidden).toHaveLength(9);
    });

    test('finds the exception of a traceback that is indented as a whole', () => {
      const [group] = groupFailureLines(
        errorLines([
          'The harness failed:',
          '    Traceback (most recent call last):',
          ...frames(3, '    '),
          '    ValueError: no such profile',
          '    while starting the browser',
        ]),
      );

      expect(textsOf(group.visible)).toEqual([
        'The harness failed:',
        '    ValueError: no such profile',
      ]);
      expect(group.hidden).toHaveLength(8);
    });

    test('keeps the exception of each traceback of a chain', () => {
      const [group] = groupFailureLines(
        errorLines([
          'Traceback (most recent call last):',
          ...frames(2),
          'KeyError: 1',
          'During handling of the above exception, another exception occurred:',
          'Traceback (most recent call last):',
          ...frames(2),
          'RuntimeError: no runner for this test',
        ]),
      );

      expect(textsOf(group.visible)).toEqual([
        'Traceback (most recent call last):',
        'KeyError: 1',
        'RuntimeError: no runner for this test',
      ]);
      expect(group.hidden).toHaveLength(10);
    });

    test('keeps the first three lines of a long error that is no traceback', () => {
      const [group] = groupFailureLines(
        errorLines(
          Array.from({ length: 6 }, (_, index) => `line ${index + 1} of it`),
        ),
      );

      expect(textsOf(group.visible)).toEqual([
        'line 1 of it',
        'line 2 of it',
        'line 3 of it',
      ]);
      expect(group.hidden).toHaveLength(3);
    });

    test('shows a traceback whole when a fold would hide a single line', () => {
      const lines = errorLines([
        'Traceback (most recent call last):',
        '  File "run.py", line 1, in <module>',
        'ValueError: no such profile',
      ]);

      expect(sizesOf(groupFailureLines(lines))).toEqual([[3, 0]]);
    });

    test('never folds the line of a traceback that is flagged new', () => {
      const lines = errorLines([
        'Traceback (most recent call last):',
        ...frames(3),
        'ValueError: no such profile',
      ]);
      const [group] = groupFailureLines(lines, { newIndex: 2 });

      expect(group.visible.map(({ index }) => index)).toEqual([0, 2, 7]);
      expect(group.hidden.map(({ index }) => index)).toEqual([1, 3, 4, 5, 6]);
    });
  });

  test('rules a test by its first lines, whatever they say', () => {
    const lines = linesOf(subtestRecords('/a/long.html', 6));
    lines[1].search = 'Traceback (most recent call last):';
    lines[2].search = '  File "run.py", line 1, in run';
    lines[4].search = 'ValueError: no such profile';

    expect(
      groupFailureLines(lines)[0].visible.map(({ index }) => index),
    ).toEqual([0, 1, 2]);
  });

  test('keeps the lines of the worker out of the test before them', () => {
    const workerLine = (search) => ({
      search,
      path_end: null,
      line_number: 10,
      bugs: { open_recent: [], all_others: [] },
    });
    const lines = withWorkerLines(linesOf(subtestRecords('/a/long.html', 7)), [
      workerLine('[taskcluster:error] Aborting task...'),
      workerLine('[taskcluster:error] Task timeout after 3600 seconds.'),
    ]);

    expect(sizesOf(groupFailureLines(lines))).toEqual([
      [3, 4],
      [1, 0],
      [1, 0],
    ]);
  });

  test('folds a test still when its lines were completed with bugs', () => {
    const lines = linesOf(subtestRecords('/a/long.html', 7));
    const completed = withLineBugSuggestions(
      matchBugSuggestions(lines, []),
      new Map([
        [
          lines[0].search,
          {
            counter: 2,
            failure_new_in_rev: false,
            bugs: { open_recent: [], all_others: [] },
          },
        ],
      ]),
    );

    expect(sizesOf(groupFailureLines(completed))).toEqual([[3, 4]]);
  });

  test('gives no group for no line', () => {
    expect(groupFailureLines([])).toEqual([]);
    expect(groupFailureLines(null)).toEqual([]);
  });
});
