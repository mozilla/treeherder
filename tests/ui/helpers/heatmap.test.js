import {
  buildHeatmapRows,
  getCellDisplay,
  getFailureChips,
  getHeatmapColumn,
  parsePushIds,
  togglePushId,
} from '../../../ui/helpers/heatmap';

const job = (overrides = {}) => ({
  platform: 'linux2404-64',
  job_type_name: 'test-linux2404-64/opt-mochitest-plain-1',
  job_group_symbol: 'M',
  job_type_symbol: '1',
  result: 'success',
  state: 'completed',
  resultStatus: 'success',
  failure_classification_id: 1,
  ...overrides,
});

const failed = (overrides = {}) =>
  job({ result: 'testfailed', resultStatus: 'testfailed', ...overrides });

const platform = (jobs, name = 'Linux 24.04', option = 'opt') => ({
  name,
  option,
  groups: [{ jobs }],
});

describe('getHeatmapColumn', () => {
  test.each([
    ['first segment of the group symbol', { job_group_symbol: 'M-swr' }, 'M'],
    ['plain group symbol', { job_group_symbol: 'X' }, 'X'],
    ['SpiderMonkey', { job_group_symbol: 'SM' }, 'SM'],
    [
      'ungrouped build',
      {
        job_group_symbol: '?',
        job_type_symbol: 'B',
        job_type_name: 'build-linux64/opt',
      },
      'B',
    ],
    [
      'grouped build (PGO)',
      { job_group_symbol: 'Bpgo', job_type_name: 'build-linux64-shippable/opt' },
      'B',
    ],
    [
      'lint platform',
      { platform: 'lint', job_group_symbol: 'js', job_type_name: 'x' },
      'Lint',
    ],
    [
      'mozlint job off the lint platform',
      {
        job_group_symbol: 'js',
        job_type_name: 'source-test-mozlint-eslint',
      },
      'Lint',
    ],
    ['Talos', { job_group_symbol: 'T' }, 'Perf'],
    ['Browsertime subgroup', { job_group_symbol: 'Btime-fenix' }, 'Perf'],
    [
      'Browsertime build-named job stays Perf',
      { job_group_symbol: 'Btime', job_type_name: 'build-something' },
      'Perf',
    ],
    ['GTest', { job_group_symbol: 'GTest-1proc' }, 'Oth'],
    [
      'ungrouped decision task',
      { job_group_symbol: '?', job_type_symbol: 'D', job_type_name: 'Gecko' },
      'Oth',
    ],
  ])('%s', (_, overrides, expected) => {
    expect(getHeatmapColumn(job(overrides))).toBe(expected);
  });
});

describe('buildHeatmapRows', () => {
  test('counts results per column', () => {
    const rows = buildHeatmapRows([
      platform([
        failed(),
        failed({ failure_classification_id: 4 }),
        job({ state: 'running', resultStatus: 'running', result: 'unknown' }),
        job({ result: 'usercancel', resultStatus: 'usercancel' }),
        job(),
        job({ job_group_symbol: 'W' }),
      ]),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0].allPassed).toBe(false);
    const { M, W } = rows[0].cells;
    expect(M).toMatchObject({
      unclassified: 1,
      classified: 1,
      running: 1,
      canceled: 1,
      passed: 1,
    });
    expect(M.failedJobs).toHaveLength(2);
    expect(W.passed).toBe(1);
  });

  test('unclassified exceptions count as unclassified and get a dot', () => {
    const [row] = buildHeatmapRows([
      platform([job({ result: 'exception', resultStatus: 'exception' })]),
    ]);

    expect(row.cells.M).toMatchObject({ unclassified: 1, exception: 1 });
  });

  test('skips retried, superseded and runnable jobs', () => {
    const rows = buildHeatmapRows([
      platform([
        job({ result: 'retry', resultStatus: 'retry' }),
        job({ result: 'superseded', resultStatus: 'superseded' }),
        job({ state: 'runnable', resultStatus: 'runnable' }),
      ]),
    ]);

    expect(rows).toEqual([]);
  });

  test('applies the filter model', () => {
    const filterModel = { showJob: (j) => j.job_group_symbol !== 'M' };
    const [row] = buildHeatmapRows(
      [platform([failed(), job({ job_group_symbol: 'W' })])],
      filterModel,
    );

    expect(Object.keys(row.cells)).toEqual(['W']);
    expect(row.allPassed).toBe(true);
  });
});

describe('getCellDisplay', () => {
  const counts = (overrides) => ({
    unclassified: 0,
    classified: 0,
    running: 0,
    canceled: 0,
    exception: 0,
    passed: 0,
    ...overrides,
  });

  test('empty when nothing ran', () => {
    expect(getCellDisplay(undefined).kind).toBe('empty');
  });

  test('unclassified wins over everything else', () => {
    expect(
      getCellDisplay(counts({ unclassified: 2, classified: 3, passed: 4 })),
    ).toMatchObject({ kind: 'unclassified', label: '2', alsoClassified: 3 });
  });

  test('classified only', () => {
    expect(getCellDisplay(counts({ classified: 3 }))).toMatchObject({
      kind: 'classified',
      label: '3',
      alsoClassified: 0,
    });
  });

  test('running', () => {
    expect(getCellDisplay(counts({ running: 5, passed: 1 }))).toMatchObject({
      kind: 'running',
      label: '+5',
    });
  });

  test('passed with a canceled dot', () => {
    expect(getCellDisplay(counts({ passed: 2, canceled: 1 }))).toMatchObject({
      kind: 'passed',
      label: '✓',
      dots: ['canceled'],
      description: '1 canceled, 2 passed',
    });
  });

  test('only canceled jobs', () => {
    expect(getCellDisplay(counts({ canceled: 1 }))).toMatchObject({
      kind: 'dot-only',
      label: '',
      dots: ['canceled'],
    });
  });
});

describe('getFailureChips', () => {
  test('one chip per job, unclassified ones first', () => {
    const jobs = [
      failed({ job_type_symbol: 'bc1', failure_classification_id: 4 }),
      failed({ job_type_symbol: 'bc1' }),
      failed({
        job_group_symbol: '?',
        job_type_symbol: 'B',
        failure_classification_id: 4,
      }),
    ];

    expect(getFailureChips(jobs)).toEqual([
      { job: jobs[1], symbol: 'M bc1', unclassified: true },
      { job: jobs[0], symbol: 'M bc1', unclassified: false },
      { job: jobs[2], symbol: 'B', unclassified: false },
    ]);
  });
});

describe('push id params', () => {
  test('parse and toggle without substring matches', () => {
    expect(parsePushIds('1234,99').has('123')).toBe(false);
    expect(togglePushId('1234', 123, true)).toBe('1234,123');
    expect(togglePushId('123', 123, false)).toBeNull();
    expect(togglePushId(null, 5, true)).toBe('5');
  });
});
