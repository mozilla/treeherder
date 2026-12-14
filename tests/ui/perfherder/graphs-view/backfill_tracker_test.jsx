import {
  render,
  cleanup,
  waitFor,
  act,
  fireEvent,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import fetchMock from 'fetch-mock';

import GraphsView, {
  BACKFILL_CHECK_INTERVAL,
} from '../../../../ui/perfherder/graphs/GraphsView';
import {
  BACKFILL_HOVER_TEXT,
  backfillAnchor,
} from '../../../../ui/perfherder/graphs/GraphsContainer';
import {
  BACKFILL_MAX_AGE,
  buildBackfillBoxes,
  findActiveBackfill,
  findQueuedJob,
  getTrackedBackfills,
  previousPushTime,
  trackBackfill,
} from '../../../../ui/perfherder/perf-helpers/backfillTracker';
import { endpoints } from '../../../../ui/perfherder/perf-helpers/constants';
import { getApiUrl } from '../../../../ui/helpers/url';
import repos from '../../mock/repositories';
import testData from '../../mock/performance_summary.json';

const repo = 'mozilla-central';
const NOW = new Date('2019-08-11T00:00:00Z').getTime();
const utc = (timestamp) => new Date(`${timestamp}Z`);

const point = (timestamp, jobId) => ({ x: utc(timestamp), jobId });
const series = {
  repository_name: repo,
  signature_id: 10,
  data: [
    point('2019-08-09T21:00:00', 1),
    point('2019-08-10T21:00:00', 2),
    point('2019-08-10T22:00:00', 3),
  ],
  missingData: [point('2019-08-10T21:30:00', 4)],
};

const sharedBackfill = (overrides = {}) => ({
  action_task_id: 'ACTION',
  requested_at: '2019-08-10T23:00:00',
  status: 'active',
  job_ids: [3],
  push_id: 300,
  push_timestamp: '2019-08-10T22:00:00',
  earliest_push_timestamp: '2019-08-09T21:00:00',
  signature_ids: [10],
  ...overrides,
});

const localRecord = (overrides = {}) => ({
  repositoryName: repo,
  signatureId: 10,
  jobId: 3,
  actionTaskId: 'LOCAL',
  x: utc('2019-08-10T22:00:00').getTime(),
  prevX: utc('2019-08-10T21:30:00').getTime(),
  requestedAt: NOW - 60 * 1000,
  ...overrides,
});

const build = ({ shared = [], local = [], now = NOW, data = [series] } = {}) =>
  buildBackfillBoxes({
    testData: data,
    sharedByRepo: { [repo]: shared },
    localRecords: local,
    now,
  });

afterEach(() => {
  cleanup();
  fetchMock.reset();
  localStorage.clear();
  jest.restoreAllMocks();
});

describe('previousPushTime', () => {
  test('returns the closest earlier push, with or without a point at x', () => {
    const points = [...series.data, ...series.missingData];
    expect(previousPushTime(points, utc('2019-08-10T22:00:00'))).toBe(
      utc('2019-08-10T21:30:00').getTime(),
    );
    expect(previousPushTime(points, utc('2019-08-10T21:15:00').getTime())).toBe(
      utc('2019-08-10T21:00:00').getTime(),
    );
    expect(previousPushTime(points, utc('2019-08-09T21:00:00'))).toBeNull();
  });
});

describe('buildBackfillBoxes', () => {
  test('an active server backfill spans its backfilled pushes', () => {
    const { boxes } = build({ shared: [sharedBackfill()] });
    expect(boxes).toEqual([
      {
        key: 'ACTION',
        x0: utc('2019-08-09T21:00:00'),
        x1: utc('2019-08-10T22:00:00'),
      },
    ]);
  });

  test('before the action log is read, the box starts at the previous push', () => {
    const { boxes } = build({
      shared: [sharedBackfill({ earliest_push_timestamp: null })],
    });
    expect(boxes[0].x0).toEqual(utc('2019-08-10T21:30:00'));
  });

  test('done, old or unrelated backfills draw nothing', () => {
    expect(
      build({ shared: [sharedBackfill({ status: 'done' })] }).boxes,
    ).toEqual([]);
    expect(
      build({
        shared: [sharedBackfill()],
        now: utc('2019-08-10T23:00:00').getTime() + BACKFILL_MAX_AGE,
      }).boxes,
    ).toEqual([]);
    expect(
      build({ shared: [sharedBackfill({ signature_ids: [99] })] }).boxes,
    ).toEqual([]);
  });

  test('a subtest series gets the box through signature_ids', () => {
    const subtest = { ...series, signature_id: 11, data: [], missingData: [] };
    const { boxes } = build({
      data: [subtest],
      shared: [sharedBackfill({ signature_ids: [10, 11] })],
    });
    expect(boxes).toHaveLength(1);
  });

  test('a local record draws a box until the server knows its action', () => {
    expect(build({ local: [localRecord()] }).boxes).toEqual([
      {
        key: 'LOCAL',
        x0: utc('2019-08-10T21:30:00'),
        x1: utc('2019-08-10T22:00:00'),
      },
    ]);

    const known = build({
      local: [localRecord()],
      shared: [sharedBackfill({ action_task_id: 'LOCAL', status: 'done' })],
    });
    expect(known.boxes).toEqual([]);
    expect(known.knownLocal).toEqual(['LOCAL']);
  });

  test('a local record matches a missing point by its job id', () => {
    expect(
      build({ local: [localRecord({ signatureId: 99, jobId: 4 })] }).boxes,
    ).toHaveLength(1);
    expect(
      build({ local: [localRecord({ signatureId: 99, jobId: 999 })] }).boxes,
    ).toEqual([]);
  });

  test('a local record expires after 24 hours', () => {
    expect(
      build({ local: [localRecord({ requestedAt: NOW - BACKFILL_MAX_AGE })] })
        .boxes,
    ).toEqual([]);
  });
});

describe('backfillAnchor', () => {
  test('is in the middle of the zoomed range, or of the full range', () => {
    const full = { minX: new Date(0), maxX: new Date(100), minY: 0, maxY: 10 };
    expect(backfillAnchor({}, full)).toEqual({ x: new Date(50), y: 5 });
    expect(
      backfillAnchor({ x: [new Date(80), new Date(90)], y: ['2', '4'] }, full),
    ).toEqual({ x: new Date(85), y: 3 });
  });
});

describe('findActiveBackfill', () => {
  test('matches an active backfill by job id, or by push and signature', () => {
    const backfill = sharedBackfill();
    expect(findActiveBackfill([backfill], { jobId: 3 })).toBe(backfill);
    expect(
      findActiveBackfill([backfill], { pushId: 300, signatureId: 10 }),
    ).toBe(backfill);
    expect(
      findActiveBackfill([backfill], { pushId: 300, signatureId: 99 }),
    ).toBeNull();
    expect(
      findActiveBackfill([sharedBackfill({ status: 'done' })], { jobId: 3 }),
    ).toBeNull();
  });
});

describe('findQueuedJob', () => {
  const job = {
    id: 1,
    push_id: 5,
    job_type_name: 'test-a',
    platform: 'linux64',
    option_collection_hash: 'OPT',
  };
  const mockRuns = (results, status = 200) =>
    fetchMock.mock((url) => url.includes(`/project/${repo}/jobs/`), {
      status,
      body: { results },
    });

  test('finds another run that is pending, running or recently unscheduled', async () => {
    const now = Date.now() / 1000;
    mockRuns([
      { ...job, state: 'completed' },
      { ...job, id: 2, state: 'unscheduled', submit_timestamp: now - 60 },
    ]);
    expect((await findQueuedJob(repo, job)).id).toBe(2);
  });

  test('ignores old unscheduled runs, other options and the job itself', async () => {
    const now = Date.now() / 1000;
    mockRuns([
      { ...job, state: 'running' },
      {
        ...job,
        id: 2,
        state: 'unscheduled',
        submit_timestamp: now - 73 * 3600,
      },
      { ...job, id: 3, state: 'pending', option_collection_hash: 'DEBUG' },
    ]);
    expect(await findQueuedJob(repo, job)).toBeNull();
  });

  test('a failed query returns null', async () => {
    mockRuns([], 500);
    expect(await findQueuedJob(repo, job)).toBeNull();
  });
});

describe('Backfill box on the graph', () => {
  const [summary] = testData;
  // A subtest of the same test: different signature, same jobs.
  const subtest = { ...summary, signature_id: 7777, name: 'a11yr subtest' };
  const backfilledPoint = summary.data[3];

  const serverBackfill = (overrides = {}) => ({
    action_task_id: 'ACTION',
    requested_at: new Date(Date.now() - 60 * 1000).toISOString().slice(0, 19),
    status: 'active',
    job_ids: [backfilledPoint.job_id],
    push_id: backfilledPoint.push_id,
    push_timestamp: backfilledPoint.push_timestamp,
    earliest_push_timestamp: summary.data[1].push_timestamp,
    signature_ids: [summary.signature_id, subtest.signature_id],
    ...overrides,
  });

  const renderGraph = (shown, query = '') => {
    fetchMock.mock(`begin:${getApiUrl(endpoints.summary)}`, [shown]);
    fetchMock.mock(`begin:${getApiUrl(endpoints.alertSummary)}`, {
      results: [],
    });
    fetchMock.mock(`begin:${getApiUrl(endpoints.changelog)}`, []);
    // Requests of the test picker, which mounts with the graph.
    fetchMock.mock((url) => url.includes('/performance/platforms/'), []);
    fetchMock.mock((url) => url.includes('/optioncollectionhash/'), []);
    fetchMock.mock((url) => url.includes('/performance/signatures/'), {});
    return render(
      <MemoryRouter
        initialEntries={[
          `/perfherder/graphs?series=${shown.repository_name},${shown.signature_id},1,${shown.framework_id}${query}`,
        ]}
      >
        <GraphsView
          projects={repos}
          frameworks={[{ id: 1, name: 'talos' }]}
          user={{ isStaff: true }}
        />
      </MemoryRouter>,
    );
  };

  const boxes = (container) =>
    container.querySelectorAll('[data-testid="backfill-box"]');
  const backfillCalls = () =>
    fetchMock.calls(`begin:${getApiUrl(endpoints.backfills)}`);

  const lastIntervalTick = (spy) =>
    spy.mock.calls
      .slice()
      .reverse()
      .find(([, delay]) => delay === BACKFILL_CHECK_INTERVAL)[0];

  test('a backfill from the server (any sheriff) draws the box on a subtest graph, with a hover label', async () => {
    fetchMock.mock(`begin:${getApiUrl(endpoints.backfills)}`, [
      serverBackfill(),
    ]);

    const { container, findByText, getByTestId, getByText, queryByText } =
      renderGraph(subtest);
    await findByText(subtest.name);

    await waitFor(() => expect(boxes(container)).toHaveLength(1));
    expect(backfillCalls()[0][0]).toContain(
      `signature=${subtest.signature_id}`,
    );
    // Nothing was stored in this browser.
    expect(getTrackedBackfills()).toHaveLength(0);

    const box = getByTestId('backfill-box');
    expect(box.querySelector('title')).toHaveTextContent(BACKFILL_HOVER_TEXT);
    expect(queryByText('backfilling...')).toBeNull();
    fireEvent.mouseEnter(box);
    expect(getByText('backfilling...')).toBeInTheDocument();
    fireEvent.mouseLeave(box);
    expect(queryByText('backfilling...')).toBeNull();
  });

  test('the box stays when the graph is zoomed in', async () => {
    fetchMock.mock(`begin:${getApiUrl(endpoints.backfills)}`, [
      serverBackfill(),
    ]);
    // Zoomed to the backfilled range only, far from the start of the data.
    const zoom = [
      utc(summary.data[2].push_timestamp).getTime(),
      utc(summary.data[4].push_timestamp).getTime(),
      0,
      1000,
    ].join(',');

    const { container, findByText } = renderGraph(summary, `&zoom=${zoom}`);
    await findByText(summary.name);

    await waitFor(() => expect(boxes(container)).toHaveLength(1));
  });

  test('the 1-minute check removes the box once the server reports it done', async () => {
    const setIntervalSpy = jest.spyOn(window, 'setInterval');
    let answer = [serverBackfill()];
    fetchMock.mock(`begin:${getApiUrl(endpoints.backfills)}`, () => answer);

    const { container, findByText } = renderGraph(summary);
    await findByText(summary.name);
    await waitFor(() => expect(boxes(container)).toHaveLength(1));
    const summaryCalls = fetchMock.calls(
      `begin:${getApiUrl(endpoints.summary)}`,
    ).length;

    answer = [serverBackfill({ status: 'done' })];
    const tick = lastIntervalTick(setIntervalSpy);
    await act(async () => {
      tick();
    });

    await waitFor(() => expect(boxes(container)).toHaveLength(0));
    // The graph data itself was not fetched again.
    expect(
      fetchMock.calls(`begin:${getApiUrl(endpoints.summary)}`),
    ).toHaveLength(summaryCalls);
  });

  test('a failed check keeps the last good answer', async () => {
    const setIntervalSpy = jest.spyOn(window, 'setInterval');
    let fail = false;
    fetchMock.mock(`begin:${getApiUrl(endpoints.backfills)}`, () =>
      fail ? { status: 500, body: {} } : [serverBackfill()],
    );

    const { container, findByText } = renderGraph(summary);
    await findByText(summary.name);
    await waitFor(() => expect(boxes(container)).toHaveLength(1));

    fail = true;
    const calls = backfillCalls().length;
    const tick = lastIntervalTick(setIntervalSpy);
    await act(async () => {
      tick();
    });
    await waitFor(() => expect(backfillCalls().length).toBeGreaterThan(calls));
    expect(boxes(container)).toHaveLength(1);
  });

  test('a local record is dropped when the server knows its action', async () => {
    let answer = [];
    fetchMock.mock(`begin:${getApiUrl(endpoints.backfills)}`, () => answer);

    const { container, findByText } = renderGraph(summary);
    await findByText(summary.name);
    await waitFor(() => expect(backfillCalls().length).toBeGreaterThan(0));

    answer = [serverBackfill({ action_task_id: 'NEW', status: 'done' })];
    act(() => {
      trackBackfill({
        repositoryName: summary.repository_name,
        signatureId: summary.signature_id,
        jobId: backfilledPoint.job_id,
        actionTaskId: 'NEW',
        x: utc(backfilledPoint.push_timestamp).getTime(),
        prevX: utc(summary.data[2].push_timestamp).getTime(),
      });
    });
    // The request event polls the server again, which now knows the action.
    await waitFor(() => expect(getTrackedBackfills()).toHaveLength(0));
    expect(boxes(container)).toHaveLength(0);
  });

  test('a local record for a job that is not on the graph draws nothing', async () => {
    fetchMock.mock(`begin:${getApiUrl(endpoints.backfills)}`, []);
    trackBackfill({
      repositoryName: summary.repository_name,
      signatureId: 1,
      jobId: 1,
      actionTaskId: 'OTHER',
      x: 1,
      prevX: 0,
    });

    const { container, findByText } = renderGraph(summary);
    await findByText(summary.name);
    await waitFor(() => expect(backfillCalls().length).toBeGreaterThan(0));

    expect(boxes(container)).toHaveLength(0);
    expect(getTrackedBackfills()).toHaveLength(1);
  });
});
