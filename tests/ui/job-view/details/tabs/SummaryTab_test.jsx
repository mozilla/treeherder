import {
  render,
  screen,
  cleanup,
  fireEvent,
  waitFor,
  act,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router';

import SummaryTab from '../../../../../ui/job-view/details/tabs/summaryTab/SummaryTab';
import {
  buildTestSummary,
  prepareBugSuggestions,
} from '../../../../../ui/helpers/testSummary';
import {
  requiredInternalOccurrences,
  thEvents,
} from '../../../../../ui/helpers/constants';

// The real filer posts to the API; a button standing for a successful
// submission is all the tab's callback needs.
jest.mock('../../../../../ui/shared/InternalIssueFiler', () => {
  const { createElement } = jest.requireActual('react');
  return {
    __esModule: true,
    default: ({ successCallback }) =>
      createElement(
        'button',
        { type: 'button', onClick: () => successCallback({ internal_id: 42 }) },
        'Submit internal issue',
      ),
  };
});

const selectedJob = {
  id: 1,
  platform: 'linux',
  job_group_name: 'Mochitest',
  job_type_name: 'test-linux1804-64/opt-mochitest-1',
  job_type_symbol: 'M-1',
};
const currentRepo = { name: 'autoland' };

const summaryJsonl = [
  '{"action":"test_start","time":0,"group":"dom/manifest.ini","test":"dom/tests/test_fail.html"}',
  '{"action":"test_end","time":10,"group":"dom/manifest.ini","test":"dom/tests/test_fail.html","status":"FAIL","expected":"PASS","message":"assertion failed"}',
].join('\n');

// The exact line buildFailureSuggestions derives from the artifact above.
const matchingSuggestion = () => ({
  search: 'TEST-UNEXPECTED-FAIL | dom/tests/test_fail.html | assertion failed',
  path_end: 'dom/tests/test_fail.html',
  bugs: { open_recent: [], all_others: [] },
});

// A line only the classic bug_suggestions API knows about.
const classicOnlySuggestion = () => ({
  search: 'PROCESS-CRASH | application crashed | dom/tests/test_fail.html',
  path_end: 'dom/tests/test_fail.html',
  bugs: { open_recent: [], all_others: [] },
});

const renderSummaryTab = (
  bugSuggestions,
  jsonl = summaryJsonl,
  repo = currentRepo,
) =>
  render(
    <MemoryRouter>
      <SummaryTab
        summary={buildTestSummary(jsonl)}
        summaryLoading={false}
        summaryError={null}
        selectedJob={selectedJob}
        jobLogUrls={[]}
        jobDetails={[]}
        addBug={() => {}}
        pinJob={() => {}}
        currentRepo={repo}
        bugSuggestions={bugSuggestions}
        bugSuggestionsLoading={false}
      />
    </MemoryRouter>,
  );

// Renders with only the props a case cares about; everything else is inert.
const renderWith = (props) =>
  render(
    <MemoryRouter>
      <SummaryTab
        selectedJob={selectedJob}
        jobLogUrls={[]}
        jobDetails={[]}
        addBug={() => {}}
        pinJob={() => {}}
        currentRepo={currentRepo}
        bugSuggestions={[]}
        bugSuggestionsLoading={false}
        {...props}
      />
    </MemoryRouter>,
  );

// Folds or unfolds the classic section. It starts folded, unless the classic
// list holds lines the summary lacks.
const toggleClassic = () =>
  fireEvent.click(
    screen.getByRole('button', { name: /Failure Summary \(classic\)/ }),
  );

describe('SummaryTab divergence with the classic failure summary', () => {
  afterEach(cleanup);

  test('stacks the classic failure summary below, open, when it has lines the summary lacks', () => {
    renderSummaryTab(
      prepareBugSuggestions([matchingSuggestion(), classicOnlySuggestion()]),
    );

    // Open by default, the heading saying what the summary above misses: a
    // reader classifying from the summary alone would never see that line.
    const toggle = screen.getByRole('button', {
      name: /Failure Summary \(classic\)/,
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveTextContent('1 line not shown above');
    expect(screen.getByText(/application crashed/)).toBeInTheDocument();
    expect(
      screen.getByText(/differs from the summary above/),
    ).toBeInTheDocument();
  });

  test('stays folded when only the summary has lines the other lacks', () => {
    // Nothing is hidden from the reader: the extra line is in the summary.
    const twoFailuresJsonl = [
      summaryJsonl,
      '{"action":"test_start","time":20,"group":"dom/manifest.ini","test":"dom/tests/test_more.html"}',
      '{"action":"test_end","time":30,"group":"dom/manifest.ini","test":"dom/tests/test_more.html","status":"FAIL","expected":"PASS","message":"also failed"}',
    ].join('\n');
    renderSummaryTab(
      prepareBugSuggestions([matchingSuggestion()]),
      twoFailuresJsonl,
    );

    const toggle = screen.getByRole('button', {
      name: /Failure Summary \(classic\)/,
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).not.toHaveTextContent('not shown above');
    // The two still differ, which the note says once the section is open.
    toggleClassic();
    expect(
      screen.getByText(/differs from the summary above/),
    ).toBeInTheDocument();
  });

  test('folds the section, without the divergence note, when they agree', () => {
    renderSummaryTab(prepareBugSuggestions([matchingSuggestion()]));

    expect(screen.getByText(/1 failed/)).toBeInTheDocument();
    // Still reachable — the classic lines are no longer shown anywhere else —
    // but folded, and with nothing to say about a divergence.
    expect(
      screen.getByRole('button', { name: /Failure Summary \(classic\)/ }),
    ).toHaveAttribute('aria-expanded', 'false');
    toggleClassic();
    expect(screen.queryByText(/differs from the summary above/)).toBeNull();
  });
});

describe('SummaryTab log viewer links', () => {
  const failingJsonl = [
    '{"action":"test_start","time":0,"group":"dom/manifest.ini","test":"dom/tests/test_fail.html"}',
    '{"action":"test_end","time":10,"group":"dom/manifest.ini","test":"dom/tests/test_fail.html","status":"FAIL","expected":"PASS","message":"assertion failed"}',
  ].join('\n');

  afterEach(cleanup);

  test('links a failure line to the log viewer by its text and time', () => {
    renderSummaryTab([], failingJsonl);

    const link = screen
      .getByTitle('Go to this line in the log viewer')
      .closest('a');
    const url = new URL(link.getAttribute('href'), 'https://treeherder.test');

    expect(url.pathname).toBe('/logviewer');
    expect(url.searchParams.get('job_id')).toBe('1');
    expect(url.searchParams.get('repo')).toBe('autoland');
    expect(url.searchParams.getAll('lineText')).toEqual([
      'dom/tests/test_fail.html',
      'assertion failed',
    ]);
    expect(url.searchParams.get('lineTime')).toBe('10');
    expect(url.searchParams.get('lineNumber')).toBeNull();
  });

  test('links the failures of any artifact, whatever produced it', () => {
    renderSummaryTab([]);

    expect(screen.getByText(/1 failed/)).toBeInTheDocument();
    expect(
      screen.getAllByTitle('Go to this line in the log viewer').length,
    ).toBeGreaterThan(0);
  });
});

describe('SummaryTab stacks', () => {
  const stack =
    'check@dom/tests/test_fail.html:12:5\nrun@dom/tests/test_fail.html:40:3\n';
  const failingJsonl = (end = {}) =>
    [
      '{"action":"test_start","time":0,"group":"dom/manifest.ini","test":"dom/tests/test_fail.html"}',
      JSON.stringify({
        action: 'test_end',
        time: 10,
        group: 'dom/manifest.ini',
        test: 'dom/tests/test_fail.html',
        status: 'FAIL',
        expected: 'PASS',
        message: 'assertion failed',
        ...end,
      }),
    ].join('\n');

  afterEach(cleanup);

  test('shows the stack of a line over it on hover', async () => {
    renderSummaryTab([], failingJsonl({ stack }));

    const line = screen.getByText(/assertion failed/);
    expect(line).toHaveClass('summary-stack-trigger');
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.mouseOver(line);
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip).toHaveTextContent('check@dom/tests/test_fail.html:12:5');
    expect(tooltip).toHaveTextContent('run@dom/tests/test_fail.html:40:3');
  });

  test('leaves a line without a stack as it was', () => {
    const { container } = renderSummaryTab([], failingJsonl());

    expect(screen.getByText(/assertion failed/)).toBeInTheDocument();
    expect(container.querySelector('.summary-stack-trigger')).toBeNull();
  });
});

describe('SummaryTab worker lines', () => {
  // What the worker writes once a task outlives its max run time: after it
  // killed the harness, so the artifact cannot have it.
  const abortSuggestion = () => ({
    search: '[taskcluster:error] Aborting task...',
    path_end: null,
    line_number: 17752,
    bugs: {
      open_recent: [
        {
          id: 2073425,
          summary: 'High freq Talos [taskcluster:error] Aborting task...',
          resolution: '',
        },
      ],
      all_others: [],
    },
  });

  const passingJsonl = [
    '{"action":"test_start","time":0,"group":"dom/manifest.ini","test":"dom/tests/test_pass.html"}',
    '{"action":"test_end","time":10,"group":"dom/manifest.ini","test":"dom/tests/test_pass.html","status":"PASS"}',
  ].join('\n');

  afterEach(cleanup);

  test('lists them after the failures, linked to their log line', () => {
    renderSummaryTab(
      prepareBugSuggestions([matchingSuggestion(), abortSuggestion()]),
    );

    // Shown once: in the summary, the classic section being folded.
    expect(screen.getAllByText(/Aborting task/)).toHaveLength(1);
    expect(screen.getByText(/High freq Talos/)).toBeInTheDocument();
    const urls = screen
      .getAllByTitle('Go to this line in the log viewer')
      .map(
        (img) =>
          new URL(
            img.closest('a').getAttribute('href'),
            'https://treeherder.test',
          ),
      );
    expect(urls).toHaveLength(2);
    expect(urls[1].searchParams.get('lineNumber')).toBe('17753');
    expect(urls[1].searchParams.get('lineText')).toBeNull();

    toggleClassic();
    expect(screen.queryByText(/differs from the summary above/)).toBeNull();
  });

  test('lists them when every test passed', () => {
    renderSummaryTab(prepareBugSuggestions([abortSuggestion()]), passingJsonl);

    expect(screen.queryByText('No failures found in the summary.')).toBeNull();
    expect(screen.getAllByText(/Aborting task/)).toHaveLength(1);
    expect(
      screen.getByRole('button', { name: /Failure Summary \(classic\)/ }),
    ).toHaveAttribute('aria-expanded', 'false');
  });

  test('adds nothing for a job with no summary artifact', () => {
    renderWith({
      summary: null,
      summaryError: null,
      bugSuggestions: prepareBugSuggestions([abortSuggestion()]),
    });

    expect(
      screen.getByText('No summary artifact for this job.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Failure Summary (classic)')).toBeNull();
    expect(screen.getAllByText(/Aborting task/)).toHaveLength(1);
  });
});

describe('SummaryTab loading and error states', () => {
  afterEach(cleanup);

  // Everything the tab shows comes from three loads. Until the last one is
  // in, a placeholder stands for all of it.
  test.each([
    ['the job', { panelLoading: true, bugSuggestions: null }],
    ['the summary artifact', { summaryLoading: true }],
    [
      'the bug suggestions',
      { bugSuggestionsLoading: true, bugSuggestions: null },
    ],
  ])('shows a placeholder while %s is loading', (name, loading) => {
    renderWith({ summary: buildTestSummary(summaryJsonl), ...loading });

    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument();
    expect(screen.queryByText('tests:', { exact: false })).toBeNull();
    expect(screen.queryByText(/assertion failed/)).toBeNull();
  });

  test('says nothing about the job before everything is loaded', () => {
    renderWith({ panelLoading: true, bugSuggestions: null });

    expect(screen.queryByText('No summary artifact for this job.')).toBeNull();
    expect(screen.queryByText('No failures found in the summary.')).toBeNull();
    expect(screen.queryByText(/No logs yet available/)).toBeNull();
  });

  test('shows the counts, the failure lines and the classic section together', () => {
    const tab = (props) => (
      <MemoryRouter>
        <SummaryTab
          selectedJob={selectedJob}
          jobLogUrls={[]}
          jobDetails={[]}
          addBug={() => {}}
          pinJob={() => {}}
          currentRepo={currentRepo}
          summary={buildTestSummary(summaryJsonl)}
          {...props}
        />
      </MemoryRouter>
    );
    const { rerender } = render(
      tab({ bugSuggestions: null, bugSuggestionsLoading: true }),
    );
    expect(screen.queryByText(/assertion failed/)).toBeNull();

    rerender(
      tab({
        bugSuggestions: prepareBugSuggestions([
          matchingSuggestion(),
          classicOnlySuggestion(),
        ]),
      }),
    );

    expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull();
    expect(screen.getByText('tests:', { exact: false })).toBeInTheDocument();
    expect(screen.getAllByText(/assertion failed/).length).toBeGreaterThan(0);
    expect(
      screen.getByRole('button', { name: /Failure Summary \(classic\)/ }),
    ).toBeInTheDocument();
  });

  test('shows every count, zeros included', () => {
    renderWith({ summary: buildTestSummary(summaryJsonl) });

    // The total sits in its own <strong>, hence the element-wise assertions.
    expect(screen.getByText('tests:', { exact: false })).toHaveTextContent(
      '1 tests: 0 passed, 1 failed, 0 skipped',
    );
    expect(screen.getByText('0 passed')).toBeInTheDocument();
    expect(screen.getByText('1 failed')).toBeInTheDocument();
    // Shown even at zero, so the row does not change shape between jobs.
    expect(screen.getByText('0 skipped')).toBeInTheDocument();
    expect(screen.queryByText(/known intermittent/)).toBeNull();
  });

  test('counts each web-platform-test once, by how it came out', () => {
    const wptJsonl = [
      '{"action":"test_start","time":0,"test":"/css/a.html"}',
      '{"action":"test_status","time":5,"test":"/css/a.html","subtest":"flaky","status":"FAIL","expected":"PASS","known_intermittent":["FAIL"]}',
      '{"action":"test_end","time":10,"test":"/css/a.html","status":"OK","known_intermittent":[]}',
      '{"action":"test_start","time":11,"test":"/css/b.html"}',
      '{"action":"test_end","time":12,"test":"/css/b.html","status":"OK"}',
      // The status this test is expected to give: no `expected` field.
      '{"action":"test_start","time":13,"test":"/css/c.html"}',
      '{"action":"test_end","time":14,"test":"/css/c.html","status":"ERROR","message":"TypeError: x is not a function"}',
    ].join('\n');
    renderWith({ summary: buildTestSummary(wptJsonl) });

    expect(screen.getByText('tests:', { exact: false })).toHaveTextContent(
      '3 tests: 2 passed, 0 failed, 0 skipped, 1 known intermittent',
    );
    expect(screen.getByText('1 known intermittent')).toBeInTheDocument();
    expect(
      screen.getByText('No failures found in the summary.'),
    ).toBeInTheDocument();
  });

  test('counts the lines that are not tests apart from the failed tests', () => {
    const jsonl = [
      '{"action":"test_start","time":0,"test":"/css/a.html"}',
      '{"action":"test_end","time":10,"test":"/css/a.html","status":"OK"}',
      '{"action":"error_line","time":11,"level":"INFO","message":"KeyError: 35"}',
      '{"action":"error_line","time":12,"level":"INFO","message":"KeyError: 61"}',
    ].join('\n');
    renderWith({ summary: buildTestSummary(jsonl) });

    expect(screen.getByText('tests:', { exact: false })).toHaveTextContent(
      '1 tests: 1 passed, 0 failed, 0 skipped, 2 other errors',
    );
    expect(screen.getByText('0 failed')).not.toHaveClass('text-danger');
    expect(
      screen.getByText('KeyError: 35', { exact: false }),
    ).toBeInTheDocument();
  });

  test('reports an empty summary once loading is done', () => {
    renderWith({ summaryLoading: false, summary: buildTestSummary('') });

    expect(
      screen.getByText('No failures found in the summary.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull();
  });

  test('reports a failed load as a line in the list, like the classic tab', () => {
    renderWith({ summaryError: 'Failed to load summary (404)' });

    expect(
      screen.getByText('Failed to load summary (404)'),
    ).toBeInTheDocument();
    // The panel keeps its shape rather than being replaced by the message,
    // and does not claim the job has no failures when it could not read them.
    expect(screen.getByRole('region', { name: 'Summary' })).toBeInTheDocument();
    expect(screen.queryByText('No failures found in the summary.')).toBeNull();
  });

  test('falls back to the classic failure summary, unfolded, when the load failed', () => {
    renderWith({
      summaryError: 'Failed to load summary (404)',
      bugSuggestions: prepareBugSuggestions([classicOnlySuggestion()]),
    });

    // The only content there is: no heading, nothing to fold.
    expect(screen.queryByText('Failure Summary (classic)')).toBeNull();
    expect(screen.getByText(/application crashed/)).toBeInTheDocument();
    // Nothing diverged — there is no summary to differ from.
    expect(screen.queryByText(/differs from the summary above/)).toBeNull();
  });

  test('shows the classic summary, unfolded, for a job with no summary artifact', () => {
    // Plenty of tasks publish bug suggestions and no summary.jsonl at all —
    // there is no summary to diverge from, and the lines must still show.
    renderWith({
      summary: null,
      summaryError: null,
      bugSuggestions: prepareBugSuggestions([classicOnlySuggestion()]),
    });

    expect(
      screen.getByText('No summary artifact for this job.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Failure Summary (classic)')).toBeNull();
    expect(screen.getByText(/application crashed/)).toBeInTheDocument();
  });

  test('renders no classic section when the load failed and the API has nothing', () => {
    renderWith({
      summaryError: 'Failed to load summary (404)',
      bugSuggestions: [],
    });

    expect(screen.queryByText('Failure Summary (classic)')).toBeNull();
  });
});

describe('SummaryTab lists behind the counts', () => {
  afterEach(cleanup);

  const listsJsonl = [
    '{"action":"test_start","time":0,"group":"a/mochitest.toml","test":"a/test_ran.html"}',
    '{"action":"test_end","time":1,"group":"a/mochitest.toml","test":"a/test_ran.html","status":"PASS"}',
    '{"action":"test_start","time":2,"group":"a/mochitest.toml","test":"a/test_off.html"}',
    '{"action":"test_end","time":3,"group":"a/mochitest.toml","test":"a/test_off.html","status":"SKIP","message":"skip-if: debug"}',
    '{"action":"test_start","time":4,"group":"b/mochitest.toml","test":"b/test_silent.html"}',
    '{"action":"test_end","time":5,"group":"b/mochitest.toml","test":"b/test_silent.html","status":"SKIP"}',
    '{"action":"test_start","time":6,"test":"/css/print.html"}',
    '{"action":"test_end","time":7,"test":"/css/print.html","status":"TIMEOUT","expected":"PASS","known_intermittent":["TIMEOUT"]}',
  ].join('\n');

  const skippedCount = () => screen.getByRole('button', { name: '2 skipped' });
  const knownIntermittentCount = () =>
    screen.getByRole('button', { name: '1 known intermittent' });

  test('leaves a count of zero as plain text', () => {
    renderWith({ summary: buildTestSummary(summaryJsonl) });

    expect(screen.getByText('0 skipped')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /skipped/ })).toBeNull();
  });

  test('lists nothing until a count is clicked', () => {
    renderWith({ summary: buildTestSummary(listsJsonl) });

    expect(skippedCount()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('a/test_off.html')).toBeNull();
  });

  test('lists the skipped tests by manifest, with the reason given', () => {
    renderWith({ summary: buildTestSummary(listsJsonl) });
    fireEvent.click(skippedCount());

    expect(skippedCount()).toHaveAttribute('aria-expanded', 'true');
    const list = screen.getByRole('region', { name: 'Skipped tests (2)' });
    expect(list).toHaveTextContent('a/mochitest.toml');
    expect(list).toHaveTextContent('a/test_off.html');
    expect(list).toHaveTextContent('skip-if: debug');
    expect(list).toHaveTextContent('b/test_silent.html');
    // A test that ran is not in it.
    expect(list).not.toHaveTextContent('a/test_ran.html');
  });

  test('lists the known intermittents with the status each gave', () => {
    renderWith({ summary: buildTestSummary(listsJsonl) });
    fireEvent.click(knownIntermittentCount());

    const list = screen.getByRole('region', {
      name: 'Known intermittent tests (1)',
    });
    expect(list).toHaveTextContent('/css/print.html');
    expect(list).toHaveTextContent('TIMEOUT (expected PASS)');
    // These tests have no manifest: no heading stands in for one.
    expect(list).not.toHaveTextContent('(no group)');
  });

  test('folds the list on a second click', () => {
    renderWith({ summary: buildTestSummary(listsJsonl) });
    fireEvent.click(skippedCount());
    fireEvent.click(skippedCount());

    expect(skippedCount()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('a/test_off.html')).toBeNull();
  });

  test('shows one list at a time', () => {
    renderWith({ summary: buildTestSummary(listsJsonl) });
    fireEvent.click(skippedCount());
    fireEvent.click(knownIntermittentCount());

    expect(skippedCount()).toHaveAttribute('aria-expanded', 'false');
    expect(knownIntermittentCount()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByText('a/test_off.html')).toBeNull();
    expect(screen.getByText('/css/print.html')).toBeInTheDocument();
  });

  test('starts folded again on another job', () => {
    const tab = (job) => (
      <MemoryRouter>
        <SummaryTab
          summary={buildTestSummary(listsJsonl)}
          selectedJob={job}
          jobLogUrls={[]}
          jobDetails={[]}
          addBug={() => {}}
          pinJob={() => {}}
          currentRepo={currentRepo}
          bugSuggestions={[]}
          bugSuggestionsLoading={false}
        />
      </MemoryRouter>
    );
    const { rerender } = render(tab(selectedJob));
    fireEvent.click(skippedCount());
    rerender(tab({ ...selectedJob, id: 2 }));

    expect(skippedCount()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('a/test_off.html')).toBeNull();
  });
});

describe('SummaryTab new failure lines in the classic section', () => {
  afterEach(cleanup);

  // Every case here needs a line the summary artifact does not have, for the
  // classic section to be stacked below; holding it, the section starts open.
  const divergingWith = (overrides) =>
    prepareBugSuggestions([
      matchingSuggestion(),
      { ...classicOnlySuggestion(), ...overrides },
    ]);

  test('flags the first new failure and counts them all', () => {
    renderSummaryTab(divergingWith({ failure_new_in_rev: true }));

    expect(
      screen.getByText(/1 new failure line\(s\)\. First one is flagged/),
    ).toBeInTheDocument();
    expect(screen.getByText('NEW')).toBeInTheDocument();
  });

  test('renders no banner when no line is new', () => {
    renderSummaryTab(divergingWith({}));

    expect(screen.queryByText(/new failure line/)).toBeNull();
    expect(screen.queryByText('NEW')).toBeNull();
  });

  test('counts a never-seen line on try only', () => {
    renderSummaryTab(divergingWith({ counter: 0 }));
    expect(screen.queryByText('NEW')).toBeNull();
    cleanup();

    renderSummaryTab(divergingWith({ counter: 0 }), summaryJsonl, {
      name: 'try',
    });
    expect(screen.getByText('NEW')).toBeInTheDocument();
  });

  test('flags a line both summaries have in each of them', () => {
    renderSummaryTab(
      prepareBugSuggestions([
        { ...matchingSuggestion(), failure_new_in_rev: true },
      ]),
    );

    // The summary list flags it while the classic section is folded...
    expect(screen.getAllByText('NEW')).toHaveLength(1);

    // ...and the classic section flags its own copy once opened.
    toggleClassic();
    expect(screen.getAllByText('NEW')).toHaveLength(2);
    expect(screen.getAllByText(/1 new failure line\(s\)/)).toHaveLength(2);
  });
});

describe('SummaryTab new failure lines in the summary', () => {
  afterEach(cleanup);

  test('flags the first new failure without opening the classic section', () => {
    renderSummaryTab(
      prepareBugSuggestions([
        { ...matchingSuggestion(), failure_new_in_rev: true },
      ]),
    );

    expect(
      screen.getByRole('button', { name: /Failure Summary \(classic\)/ }),
    ).toHaveAttribute('aria-expanded', 'false');
    expect(
      screen.getByText(/1 new failure line\(s\)\. First one is flagged/),
    ).toBeInTheDocument();
    expect(screen.getByText('NEW')).toBeInTheDocument();
  });

  test('leaves a line unflagged when only a classic line is new', () => {
    // The new line is another message of the same test: the backend said
    // nothing about the summary's own line.
    renderSummaryTab(
      prepareBugSuggestions([
        matchingSuggestion(),
        { ...classicOnlySuggestion(), failure_new_in_rev: true },
      ]),
    );

    // Fold the classic section, open since it holds a line the summary lacks,
    // to look at the summary's own flags.
    toggleClassic();
    expect(screen.queryByText(/new failure line/)).toBeNull();
    expect(screen.queryByText('NEW')).toBeNull();
  });

  test('counts a never-seen line on try only', () => {
    const neverSeen = () =>
      prepareBugSuggestions([{ ...matchingSuggestion(), counter: 0 }]);

    renderSummaryTab(neverSeen());
    expect(screen.queryByText('NEW')).toBeNull();
    cleanup();

    renderSummaryTab(neverSeen(), summaryJsonl, { name: 'try' });
    expect(screen.getByText('NEW')).toBeInTheDocument();
  });
});

describe('SummaryTab bug suggestions for its own lines', () => {
  afterEach(cleanup);

  // What /line_bug_suggestions/ returned for the artifact's line, when the
  // log was too big to parse and /bug_suggestions/ returned nothing.
  const lineBugSuggestions = (overrides = {}) =>
    new Map([
      [
        matchingSuggestion().search,
        {
          ...matchingSuggestion(),
          bugs: {
            open_recent: [
              {
                id: 1234,
                internal_id: 5,
                summary:
                  'Intermittent dom/tests/test_fail.html | assertion failed',
                resolution: '',
              },
            ],
            all_others: [],
          },
          line_number: null,
          counter: 3,
          failure_new_in_rev: false,
          ...overrides,
        },
      ],
    ]);

  test('lists the bugs found for a line the log parser never saw', () => {
    renderWith({
      summary: buildTestSummary(summaryJsonl),
      logParseStatus: 'skipped-size',
      jobLogUrls: [
        { id: 1, name: 'live_backing_log', parse_status: 'skipped-size' },
      ],
      lineBugSuggestions: lineBugSuggestions(),
    });

    expect(
      screen.getByText(
        'Log parsing was skipped since the log exceeds the size limit.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByTestId('bug-list-item')).toHaveTextContent('1234');
    expect(screen.queryByText('NEW')).toBeNull();
  });

  test('flags a never-seen line on try', () => {
    renderWith({
      summary: buildTestSummary(summaryJsonl),
      currentRepo: { name: 'try' },
      lineBugSuggestions: lineBugSuggestions({ counter: 0 }),
    });

    expect(screen.getByText('NEW')).toBeInTheDocument();
  });
});

describe('SummaryTab classic section folding', () => {
  afterEach(cleanup);

  test('is folded by default when the summary holds every classic line', () => {
    renderSummaryTab(prepareBugSuggestions([matchingSuggestion()]));

    const toggle = screen.getByRole('button', {
      name: /Failure Summary \(classic\)/,
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).not.toHaveTextContent('not shown above');
    expect(
      document.getElementById('classic-failure-summary'),
    ).toBeEmptyDOMElement();
  });

  test('counts the classic lines the summary lacks in the heading', () => {
    renderSummaryTab(
      prepareBugSuggestions([
        matchingSuggestion(),
        classicOnlySuggestion(),
        {
          ...classicOnlySuggestion(),
          search:
            'TEST-UNEXPECTED-TIMEOUT | dom/tests/test_fail.html | Test timed out',
        },
      ]),
    );

    expect(
      screen.getByRole('button', { name: /Failure Summary \(classic\)/ }),
    ).toHaveTextContent('2 lines not shown above');
  });

  test('has no heading to fold when the summary artifact found no failures', () => {
    // An artifact with a passing test only (`expected` is written for
    // unexpected results only): nothing for the summary to list, so the
    // classic summary is the only content and is shown as is.
    const passingJsonl = [
      '{"action":"test_start","time":0,"group":"dom/manifest.ini","test":"dom/tests/test_pass.html"}',
      '{"action":"test_end","time":10,"group":"dom/manifest.ini","test":"dom/tests/test_pass.html","status":"PASS"}',
    ].join('\n');

    renderSummaryTab(
      prepareBugSuggestions([classicOnlySuggestion()]),
      passingJsonl,
    );

    expect(screen.queryByText('Failure Summary (classic)')).toBeNull();
    expect(screen.getByText(/application crashed/)).toBeInTheDocument();
    // Nor a border or a divergence note: the two summaries do differ, but
    // there is nothing above for the lines to be set apart from.
    expect(
      screen.getByText(/application crashed/).closest('.border-top'),
    ).toBeNull();
    expect(screen.queryByText(/differs from the summary above/)).toBeNull();
  });

  test('drops the heading once the loaded artifact lists no failures', () => {
    const tab = (props) => (
      <MemoryRouter>
        <SummaryTab
          selectedJob={selectedJob}
          jobDetails={[]}
          pinJob={() => {}}
          currentRepo={currentRepo}
          bugSuggestions={prepareBugSuggestions([classicOnlySuggestion()])}
          {...props}
        />
      </MemoryRouter>
    );

    // Not shown while the artifact is still loading...
    const { rerender } = render(tab({ summaryLoading: true }));
    expect(
      screen.queryByRole('button', { name: /Failure Summary \(classic\)/ }),
    ).toBeNull();
    expect(screen.queryByText(/application crashed/)).toBeNull();

    // ...then the only content there is.
    rerender(tab({ summary: buildTestSummary('') }));
    expect(screen.queryByText('Failure Summary (classic)')).toBeNull();
    expect(screen.getByText(/application crashed/)).toBeInTheDocument();
  });

  test('renders no classic section before the bug suggestions arrive', () => {
    renderWith({
      summary: buildTestSummary(summaryJsonl),
      bugSuggestions: undefined,
    });

    expect(screen.getByText(/assertion failed/)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Failure Summary \(classic\)/ }),
    ).not.toBeInTheDocument();
  });

  test('folds and unfolds on click', () => {
    renderSummaryTab(
      prepareBugSuggestions([matchingSuggestion(), classicOnlySuggestion()]),
    );

    // Open at first: the classic line is one the summary lacks.
    expect(screen.getByText(/application crashed/)).toBeInTheDocument();

    toggleClassic();
    expect(screen.queryByText(/application crashed/)).toBeNull();

    toggleClassic();
    expect(screen.getByText(/application crashed/)).toBeInTheDocument();
  });
});

// Behaviour the Summary tab took over when the separate Failure Summary tab
// was removed.
describe('SummaryTab log parsing states', () => {
  afterEach(cleanup);

  const completedJob = { ...selectedJob, state: 'completed', result: 'busted' };

  test('says parsing is in progress and links the raw log', () => {
    renderWith({
      jobLogUrls: [
        {
          id: 7,
          name: 'live_backing_log',
          parse_status: 'pending',
          url: 'https://example.com/live_backing.log',
        },
      ],
    });

    expect(screen.getByText(/Log parsing in progress/)).toBeInTheDocument();
    expect(screen.getByText('The raw log')).toHaveAttribute(
      'href',
      'https://example.com/live_backing.log',
    );
  });

  test('reports a failed parse', () => {
    renderWith({
      logParseStatus: 'failed',
      jobLogUrls: [
        { id: 7, name: 'live_backing_log', parse_status: 'failed', url: 'u' },
      ],
    });

    expect(screen.getByText(/Log parsing failed\./)).toBeInTheDocument();
  });

  test('reports a parse skipped for size', () => {
    renderWith({
      logParseStatus: 'skipped-size',
      jobLogUrls: [
        {
          id: 7,
          name: 'live_backing_log',
          parse_status: 'skipped-size',
          url: 'u',
        },
      ],
    });

    expect(screen.getByText(/exceeds the size limit/)).toBeInTheDocument();
  });

  test('names the job state when it has no logs yet', () => {
    renderWith({ selectedJob: completedJob, jobLogUrls: [] });

    expect(
      screen.getByText('No logs yet available for this busted job.'),
    ).toBeInTheDocument();
  });

  test('says nothing once the log is parsed', () => {
    renderWith({
      logParseStatus: 'parsed',
      jobLogUrls: [
        { id: 7, name: 'live_backing_log', parse_status: 'parsed', url: 'u' },
      ],
    });

    expect(screen.queryByText(/Log parsing/)).toBeNull();
    expect(screen.queryByText(/No logs yet available/)).toBeNull();
  });
});

describe('SummaryTab internal issue escalation', () => {
  beforeEach(() => {
    // Escalating opens the bug filer, which looks up a Bugzilla component.
    window.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve([{ product: 'Core', component: 'DOM' }]),
    });
  });

  afterEach(() => {
    cleanup();
    delete window.fetch;
  });

  // An internal bug one occurrence short of the threshold: classifying it
  // once more should escalate it to a real Bugzilla bug.
  const internalBugSuggestions = (occurrences) => [
    {
      search: 'TEST-UNEXPECTED-FAIL | dom/tests/test_fail.html | boom',
      path_end: 'dom/tests/test_fail.html',
      // The bug filer opens on escalation and reads these.
      search_terms: ['test_fail.html', 'boom'],
      bugs: {
        open_recent: [{ id: null, internal_id: 42, occurrences }],
        all_others: [],
      },
    },
  ];

  test('files a bug once the internal issue reached its occurrences', () => {
    const pinJob = jest.fn();
    renderWith({
      pinJob,
      bugSuggestions: internalBugSuggestions(requiredInternalOccurrences - 1),
    });

    fireEvent(
      window,
      new CustomEvent(thEvents.internalIssueClassification, {
        detail: { internalBugId: 42 },
      }),
    );

    // fileBug pins the job before opening the filer.
    expect(pinJob).toHaveBeenCalledWith(selectedJob);
  });

  test('does nothing for an internal issue seen too few times', () => {
    const pinJob = jest.fn();
    renderWith({ pinJob, bugSuggestions: internalBugSuggestions(0) });

    fireEvent(
      window,
      new CustomEvent(thEvents.internalIssueClassification, {
        detail: { internalBugId: 42 },
      }),
    );

    expect(pinJob).not.toHaveBeenCalled();
  });

  test('drops its listener on unmount', () => {
    const removeSpy = jest.spyOn(window, 'removeEventListener');
    const addSpy = jest.spyOn(window, 'addEventListener');

    const { unmount } = renderWith({});
    const eventType = thEvents.internalIssueClassification;
    const added = addSpy.mock.calls.find(([type]) => type === eventType)[1];

    unmount();

    const removed = removeSpy.mock.calls.find(([type]) => type === eventType);
    expect(removed).toBeDefined();
    expect(removed[1]).toBe(added);

    addSpy.mockRestore();
    removeSpy.mockRestore();
  });
});

describe('SummaryTab filing from the classic section', () => {
  beforeEach(() => {
    // The bug filer looks up a Bugzilla component when it opens.
    window.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve([{ product: 'Core', component: 'DOM' }]),
    });
  });

  afterEach(() => {
    cleanup();
    delete window.fetch;
  });

  // A classic line with an internal issue one occurrence short of becoming a
  // Bugzilla bug. With no summary artifact, the classic section is all there is.
  const classicSuggestions = () => [
    {
      search: 'TEST-UNEXPECTED-FAIL | dom/tests/test_fail.html | boom',
      path_end: 'dom/tests/test_fail.html',
      search_terms: ['test_fail.html', 'boom'],
      bugs: {
        open_recent: [
          {
            id: null,
            internal_id: 42,
            occurrences: requiredInternalOccurrences - 1,
          },
        ],
        all_others: [],
      },
    },
  ];

  // Lets the bug filer that just opened finish its component lookup.
  const settleBugFiler = async () => {
    await waitFor(() => expect(window.fetch).toHaveBeenCalled());
    await act(async () => {});
  };

  test('pins the job when filing a bug for a classic line', async () => {
    const pinJob = jest.fn();
    renderWith({ pinJob, bugSuggestions: classicSuggestions() });

    fireEvent.click(screen.getByTitle('File a bug for this failure'));

    expect(pinJob).toHaveBeenCalledWith(selectedJob);
    await settleBugFiler();
  });

  test('classifies with the internal issue filed for a classic line, escalating it when due', async () => {
    const pinJob = jest.fn();
    const addBug = jest.fn().mockResolvedValue();
    const onSaveClassification = jest.fn();
    window.addEventListener(thEvents.saveClassification, onSaveClassification);
    renderWith({ pinJob, addBug, bugSuggestions: classicSuggestions() });

    fireEvent.click(
      screen.getByTitle('File an internal issue for this failure'),
    );
    expect(pinJob).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole('button', { name: 'Submit internal issue' }),
    );

    // The new occurrence reaches the threshold: the bug filer opens, which
    // pins the job a second time.
    await waitFor(() => expect(pinJob).toHaveBeenCalledTimes(2));
    expect(addBug).toHaveBeenCalledWith({ internal_id: 42, newBug: 'i42' });
    expect(onSaveClassification).toHaveBeenCalledTimes(1);
    await settleBugFiler();

    window.removeEventListener(
      thEvents.saveClassification,
      onSaveClassification,
    );
  });

  test('keeps an open filer, and what was typed in it, while the summary loads again', () => {
    const tab = (props) => (
      <MemoryRouter>
        <SummaryTab
          selectedJob={selectedJob}
          jobLogUrls={[]}
          jobDetails={[]}
          addBug={() => {}}
          pinJob={() => {}}
          currentRepo={currentRepo}
          bugSuggestions={classicSuggestions()}
          {...props}
        />
      </MemoryRouter>
    );
    const { rerender } = render(tab());
    fireEvent.click(
      screen.getByTitle('File an internal issue for this failure'),
    );
    const filer = screen.getByRole('button', { name: 'Submit internal issue' });

    // The job went from running to completed: its summary is fetched again.
    rerender(tab({ summaryLoading: true }));

    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument();
    // The same node, not a filer mounted anew with empty fields.
    expect(screen.getByRole('button', { name: 'Submit internal issue' })).toBe(
      filer,
    );

    rerender(tab());

    expect(screen.getByRole('button', { name: 'Submit internal issue' })).toBe(
      filer,
    );
  });
});

