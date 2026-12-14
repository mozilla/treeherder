import {
  render,
  cleanup,
  fireEvent,
  renderHook,
  act,
  waitFor,
} from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import fetchMock from 'fetch-mock';

import MissingJobTooltip from '../../../../ui/perfherder/graphs/MissingJobTooltip';
import JobModel from '../../../../ui/models/job';
import PushModel from '../../../../ui/models/push';
import TaskclusterModel from '../../../../ui/models/taskcluster';
import {
  REQUESTED_ACTION_TTL,
  formatRequestedNote,
  getActionRequestedAt,
  markActionRequested,
  useRequestedActions,
} from '../../../../ui/perfherder/perf-helpers/requestedActions';
import { getTrackedBackfills } from '../../../../ui/perfherder/perf-helpers/backfillTracker';
import repos from '../../mock/repositories';

afterEach(() => {
  cleanup();
  fetchMock.reset();
  localStorage.clear();
  jest.restoreAllMocks();
});

describe('requestedActions storage', () => {
  test('a marked request is returned until it expires', () => {
    const now = 1_700_000_000_000;
    jest.spyOn(Date, 'now').mockReturnValue(now);
    markActionRequested('backfill', 'autoland', 42);

    expect(getActionRequestedAt('backfill', 'autoland', 42)).toBe(now);
    expect(getActionRequestedAt('retrigger', 'autoland', 42)).toBeNull();
    expect(getActionRequestedAt('backfill', 'mozilla-central', 42)).toBeNull();

    Date.now.mockReturnValue(now + REQUESTED_ACTION_TTL);
    expect(getActionRequestedAt('backfill', 'autoland', 42)).toBeNull();
  });

  test('broken storage content is ignored', () => {
    localStorage.setItem('perfherder-graphs-requested-actions', '{not json');
    expect(getActionRequestedAt('backfill', 'autoland', 42)).toBeNull();
  });

  test('the note names each request, or a backfill another sheriff started', () => {
    expect(formatRequestedNote({ backfill: null, retrigger: null })).toBeNull();
    const note = formatRequestedNote({ backfill: Date.now(), retrigger: null });
    expect(note).toMatch(/^Backfill requested at .+ few minutes/);
    expect(note).not.toMatch(/Retrigger/);
    expect(
      formatRequestedNote(
        { backfill: null, retrigger: null },
        { requested_at: '2026-12-14T10:00:00' },
      ),
    ).toMatch(/^Backfill running \(requested at/);
  });
});

describe('useRequestedActions', () => {
  test('follows the shown job and marks the clicked job', () => {
    const { result, rerender } = renderHook(
      ({ jobId }) => useRequestedActions('autoland', jobId),
      { initialProps: { jobId: 1 } },
    );
    expect(result.current.requested.backfill).toBeNull();

    act(() => result.current.setPending({ action: 'backfill', jobId: 1 }));
    expect(result.current.isPending('backfill')).toBe(true);
    expect(result.current.isPending('retrigger')).toBe(false);

    // The tooltip moved to another job before the request ended.
    rerender({ jobId: 2 });
    expect(result.current.isPending('backfill')).toBe(false);
    act(() => result.current.markRequested('backfill', 1));
    expect(result.current.requested.backfill).toBeNull();

    rerender({ jobId: 1 });
    expect(result.current.requested.backfill).not.toBeNull();
  });
});

const signatureId = 1647494;
const testData = [
  {
    signature_id: signatureId,
    repository_name: 'mozilla-central',
    platform: 'linux64',
    name: 'a11yr opt e10s stylo',
    framework_id: 1,
    data: [{ x: new Date('2019-08-09T00:00:00Z'), revision: 'aaa' }],
    missingData: [],
  },
];
const job = {
  id: 7,
  push_id: 1,
  job_type_name: 'test-linux64/opt-talos-a11y',
  platform: 'linux64',
  option_collection_hash: 'OPT',
};

const renderTooltip = (datum, props = {}) =>
  render(
    <MemoryRouter>
      <svg>
        <MissingJobTooltip
          testData={testData}
          user={{ isStaff: true }}
          projects={repos}
          lockTooltip
          closeTooltip={() => {}}
          datum={{
            signature_id: signatureId,
            repository_name: 'mozilla-central',
            revision: 'abcdef1234567890abcdef1234567890abcdef12',
            pushId: 1,
            x: new Date('2019-08-10T00:00:00Z'),
            ...datum,
          }}
          x={500}
          y={300}
          windowWidth={1920}
          {...props}
        />
      </svg>
    </MemoryRouter>,
  );

// Other runs of the job on the push (the recheck before an action).
const mockOtherRuns = (results) =>
  fetchMock.mock((url) => url.includes('/project/mozilla-central/jobs/'), {
    results,
  });

const mockBackfillSubmit = () => {
  jest.spyOn(JobModel, 'get').mockResolvedValue(job);
  jest.spyOn(PushModel, 'getDecisionTaskId').mockResolvedValue({ id: 'DEC' });
  jest.spyOn(TaskclusterModel, 'load').mockResolvedValue({
    actions: [{ name: 'backfill', kind: 'hook' }],
    originalTaskId: 'ORIG',
    staticActionVariables: {},
  });
  return jest.spyOn(TaskclusterModel, 'submit').mockResolvedValue('ACTION_ID');
};

describe('MissingJobTooltip', () => {
  test('a point with queued or running jobs says no backfill is needed', () => {
    const { getByTestId, queryByText } = renderTooltip({
      status: 'in_progress',
      jobId: null,
    });
    expect(getByTestId('missingJobTooltip')).toHaveTextContent(
      'Jobs queued or running — no backfill needed',
    );
    expect(queryByText('backfill')).toBeNull();
  });

  test('a backfill requested earlier disables backfill and shows a note', () => {
    markActionRequested('backfill', 'mozilla-central', 7);
    const { getByText, getByTestId } = renderTooltip({
      status: 'failed',
      jobId: 7,
    });

    expect(getByText('backfill')).toBeDisabled();
    expect(getByText('retrigger')).toBeEnabled();
    expect(getByTestId('requestedNote')).toHaveTextContent(
      /Backfill requested at/,
    );
  });

  test("another sheriff's active backfill disables backfill", () => {
    const { getByText, getByTestId } = renderTooltip(
      { status: 'failed', jobId: 7 },
      {
        sharedBackfills: [
          {
            status: 'active',
            job_ids: [7],
            push_id: 1,
            signature_ids: [signatureId],
            requested_at: '2019-08-10T01:00:00',
          },
        ],
      },
    );
    expect(getByText('backfill')).toBeDisabled();
    expect(getByTestId('requestedNote')).toHaveTextContent(/Backfill running/);
  });

  test('no note is shown for a job without requests', () => {
    const { getByText, queryByTestId } = renderTooltip({
      status: 'failed',
      jobId: 8,
    });
    expect(getByText('backfill')).toBeEnabled();
    expect(queryByTestId('requestedNote')).toBeNull();
  });

  test('backfill of a failed point submits, marks and tracks it', async () => {
    mockOtherRuns([{ ...job, state: 'completed' }]);
    const submit = mockBackfillSubmit();
    const { getByText } = renderTooltip({ status: 'failed', jobId: 7 });

    fireEvent.click(getByText('backfill'));

    await waitFor(() =>
      expect(getActionRequestedAt('backfill', 'mozilla-central', 7)).not.toBeNull(),
    );
    expect(submit).toHaveBeenCalledTimes(1);
    expect(getTrackedBackfills()).toEqual([
      expect.objectContaining({
        actionTaskId: 'ACTION_ID',
        signatureId,
        jobId: 7,
        x: new Date('2019-08-10T00:00:00Z').getTime(),
        prevX: new Date('2019-08-09T00:00:00Z').getTime(),
      }),
    ]);
    expect(getByText('backfill')).toBeDisabled();
  });

  test('backfill is not sent when another run of the job is already queued', async () => {
    mockOtherRuns([{ ...job, id: 8, state: 'pending' }]);
    const submit = mockBackfillSubmit();
    const { getByText } = renderTooltip({ status: 'failed', jobId: 7 });

    fireEvent.click(getByText('backfill'));

    await waitFor(() => expect(getByText('backfill')).toBeEnabled());
    expect(submit).not.toHaveBeenCalled();
    expect(getActionRequestedAt('backfill', 'mozilla-central', 7)).toBeNull();
    expect(getTrackedBackfills()).toEqual([]);
  });

  test('a rejected retrigger is not marked as requested', async () => {
    mockOtherRuns([]);
    jest.spyOn(JobModel, 'get').mockResolvedValue(job);
    const retrigger = jest
      .spyOn(JobModel, 'retrigger')
      .mockResolvedValue(false);
    const { getByText } = renderTooltip({ status: 'failed', jobId: 7 });

    fireEvent.click(getByText('retrigger'));

    await waitFor(() => expect(retrigger).toHaveBeenCalled());
    await waitFor(() => expect(getByText('retrigger')).toBeEnabled());
    expect(getActionRequestedAt('retrigger', 'mozilla-central', 7)).toBeNull();
  });
});
