import { renderHook, waitFor, act } from '@testing-library/react';
import { Queue } from 'taskcluster-client-web';

import useJobDetails, {
  fetchTaskData,
} from '../../../../ui/job-view/details/useJobDetails';
import JobModel from '../../../../ui/models/job';
import JobLogUrlModel from '../../../../ui/models/jobLogUrl';
import PerfSeriesModel from '../../../../ui/models/perfSeries';
import JobClassificationModel from '../../../../ui/models/classification';
import BugJobMapModel from '../../../../ui/models/bugJobMap';
import BugSuggestionsModel from '../../../../ui/models/bugSuggestions';
import { getData } from '../../../../ui/helpers/http';
import { thEvents } from '../../../../ui/helpers/constants';
import { JOB_DETAILS_CACHE_TTL_MS } from '../../../../ui/job-view/details/constants';
import { clearJobDetailsCache } from '../../../../ui/job-view/details/jobDetailsCache';
import { clearSummaryCache } from '../../../../ui/job-view/details/useJobSummary';

jest.mock('../../../../ui/models/job', () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));
jest.mock('../../../../ui/models/jobLogUrl', () => ({
  __esModule: true,
  default: { getList: jest.fn() },
}));
jest.mock('../../../../ui/models/perfSeries', () => ({
  __esModule: true,
  default: { getJobData: jest.fn() },
}));
jest.mock('../../../../ui/models/classification', () => ({
  __esModule: true,
  default: { getList: jest.fn() },
}));
jest.mock('../../../../ui/models/bugJobMap', () => ({
  __esModule: true,
  default: { getList: jest.fn() },
}));
jest.mock('../../../../ui/models/bugSuggestions', () => ({
  __esModule: true,
  default: { get: jest.fn() },
}));
jest.mock('../../../../ui/helpers/http', () => ({
  getData: jest.fn(),
}));

const realNow = Date.now.bind(Date);

const currentRepo = {
  name: 'autoland',
  tc_root_url: 'https://firefox-ci-tc.services.mozilla.com',
};
const frameworks = [];

const makeJob = (overrides = {}) => ({
  id: 1,
  task_id: 'TASK_A',
  retry_id: 0,
  push_id: 10,
  state: 'completed',
  result: 'testfailed',
  failure_classification_id: 1,
  job_type_name: 'test-linux-mochitest-1',
  job_type_symbol: 'M1',
  job_group_name: 'Mochitests',
  platform: 'linux1804-64',
  platform_option: 'opt',
  submit_timestamp: 1700000000,
  start_timestamp: 1700000100,
  end_timestamp: 1700000200,
  ...overrides,
});

const mockResolvedFetches = ({ artifactName = 'public/summary.jsonl' } = {}) => {
  JobModel.get.mockImplementation((repoName, id) =>
    Promise.resolve(makeJob({ id, logs: [] })),
  );
  JobLogUrlModel.getList.mockResolvedValue([]);
  PerfSeriesModel.getJobData.mockResolvedValue({
    failureStatus: null,
    data: { data: [] },
  });
  JobClassificationModel.getList.mockResolvedValue([]);
  BugJobMapModel.getList.mockResolvedValue([]);
  BugSuggestionsModel.get.mockResolvedValue([]);
  getData.mockResolvedValue({
    failureStatus: null,
    data: { artifacts: [{ name: artifactName, contentLength: 10 }] },
  });
};

