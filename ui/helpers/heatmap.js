import { thFailureResults } from './constants';
import { isClassified } from './job';

export const heatmapColumns = [
  { key: 'B', title: 'Builds' },
  { key: 'M', title: 'Mochitest' },
  { key: 'W', title: 'Web platform tests' },
  { key: 'R', title: 'Reftest' },
  { key: 'X', title: 'xpcshell' },
  { key: 'Mn', title: 'Marionette' },
  { key: 'SM', title: 'SpiderMonkey' },
  { key: 'Perf', title: 'Performance (Talos, Browsertime, perftest)' },
  { key: 'Lint', title: 'Linting' },
  { key: 'Oth', title: 'Other (GTest, test-verify, telemetry, ...)' },
];

const perfGroups = new Set(['Btime', 'T', 'perftest']);
const symbolColumns = new Set(['M', 'W', 'R', 'X', 'Mn', 'SM']);
const hiddenResults = new Set(['retry', 'superseded']);

/**
 * The heatmap column a job is counted in.  Most columns use the first
 * segment of the group symbol (M-swr -> M); builds, lint and performance
 * jobs are spread over many symbols, so they are matched by rule.
 */
export const getHeatmapColumn = (job) => {
  const {
    platform,
    job_type_name: jobTypeName = '',
    job_group_symbol: groupSymbol,
    job_type_symbol: jobTypeSymbol = '',
  } = job;

  if (platform === 'lint' || jobTypeName.startsWith('source-test-mozlint')) {
    return 'Lint';
  }
  const symbol =
    groupSymbol && groupSymbol !== '?' ? groupSymbol : jobTypeSymbol;
  const firstSegment = symbol.split('-')[0];

  if (perfGroups.has(firstSegment)) {
    return 'Perf';
  }
  if (jobTypeName.startsWith('build-')) {
    return 'B';
  }
  if (symbolColumns.has(firstSegment)) {
    return firstSegment;
  }
  return 'Oth';
};

const emptyCounts = () => ({
  unclassified: 0,
  classified: 0,
  running: 0,
  canceled: 0,
  exception: 0,
  passed: 0,
  failedJobs: [],
});

const addJob = (counts, job) => {
  const { resultStatus } = job;

  if (resultStatus === 'pending' || resultStatus === 'running') {
    counts.running++;
  } else if (thFailureResults.includes(resultStatus)) {
    // Exceptions count as failures too, matching the "N unclassified" count.
    if (isClassified(job)) {
      counts.classified++;
    } else {
      counts.unclassified++;
    }
    if (resultStatus === 'exception') {
      counts.exception++;
    }
    counts.failedJobs.push(job);
  } else if (resultStatus === 'usercancel') {
    counts.canceled++;
  } else if (resultStatus === 'success') {
    counts.passed++;
  }
};

const isAllPassed = (cells) =>
  Object.values(cells).every(
    (c) =>
      c.passed > 0 &&
      c.unclassified + c.classified + c.running + c.canceled + c.exception ===
        0,
  );

export const buildHeatmapRows = (platforms, filterModel) =>
  platforms.reduce((rows, platform) => {
    const cells = {};

    platform.groups.forEach((group) => {
      group.jobs.forEach((job) => {
        if (
          hiddenResults.has(job.result) ||
          job.state === 'runnable' ||
          (filterModel && !filterModel.showJob(job))
        ) {
          return;
        }
        const column = getHeatmapColumn(job);

        if (!cells[column]) {
          cells[column] = emptyCounts();
        }
        addJob(cells[column], job);
      });
    });
    if (Object.keys(cells).length) {
      rows.push({
        name: platform.name,
        option: platform.option,
        groups: platform.groups,
        cells,
        allPassed: isAllPassed(cells),
      });
    }
    return rows;
  }, []);

export const getCellDisplay = (counts) => {
  if (!counts) {
    return {
      kind: 'empty',
      label: '',
      alsoClassified: 0,
      dots: [],
      description: 'not run',
    };
  }
  const { unclassified, classified, running, canceled, exception, passed } =
    counts;
  let kind = 'dot-only';
  let label = '';

  if (unclassified) {
    kind = 'unclassified';
    label = String(unclassified);
  } else if (classified) {
    kind = 'classified';
    label = String(classified);
  } else if (running) {
    kind = 'running';
    label = `+${running}`;
  } else if (passed) {
    kind = 'passed';
    label = '✓';
  }

  const dots = [];
  if (canceled) dots.push('canceled');
  if (exception) dots.push('exception');

  const parts = [
    [unclassified, 'unclassified'],
    [classified, 'classified'],
    [running, 'running'],
    [canceled, 'canceled'],
    [exception, 'exception'],
    [passed, 'passed'],
  ]
    .filter(([n]) => n)
    .map(([n, word]) => `${n} ${word}`);

  return {
    kind,
    label,
    alsoClassified: unclassified ? classified : 0,
    dots,
    description: parts.join(', '),
  };
};

// Unclassified jobs come first, since they are what the cell's number counts.
export const getFailureChips = (failedJobs) =>
  failedJobs
    .map((job) => {
      const group = job.job_group_symbol;

      return {
        job,
        symbol: `${group && group !== '?' ? `${group} ` : ''}${
          job.job_type_symbol
        }`,
        unclassified: !isClassified(job),
      };
    })
    .sort((a, b) => b.unclassified - a.unclassified);

export const parsePushIds = (value) =>
  new Set((value || '').split(',').filter(Boolean));

export const togglePushId = (value, pushId, on) => {
  const ids = parsePushIds(value);

  if (on) {
    ids.add(String(pushId));
  } else {
    ids.delete(String(pushId));
  }
  return ids.size ? [...ids].join(',') : null;
};