describe('SummaryTab tests the harness never finished', () => {
  afterEach(cleanup);

  // A suite that never ends: the harness stopped while running one test, and
  // before the retry it owed another.
  const cutJsonl = [
    '{"action":"suite_start","time":0,"name":"xpcshell"}',
    '{"action":"test_start","time":1,"group":"a/xpcshell.toml","test":"a/test_ran.js"}',
    '{"action":"test_end","time":2,"group":"a/xpcshell.toml","test":"a/test_ran.js","status":"PASS"}',
    '{"action":"test_start","time":3,"group":"a/xpcshell.toml","test":"a/test_retry.js"}',
    '{"action":"test_end","time":4,"group":"a/xpcshell.toml","test":"a/test_retry.js","status":"FAIL","message":"Test failed or timed out, will retry","will_retry":true}',
    '{"action":"test_start","time":5,"group":"a/xpcshell.toml","test":"a/test_running.js"}',
  ].join('\n');

  const workerLine = (search, lineNumber) => ({
    search,
    path_end: null,
    line_number: lineNumber,
    bugs: { open_recent: [], all_others: [] },
  });

  const notFinishedCount = () =>
    screen.getByRole('button', { name: '2 not finished' });

  test('counts them apart from the passed and the failed tests', () => {
    renderWith({ summary: buildTestSummary(cutJsonl) });

    expect(screen.getByText('1 passed')).toBeInTheDocument();
    expect(screen.getByText('0 failed')).toBeInTheDocument();
    expect(notFinishedCount()).toHaveAttribute('aria-expanded', 'false');
  });

  test('shows no such count for a run that finished', () => {
    renderWith({ summary: buildTestSummary(summaryJsonl) });

    expect(screen.queryByText(/not finished/)).toBeNull();
  });

  test('lists them with what the harness still owed each', () => {
    renderWith({ summary: buildTestSummary(cutJsonl) });
    fireEvent.click(notFinishedCount());

    const list = screen.getByRole('region', { name: 'Tests not finished (2)' });
    expect(list).toHaveTextContent(
      'a/test_retry.js — awaiting retry after FAIL',
    );
    expect(list).toHaveTextContent(
      'a/test_running.js — running when the harness stopped',
    );
    expect(list).not.toHaveTextContent('a/test_ran.js');
  });

  test('shows only the lines of the worker for a task it aborted', () => {
    renderSummaryTab(
      prepareBugSuggestions([
        workerLine('[taskcluster:error] Aborting task...', 43388),
        workerLine(
          '[taskcluster:error] task aborted - max run time exceeded',
          43432,
        ),
      ]),
      cutJsonl,
    );

    expect(screen.queryByText(/Test started but never finished/)).toBeNull();
    expect(screen.queryByText(/will retry/)).toBeNull();
    expect(screen.getAllByText(/Aborting task/)).toHaveLength(1);
    expect(screen.getAllByText(/max run time exceeded/)).toHaveLength(1);
    expect(
      screen.getAllByTitle('Go to this line in the log viewer'),
    ).toHaveLength(2);
  });

  test('says the harness stopped when the summary has no line for it', () => {
    renderWith({ summary: buildTestSummary(cutJsonl) });

    expect(
      screen.getByText(
        'No failures found in the summary: the harness stopped before the run finished.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('No failures found in the summary.')).toBeNull();
  });
});

describe('SummaryTab long tests folded', () => {
  afterEach(cleanup);

  const longTest = '/wpt/long.html';
  // A web-platform-test whose subtests each fail with a line of their own.
  const subtestsJsonl = (count) =>
    [
      { action: 'test_start', time: 0, test: longTest },
      ...Array.from({ length: count }, (_, index) => ({
        action: 'test_status',
        time: index + 1,
        test: longTest,
        subtest: `subtest ${index + 1}`,
        status: 'FAIL',
        expected: 'PASS',
        message: `reason ${index + 1}`,
      })),
      { action: 'test_end', time: count + 1, test: longTest, status: 'OK' },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n');
  const lineOf = (number) =>
    `TEST-UNEXPECTED-FAIL | ${longTest} | subtest ${number} - reason ${number}`;
  const shownLine = (number) =>
    screen.queryByText(new RegExp(`reason ${number}$`));
  const foldToggle = () =>
    screen.getByRole('button', { name: '5 more lines for this test' });

  test('shows the first three lines of a test and folds the rest', () => {
    renderWith({ summary: buildTestSummary(subtestsJsonl(8)) });

    [1, 2, 3].forEach((number) =>
      expect(shownLine(number)).toBeInTheDocument(),
    );
    [4, 5, 6, 7, 8].forEach((number) => expect(shownLine(number)).toBeNull());
    expect(foldToggle()).toHaveAttribute('aria-expanded', 'false');
  });

  test('shows the folded lines on a click', () => {
    renderWith({ summary: buildTestSummary(subtestsJsonl(8)) });
    fireEvent.click(foldToggle());

    expect(foldToggle()).toHaveAttribute('aria-expanded', 'true');
    [4, 5, 6, 7, 8].forEach((number) =>
      expect(shownLine(number)).toBeInTheDocument(),
    );
    // Under the toggle that shows them.
    const folded = document.getElementById(
      foldToggle().getAttribute('aria-controls'),
    );
    expect(folded).toContainElement(shownLine(4));
    expect(folded).not.toContainElement(shownLine(3));
  });

  test('folds them again on a second click', () => {
    renderWith({ summary: buildTestSummary(subtestsJsonl(8)) });
    fireEvent.click(foldToggle());
    fireEvent.click(foldToggle());

    expect(foldToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(shownLine(4)).toBeNull();
    expect(shownLine(3)).toBeInTheDocument();
  });

  test('shows a test whole when a fold would hide a single line', () => {
    renderWith({ summary: buildTestSummary(subtestsJsonl(4)) });

    [1, 2, 3, 4].forEach((number) =>
      expect(shownLine(number)).toBeInTheDocument(),
    );
    expect(
      screen.queryByRole('button', { name: /more lines for this test/ }),
    ).toBeNull();
  });

  describe('with a line flagged new past the first three', () => {
    const newLineToggle = () =>
      screen.getByRole('button', { name: '4 more lines for this test' });
    const renderWithNewLine = () =>
      renderWith({
        summary: buildTestSummary(subtestsJsonl(10)),
        bugSuggestions: prepareBugSuggestions([
          {
            search: lineOf(6),
            path_end: longTest,
            failure_new_in_rev: true,
            bugs: { open_recent: [], all_others: [] },
          },
        ]),
      });

    test('shows the test down to that line and starts folded', () => {
      renderWithNewLine();

      expect(newLineToggle()).toHaveAttribute('aria-expanded', 'false');
      [1, 2, 3, 4, 5, 6].forEach((number) =>
        expect(shownLine(number)).toBeInTheDocument(),
      );
      expect(screen.getByText('NEW')).toBeInTheDocument();
      [7, 8, 9, 10].forEach((number) => expect(shownLine(number)).toBeNull());
    });

    test('keeps that line out of the fold once open', () => {
      renderWithNewLine();
      fireEvent.click(newLineToggle());

      const folded = document.getElementById(
        newLineToggle().getAttribute('aria-controls'),
      );
      expect(folded).toContainElement(shownLine(7));
      expect(folded).not.toContainElement(shownLine(6));
    });

    test('shows that line before the fold', () => {
      renderWithNewLine();

      const newLine = shownLine(6);
      expect(
        newLine.compareDocumentPosition(newLineToggle()) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });
  });

  describe('with a long error of the harness', () => {
    const traceback = [
      'Traceback (most recent call last):',
      ...Array.from(
        { length: 8 },
        (_, index) => `  File "run.py", line ${index}`,
      ),
      'PermissionError: [WinError 5] Access is denied',
    ];
    const errorToggle = () =>
      screen.getByRole('button', { name: '8 more lines for this error' });
    const renderWithError = () =>
      renderWith({
        summary: buildTestSummary(
          JSON.stringify({
            action: 'log',
            time: 1,
            level: 'ERROR',
            message: traceback.join('\n'),
          }),
        ),
      });

    test('shows its first line and its exception, and folds the frames', () => {
      renderWithError();

      expect(
        screen.getByText('Traceback (most recent call last):'),
      ).toBeInTheDocument();
      expect(
        screen.getByText(/PermissionError: \[WinError 5\] Access is denied/),
      ).toBeInTheDocument();
      expect(screen.queryByText(/File "run.py", line 3/)).toBeNull();
      expect(errorToggle()).toHaveAttribute('aria-expanded', 'false');
    });

    test('shows the frames on a click', () => {
      renderWithError();
      fireEvent.click(errorToggle());

      const folded = document.getElementById(
        errorToggle().getAttribute('aria-controls'),
      );
      expect(folded).toContainElement(
        screen.getByText(/File "run.py", line 3/),
      );
      expect(folded).not.toContainElement(
        screen.getByText(/PermissionError: \[WinError 5\] Access is denied/),
      );
    });
  });

  test('files a bug from a line that was folded', () => {
    const pinJob = jest.fn();
    renderWith({ summary: buildTestSummary(subtestsJsonl(8)), pinJob });
    fireEvent.click(foldToggle());

    const foldedLine = shownLine(8).closest('li');
    fireEvent.click(
      foldedLine.querySelector(
        'button[title="File an internal issue for this failure"]',
      ),
    );

    expect(pinJob).toHaveBeenCalledWith(selectedJob);
    expect(
      screen.getByRole('button', { name: 'Submit internal issue' }),
    ).toBeInTheDocument();
  });

  test('starts folded again on another job', () => {
    const tab = (job) => (
      <MemoryRouter>
        <SummaryTab
          summary={buildTestSummary(subtestsJsonl(8))}
          selectedJob={job}
          jobLogUrls={[]}
          jobDetails={[]}
          addBug={() => {}}
          pinJob={() => {}}
          currentRepo={currentRepo}
          bugSuggestions={[]}
          bugSuggestionsLoading={false}
        />
      </MemoryRouter>
    );
    const { rerender } = render(tab(selectedJob));
    fireEvent.click(foldToggle());
    rerender(tab({ ...selectedJob, id: 2 }));

    expect(foldToggle()).toHaveAttribute('aria-expanded', 'false');
    expect(shownLine(4)).toBeNull();
  });
});