describe('useJobDetails', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockResolvedFetches();
    // The panel now loads the summary.jsonl artifact itself (useJobSummary);
    // jsdom provides no fetch, and the cache must not leak between tests.
    clearSummaryCache();
    clearJobDetailsCache();
    window.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
    });
  });

  afterEach(() => {
    delete window.fetch;
    nowSpy?.mockRestore();
    nowSpy = null;
  });

  // Moves the clock the cache reads forward, for the rest of the test.
  let nowSpy = null;
  const advanceClock = ms => {
    const now = realNow() + ms;
    nowSpy?.mockRestore();
    nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
  };

  // `onRender` sees what the hook returned on every render, not only the last.
  const renderJobDetails = (initialProps, onRender = null) =>
    renderHook(
      props => {
        const value = useJobDetails(
          props.selectedJob,
          props.currentRepo,
          props.pushList,
          props.frameworks,
        );
        onRender?.(value, props);
        return value;
      },
      { initialProps },
    );

  // Resolves once the panel and the bug suggestions of the selected job are
  // both in, and whatever follows them (the cache write) has run.
  const waitUntilLoaded = async result => {
    await waitFor(() => expect(result.current.panelLoading).toBe(false));
    await waitFor(() =>
      expect(result.current.bugSuggestionsLoading).toBe(false),
    );
    await act(async () => {});
  };

  // Lets a debounced reload of the selected job start, if one is scheduled.
  const waitPastDebounce = () =>
    act(async () => {
      await new Promise(resolve => {
        setTimeout(resolve, 300);
      });
    });

  const callsForJob = (mock, jobId) =>
    mock.mock.calls.filter(([, id]) => id === jobId).length;

  it("shows a newly selected job at once, without the previous job's data", async () => {
    const jobA = makeJob();
    const pushList = [{ id: 10, revision: 'abc123' }];

    const { result, rerender } = renderJobDetails({
      selectedJob: jobA,
      currentRepo,
      pushList,
      frameworks,
    });

    await waitFor(() => expect(result.current.jobDetails).toHaveLength(1));
    expect(result.current.jobDetails[0].value).toBe('summary.jsonl');
    expect(result.current.panelLoading).toBe(false);

    // Job B's requests never resolve, so any lingering data belongs to job A
    JobModel.get.mockImplementation(() => new Promise(() => {}));
    getData.mockImplementation(() => new Promise(() => {}));
    BugSuggestionsModel.get.mockImplementation(() => new Promise(() => {}));

    const jobB = makeJob({ id: 2, task_id: 'TASK_B' });
    await act(async () => {
      rerender({ selectedJob: jobB, currentRepo, pushList, frameworks });
    });

    expect(result.current.panelLoading).toBe(true);
    expect(result.current.jobArtifactsLoading).toBe(true);
    // What the push list knows about job B stands in for the full job.
    expect(result.current.selectedJobFull).toBe(jobB);
    expect(result.current.jobDetails).toEqual([]);
    expect(result.current.perfJobDetail).toEqual([]);
    expect(result.current.testGroups).toEqual([]);
    expect(result.current.bugSuggestions).toBeNull();
  });

  it('shows nothing once the job is deselected', async () => {
    const pushList = [{ id: 10, revision: 'abc123' }];
    const { result, rerender } = renderJobDetails({
      selectedJob: makeJob(),
      currentRepo,
      pushList,
      frameworks,
    });
    await waitUntilLoaded(result);

    await act(async () => {
      rerender({ selectedJob: null, currentRepo, pushList, frameworks });
    });

    expect(result.current.selectedJobFull).toBeNull();
    expect(result.current.jobDetails).toEqual([]);
    expect(result.current.panelLoading).toBe(false);
    expect(result.current.bugSuggestionsLoading).toBe(false);
  });

  it('brings in the artifacts, perf data and test groups of a job together', async () => {
    const perfFrameworks = [{ id: 1, name: 'talos' }];
    let resolveArtifacts;
    let resolvePerf;
    getData.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveArtifacts = resolve;
        }),
    );
    PerfSeriesModel.getJobData.mockImplementation(
      () =>
        new Promise(resolve => {
          resolvePerf = resolve;
        }),
    );
    Queue.mockImplementationOnce(() => ({
      task: jest.fn().mockResolvedValue({
        taskQueueId: 'gecko-t/t-linux',
        dependencies: [],
        payload: {
          env: {
            MOZHARNESS_TEST_PATHS: JSON.stringify({
              mochitest: ['dom/tests/browser.toml'],
            }),
          },
        },
      }),
    }));

    const seen = [];
    const { result } = renderJobDetails(
      {
        selectedJob: makeJob(),
        currentRepo,
        pushList: [{ id: 10, revision: 'abc123' }],
        frameworks: perfFrameworks,
      },
      value =>
        seen.push([
          value.jobDetails.length,
          value.perfJobDetail.length,
          value.testGroups.length,
        ]),
    );

    // The job, its logs, its task and its classifications are in; the
    // artifacts and the perf data are not. Nothing of the panel shows yet.
    await waitFor(() => expect(resolveArtifacts).toBeDefined());
    await act(async () => {});
    expect(result.current.panelLoading).toBe(true);
    expect(result.current.testGroups).toEqual([]);

    await act(async () => {
      resolveArtifacts({
        failureStatus: null,
        data: { artifacts: [{ name: 'public/summary.jsonl' }] },
      });
      resolvePerf({
        failureStatus: null,
        data: {
          data: [
            {
              id: 5,
              value: 12,
              signature_data: {
                id: 3,
                frameworkId: 1,
                should_alert: null,
                measurementUnit: 'ms',
                lowerIsBetter: true,
                name: 'tp5',
                suite: 'tp5',
                platform: 'linux',
                options: ['opt'],
              },
            },
          ],
        },
      });
    });

    await waitFor(() => expect(result.current.panelLoading).toBe(false));
    expect(result.current.testGroups).toEqual(['dom/tests/browser.toml']);
    expect(result.current.perfJobDetail).toHaveLength(1);
    expect(result.current.selectedJobFull.taskQueueId).toBe('gecko-t/t-linux');
    // No render showed part of the panel only.
    expect(
      seen.filter(
        counts => counts.join() !== '0,0,0' && counts.join() !== '1,1,1',
      ),
    ).toEqual([]);
  });

  it("takes the revision from the job when its push isn't loaded yet", async () => {
    const jobA = makeJob({ push_revision: 'def456' });
    const { result } = renderJobDetails({
      selectedJob: jobA,
      currentRepo,
      pushList: [],
      frameworks,
    });
    await waitUntilLoaded(result);

    expect(result.current.jobRevision).toBe('def456');
  });

  describe('for a job already opened', () => {
    const pushList = [{ id: 10, revision: 'abc123' }];
    const jobB = makeJob({ id: 2, task_id: 'TASK_B' });
    const propsFor = selectedJob => ({
      selectedJob,
      currentRepo,
      pushList,
      frameworks,
    });

    // Open job A, then job B, both fully loaded. `loadingRenders` collects
    // the renders that show job A loading from then on.
    const openThenLeave = async jobA => {
      const loadingRenders = [];
      const hook = renderJobDetails(propsFor(jobA), (value, props) => {
        if (props.selectedJob?.id === jobA.id && value.panelLoading) {
          loadingRenders.push(value);
        }
      });
      await waitUntilLoaded(hook.result);
      await act(async () => {
        hook.rerender(propsFor(jobB));
      });
      await waitUntilLoaded(hook.result);
      loadingRenders.length = 0;
      return { ...hook, loadingRenders };
    };

    // Select job A again and let it load: it was loaded a second time.
    const expectLoadedAgain = async (
      { result, rerender, loadingRenders },
      jobA,
    ) => {
      await act(async () => {
        rerender(propsFor({ ...jobA }));
      });
      await waitUntilLoaded(result);

      expect(loadingRenders).not.toHaveLength(0);
      expect(callsForJob(JobModel.get, 1)).toBe(2);
    };

    it('serves a finished job from the cache, with no request', async () => {
      const jobA = makeJob();
      const { result, rerender, loadingRenders } = await openThenLeave(jobA);
      jest.clearAllMocks();

      await act(async () => {
        rerender(propsFor({ ...jobA }));
      });
      await waitPastDebounce();

      // Not one render of job A showed it loading.
      expect(loadingRenders).toEqual([]);
      expect(result.current.selectedJobFull.id).toBe(1);
      expect(result.current.jobDetails).toHaveLength(1);
      expect(result.current.jobRevision).toBe('abc123');
      expect(result.current.bugSuggestions).toEqual([]);
      expect(result.current.bugSuggestionsLoading).toBe(false);
      expect(JobModel.get).not.toHaveBeenCalled();
      expect(JobLogUrlModel.getList).not.toHaveBeenCalled();
      expect(PerfSeriesModel.getJobData).not.toHaveBeenCalled();
      expect(JobClassificationModel.getList).not.toHaveBeenCalled();
      expect(BugJobMapModel.getList).not.toHaveBeenCalled();
      expect(BugSuggestionsModel.get).not.toHaveBeenCalled();
      expect(getData).not.toHaveBeenCalled();
    });

    it('serves a finished job that has no perf data from the cache', async () => {
      // The real model, on what the API answers for such a job: a 400.
      const RealPerfSeriesModel = jest.requireActual(
        '../../../../ui/models/perfSeries',
      ).default;
      PerfSeriesModel.getJobData.mockImplementation((...args) =>
        RealPerfSeriesModel.getJobData(...args),
      );
      const artifacts = [{ name: 'public/summary.jsonl', contentLength: 10 }];
      getData.mockImplementation(url =>
        Promise.resolve(
          url.includes('/performance/job-data/')
            ? {
                failureStatus: 400,
                data:
                  'The action resulted in a bad request. ' +
                  'message: No data found for job_id=1',
              }
            : { failureStatus: null, data: { artifacts } },
        ),
      );
      const jobA = makeJob();
      const { result, rerender, loadingRenders } = await openThenLeave(jobA);
      jest.clearAllMocks();

      await act(async () => {
        rerender(propsFor({ ...jobA }));
      });
      await waitPastDebounce();

      expect(loadingRenders).toEqual([]);
      expect(result.current.jobDetails).toHaveLength(1);
      expect(result.current.perfJobDetail).toEqual([]);
      expect(JobModel.get).not.toHaveBeenCalled();
      expect(getData).not.toHaveBeenCalled();
    });

    it('loads a job that is still running every time', async () => {
      const jobA = makeJob({ state: 'running', result: 'unknown' });
      await expectLoadedAgain(await openThenLeave(jobA), jobA);
    });

    it('loads a finished job again while its log was still being parsed', async () => {
      JobLogUrlModel.getList.mockResolvedValue([
        {
          id: 1,
          name: 'live_backing_log',
          url: 'log',
          parse_status: 'pending',
        },
      ]);
      const jobA = makeJob();
      await expectLoadedAgain(await openThenLeave(jobA), jobA);
    });

    it.each([
      [
        'the artifacts',
        () => getData.mockResolvedValueOnce({ failureStatus: 500, data: {} }),
      ],
      [
        'the perf data',
        () =>
          PerfSeriesModel.getJobData.mockResolvedValueOnce({
            failureStatus: 500,
            data: {},
          }),
      ],
      [
        'the bug suggestions',
        () => BugSuggestionsModel.get.mockRejectedValueOnce(new Error('boom')),
      ],
      [
        // The model resolves with the body of an error answered as JSON.
        'the bug suggestions (the API answered an error)',
        () =>
          BugSuggestionsModel.get.mockResolvedValueOnce({
            detail: 'Server error',
          }),
      ],
    ])(
      'loads a finished job again when %s could not be loaded',
      async (name, failOnce) => {
        failOnce();
        const jobA = makeJob();
        await expectLoadedAgain(await openThenLeave(jobA), jobA);
      },
    );

    it('loads a finished job again once its cache entry is too old', async () => {
      const jobA = makeJob();
      const hook = await openThenLeave(jobA);

      advanceClock(JOB_DETAILS_CACHE_TTL_MS + 1000);

      await expectLoadedAgain(hook, jobA);
    });

    it('keeps showing a cached job that outlives its cache entry', async () => {
      const jobA = makeJob();
      const { result, rerender } = await openThenLeave(jobA);
      await act(async () => {
        rerender(propsFor({ ...jobA }));
      });
      await waitPastDebounce();

      // A poll re-renders the panel long after the job was selected.
      advanceClock(JOB_DETAILS_CACHE_TTL_MS + 1000);
      await act(async () => {
        rerender({ ...propsFor({ ...jobA }), pushList: [...pushList] });
      });

      expect(result.current.panelLoading).toBe(false);
      expect(result.current.jobDetails).toHaveLength(1);
    });

    it('reloads only the classifications when the classification of a cached job changed', async () => {
      const jobA = makeJob();
      const { result, rerender } = await openThenLeave(jobA);
      jest.clearAllMocks();
      JobClassificationModel.getList.mockResolvedValue([{ id: 7 }]);
      BugJobMapModel.getList.mockResolvedValue([{ bug_id: 123 }]);

      const reclassified = makeJob({ failure_classification_id: 4 });
      await act(async () => {
        rerender(propsFor(reclassified));
      });

      expect(result.current.panelLoading).toBe(false);
      await waitFor(() =>
        expect(result.current.classifications).toEqual([{ id: 7 }]),
      );
      expect(result.current.bugs).toEqual([{ bug_id: 123 }]);
      expect(JobClassificationModel.getList).toHaveBeenCalledTimes(1);
      expect(JobModel.get).not.toHaveBeenCalled();
      expect(getData).not.toHaveBeenCalled();
      expect(BugSuggestionsModel.get).not.toHaveBeenCalled();
      // The job of the panel says what the push list says.
      expect(result.current.selectedJobFull.failure_classification_id).toBe(4);

      // The entry now holds the new classification: nothing left to reload.
      await act(async () => {
        rerender(propsFor(jobB));
      });
      await waitUntilLoaded(result);
      jest.clearAllMocks();
      await act(async () => {
        rerender(propsFor({ ...reclassified }));
      });
      await waitPastDebounce();

      expect(result.current.classifications).toEqual([{ id: 7 }]);
      expect(result.current.selectedJobFull.failure_classification_id).toBe(4);
      expect(JobClassificationModel.getList).not.toHaveBeenCalled();
    });

    it('keeps the classifications of a cached job current when they change', async () => {
      const jobA = makeJob();
      const { result, rerender } = renderJobDetails(propsFor(jobA));
      await waitUntilLoaded(result);

      JobClassificationModel.getList.mockImplementation(({ job_id: jobId }) =>
        Promise.resolve(jobId === 1 ? [{ id: 7 }] : []),
      );
      await act(async () => {
        window.dispatchEvent(new CustomEvent(thEvents.classificationChanged));
      });
      await waitFor(() =>
        expect(result.current.classifications).toEqual([{ id: 7 }]),
      );

      await act(async () => {
        rerender(propsFor(jobB));
      });
      await waitUntilLoaded(result);
      expect(result.current.classifications).toEqual([]);
      jest.clearAllMocks();

      await act(async () => {
        rerender(propsFor({ ...jobA }));
      });

      expect(result.current.classifications).toEqual([{ id: 7 }]);
      expect(JobClassificationModel.getList).not.toHaveBeenCalled();
    });
  });

  it('keeps the data on screen while the selected job is loaded again', async () => {
    const jobA = makeJob({ state: 'running', result: 'unknown' });
    const pushList = [{ id: 10, revision: 'abc123' }];
    const { result, rerender } = renderJobDetails({
      selectedJob: jobA,
      currentRepo,
      pushList,
      frameworks,
    });
    await waitUntilLoaded(result);

    // The reload never finishes.
    JobModel.get.mockImplementation(() => new Promise(() => {}));
    BugSuggestionsModel.get.mockImplementation(() => new Promise(() => {}));
    await act(async () => {
      rerender({
        selectedJob: makeJob({ state: 'completed', result: 'testfailed' }),
        currentRepo,
        pushList,
        frameworks,
      });
    });
    await waitPastDebounce();

    expect(JobModel.get).toHaveBeenCalledTimes(2);
    expect(result.current.panelLoading).toBe(false);
    expect(result.current.jobDetails).toHaveLength(1);
    expect(result.current.bugSuggestions).toEqual([]);
    expect(result.current.bugSuggestionsLoading).toBe(false);
  });

  it('loads the summary artifact once for a completed job reselected later', async () => {
    const jobA = makeJob();
    const pushList = [{ id: 10, revision: 'abc123' }];

    const { result, rerender, unmount } = renderJobDetails({
      selectedJob: jobA,
      currentRepo,
      pushList,
      frameworks,
    });

    await waitFor(() => expect(window.fetch).toHaveBeenCalledTimes(1));
    expect(result.current.summary).not.toBeNull();

    // Deselect, then select the same job again: the artifact is cached.
    await act(async () => {
      rerender({ selectedJob: null, currentRepo, pushList, frameworks });
    });
    await act(async () => {
      rerender({ selectedJob: jobA, currentRepo, pushList, frameworks });
    });

    await waitFor(() => expect(result.current.summary).not.toBeNull());
    expect(window.fetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  describe('when loading fails', () => {
    const props = () => ({
      selectedJob: makeJob(),
      currentRepo,
      pushList: [{ id: 10, revision: 'abc123' }],
      frameworks,
    });

    it('shows no bug suggestions when their request fails', async () => {
      BugSuggestionsModel.get.mockRejectedValue(new Error('boom'));

      const { result } = renderJobDetails(props());

      await waitFor(() => expect(result.current.bugSuggestions).toEqual([]));
      expect(result.current.bugSuggestionsLoading).toBe(false);
    });

    it('leaves the bug suggestions untouched when their request is aborted', async () => {
      const abortError = new Error('aborted');
      abortError.name = 'AbortError';
      BugSuggestionsModel.get.mockRejectedValue(abortError);

      const { result } = renderJobDetails(props());

      await waitFor(() => expect(result.current.panelLoading).toBe(false));
      await act(async () => {});

      // Whatever aborted the request owns the state from here.
      expect(result.current.bugSuggestions).toBeNull();
      expect(result.current.bugSuggestionsLoading).toBe(true);
    });

    it('stops every loading state when the job itself cannot be loaded', async () => {
      const consoleErrorSpy = jest
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const error = new Error('boom');
      JobModel.get.mockRejectedValue(error);

      const { result } = renderJobDetails(props());

      await waitFor(() =>
        expect(consoleErrorSpy).toHaveBeenCalledWith(
          'Error loading job details:',
          error,
        ),
      );
      await waitFor(() =>
        expect(result.current.bugSuggestionsLoading).toBe(false),
      );
      expect(result.current.panelLoading).toBe(false);
      expect(result.current.jobArtifactsLoading).toBe(false);
      // The job as the push list has it is still shown.
      expect(result.current.selectedJobFull.id).toBe(1);
      expect(result.current.jobDetails).toEqual([]);

      consoleErrorSpy.mockRestore();
    });
  });

  it('does not refetch when the selected job and push list only change identity (poll)', async () => {
    const jobA = makeJob();
    const pushList = [{ id: 10, revision: 'abc123' }];

    const { result, rerender } = renderJobDetails({
      selectedJob: jobA,
      currentRepo,
      pushList,
      frameworks,
    });

    await waitFor(() => expect(result.current.jobDetails).toHaveLength(1));
    expect(JobModel.get).toHaveBeenCalledTimes(1);

    // Simulate a poll cycle: same job data, new object identities
    await act(async () => {
      rerender({
        selectedJob: { ...jobA },
        currentRepo,
        pushList: [...pushList],
        frameworks,
      });
    });

    // Wait past the debounce window to catch any scheduled reload
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 300);
      });
    });

    expect(JobModel.get).toHaveBeenCalledTimes(1);
    expect(getData).toHaveBeenCalledTimes(1);
  });

  it('refetches when a meaningful job field changes (job completes)', async () => {
    const jobA = makeJob({ state: 'running', result: 'unknown' });
    const pushList = [{ id: 10, revision: 'abc123' }];

    const { result, rerender } = renderJobDetails({
      selectedJob: jobA,
      currentRepo,
      pushList,
      frameworks,
    });

    await waitFor(() => expect(result.current.jobDetails).toHaveLength(1));
    expect(JobModel.get).toHaveBeenCalledTimes(1);

    await act(async () => {
      rerender({
        selectedJob: makeJob({ state: 'completed', result: 'testfailed' }),
        currentRepo,
        pushList,
        frameworks,
      });
    });

    // Same job id, so the reload is debounced
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 300);
      });
    });

    expect(JobModel.get).toHaveBeenCalledTimes(2);
  });
});

describe('fetchTaskData', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('returns defaults without args and does not mark expired', async () => {
    expect(await fetchTaskData(null, null)).toEqual({
      testGroups: [],
      taskQueueId: null,
      dependencies: [],
      abSideNames: null,
      taskExpired: false,
    });
  });

  it('marks taskExpired when the Taskcluster task lookup fails', async () => {
    Queue.mockImplementationOnce(() => ({
      task: jest.fn().mockRejectedValue(new Error('404: task not found')),
    }));

    const result = await fetchTaskData('EXPIRED_TASK_ID', 'https://tc.example');

    expect(result).toEqual({
      testGroups: [],
      taskQueueId: null,
      dependencies: [],
      abSideNames: null,
      taskExpired: true,
    });
  });

  it('returns task data with taskExpired false on success', async () => {
    Queue.mockImplementationOnce(() => ({
      task: jest.fn().mockResolvedValue({
        taskQueueId: 'gecko-3/b-linux',
        dependencies: ['BUILD_TASK', 'DOCKER_TASK'],
        payload: { env: {} },
      }),
    }));

    const result = await fetchTaskData('LIVE_TASK', 'https://tc.example');

    expect(result).toEqual({
      testGroups: [],
      taskQueueId: 'gecko-3/b-linux',
      dependencies: ['BUILD_TASK', 'DOCKER_TASK'],
      abSideNames: null,
      taskExpired: false,
    });
  });

  it('returns browser names for A/B tasks comparing different browsers', async () => {
    Queue.mockImplementationOnce(() => ({
      task: jest.fn().mockResolvedValue({
        payload: {
          env: {
            RAPTOR_AB_CONFIG: JSON.stringify({
              runs: {
                base: { browser: 'custom-car' },
                new: { browser: 'firefox' },
              },
            }),
          },
        },
      }),
    }));

    const result = await fetchTaskData('AB_TASK', 'https://tc.example');

    expect(result.abSideNames).toEqual(['Chrome', 'Firefox']);
  });
});
