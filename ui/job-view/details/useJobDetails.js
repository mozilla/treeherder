import { useState, useEffect, useRef, useCallback } from 'react';
import { Queue } from 'taskcluster-client-web';

import { thEvents } from '../../helpers/constants';
import { addAggregateFields } from '../../helpers/job';
import { getLogViewerUrl, getArtifactsUrl } from '../../helpers/url';
import { formatArtifacts } from '../../helpers/display';
import { getData } from '../../helpers/http';
import { prepareBugSuggestions } from '../../helpers/testSummary';
import BugJobMapModel from '../../models/bugJobMap';
import BugSuggestionsModel from '../../models/bugSuggestions';
import JobClassificationModel from '../../models/classification';
import JobModel from '../../models/job';
import JobLogUrlModel from '../../models/jobLogUrl';
import PerfSeriesModel from '../../models/perfSeries';
import { Perfdocs } from '../../perfherder/perf-helpers/perfdocs';
import {
  getCachedJobDetails,
  jobDetailsCacheKey,
  peekCachedJobDetails,
  setCachedJobDetails,
  updateCachedJobDetails,
} from './jobDetailsCache';
import useJobSummary from './useJobSummary';
import useLineBugSuggestions from './useLineBugSuggestions';

// Debounce delay for loading job details when rapidly switching jobs
const JOB_DETAILS_DEBOUNCE_MS = 200;

const AB_BROWSER_NAMES = { firefox: 'Firefox', 'custom-car': 'Chrome' };

// Returns the display names of the base and new sides of an A/B perf task.
// The names are the browsers if the two sides run different browsers, and
// null otherwise.
const getAbSideNames = (env) => {
  if (!env?.RAPTOR_AB_CONFIG) {
    return null;
  }
  try {
    const { runs } = JSON.parse(env.RAPTOR_AB_CONFIG);
    const browsers = [runs.base.browser, runs.new.browser];
    if (browsers[0] === browsers[1]) {
      return null;
    }
    return browsers.map((browser) => AB_BROWSER_NAMES[browser] || browser);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Error parsing RAPTOR_AB_CONFIG:', error);
    return null;
  }
};

export const fetchTaskData = async (taskId, rootUrl) => {
  let testGroups = [];
  let taskQueueId = null;
  let dependencies = [];
  let abSideNames = null;

  if (!taskId || !rootUrl) {
    return {
      testGroups,
      taskQueueId,
      dependencies,
      abSideNames,
      taskExpired: false,
    };
  }

  const queue = new Queue({ rootUrl });
  let taskDefinition;
  try {
    taskDefinition = await queue.task(taskId);
  } catch (error) {
    // Task definition may be unavailable (e.g. expired in Taskcluster).
    // Fall back to defaults so the rest of the details panel can still render,
    // and flag the task as expired so the UI can communicate the degraded state.
    // eslint-disable-next-line no-console
    console.error('Error fetching Taskcluster task definition:', error);
    return {
      testGroups,
      taskQueueId,
      dependencies,
      abSideNames,
      taskExpired: true,
    };
  }
  if (taskDefinition) {
    taskQueueId = taskDefinition.taskQueueId;
    dependencies = taskDefinition.dependencies || [];
    abSideNames = getAbSideNames(taskDefinition.payload.env);
    if (taskDefinition.payload.env?.MOZHARNESS_TEST_PATHS) {
      try {
        const testPathsData = JSON.parse(
          taskDefinition.payload.env.MOZHARNESS_TEST_PATHS,
        );
        const testGroupsData = Object.values(testPathsData);

        if (testGroupsData.length) {
          [testGroups] = testGroupsData;
        }
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error('Error parsing MOZHARNESS_TEST_PATHS:', error);
      }
    }
  }

  return {
    testGroups,
    taskQueueId,
    dependencies,
    abSideNames,
    taskExpired: false,
  };
};

const fetchClassifications = async (jobId, signal) => {
  const [classifications, bugs] = await Promise.all([
    JobClassificationModel.getList({ job_id: jobId }, signal),
    BugJobMapModel.getList({ job_id: jobId }, signal),
  ]);
  return { classifications, bugs };
};

const processPerfData = (rowOrResponse, repoName, frameworks) => {
  const jobData = !rowOrResponse.failureStatus
    ? rowOrResponse.data
    : rowOrResponse;

  if (jobData.failureStatus) {
    return [];
  }

  const mappedFrameworks = {};
  frameworks.forEach((element) => {
    mappedFrameworks[element.id] = element.name;
  });

  const perfJobDetail = jobData.data.map((performanceData) => {
    const signature = performanceData.signature_data;
    return {
      url: `/perfherder/graphs?series=${[
        repoName,
        signature.id,
        1,
        signature.frameworkId,
      ]}&selected=${[signature.id, performanceData.id]}`,
      shouldAlert: signature.should_alert,
      value: performanceData.value,
      measurementUnit: signature.measurementUnit,
      lowerIsBetter: signature.lowerIsBetter,
      title: signature.name,
      suite: signature.suite,
      options: signature.options.join(' '),
      frameworkName: mappedFrameworks[signature.frameworkId],
      perfdocs: new Perfdocs(
        mappedFrameworks[signature.frameworkId],
        signature.suite,
        signature.platform,
        signature.name,
      ),
    };
  });

  perfJobDetail.sort((a, b) => {
    // Sort perfJobDetails by value of shouldAlert in a particular order:
    // first true values, after that null values and then false.
    if (a.shouldAlert === true) return -1;
    if (a.shouldAlert === false) return 1;
    if (a.shouldAlert === null && b.shouldAlert === true) return 1;
    if (a.shouldAlert === null && b.shouldAlert === false) return -1;
    return 0;
  });

  return perfJobDetail;
};

// What the hook returns for a job nothing is loaded for. The arrays are
// shared, so their identity is the same on every render: useJobSummary and
// the tabs memoize on them.
const NO_ITEMS = [];
const EMPTY_PANEL = {
  job: null,
  jobDetails: NO_ITEMS,
  jobLogUrls: NO_ITEMS,
  logViewerUrl: null,
  logViewerFullUrl: null,
  perfJobDetail: NO_ITEMS,
  jobRevision: null,
  logParseStatus: 'unavailable',
  classifications: NO_ITEMS,
  testGroups: NO_ITEMS,
  bugs: NO_ITEMS,
  taskExpired: false,
};
const NOTHING_LOADED = { key: null, panel: null, bugSuggestions: null };

const COMM_REPOS = ['comm-autoland', 'comm-central', 'try-comm-central'];

// A request that is awaited late gets its outcome captured at creation: if an
// earlier await throws (the load is aborted), its rejection would otherwise
// escape as unhandled.
const settle = promise =>
  promise.then(
    value => ({ value }),
    error => ({ error }),
  );

/**
 * Everything the details panel shows of a job, bug suggestions aside, loaded
 * as a whole: the panel is rendered from one result rather than from requests
 * landing one after the other, each adding a tab or a row.
 *
 * @returns {Promise<{ panel: Object, complete: boolean }>} `complete` is
 *   false when part of it could not be loaded or is not final yet (a log
 *   still being parsed), in which case it is not worth caching.
 */
const loadPanel = async ({
  selectedJob,
  currentRepo,
  push,
  frameworks,
  signal,
}) => {
  const artifactsParams = {
    jobId: selectedJob.id,
    taskId: selectedJob.task_id,
    run: selectedJob.retry_id,
    rootUrl: currentRepo.tc_root_url,
  };

  const jobPromise =
    'logs' in selectedJob
      ? Promise.resolve(selectedJob)
      : JobModel.get(currentRepo.name, selectedJob.id, signal);
  const artifactsPromise = settle(
    getData(getArtifactsUrl(artifactsParams), signal),
  );
  const builtFromPromise = COMM_REPOS.includes(currentRepo.name)
    ? settle(
        getData(
          getArtifactsUrl({
            ...artifactsParams,
            artifactPath: 'public/build/built_from.json',
          }),
        ),
      )
    : null;
  const perfPromise = settle(
    PerfSeriesModel.getJobData(currentRepo.name, { job_id: selectedJob.id }),
  );

  const [jobResultData, jobLogUrlResult, taskData, classificationsResult] =
    await Promise.all([
      jobPromise,
      JobLogUrlModel.getList({ job_id: selectedJob.id }, signal),
      fetchTaskData(selectedJob.task_id, currentRepo.tc_root_url),
      fetchClassifications(selectedJob.id, signal),
    ]);
  const [artifactsResult, builtFromResult, perfResult] = await Promise.all([
    artifactsPromise,
    builtFromPromise,
    perfPromise,
  ]);

  const fullJob = {
    ...jobResultData,
    hasSideBySide: selectedJob.hasSideBySide,
    taskQueueId: taskData.taskQueueId,
    taskDependencies: taskData.dependencies,
    abSideNames: taskData.abSideNames,
  };
  addAggregateFields(fullJob);

  const jobLogUrls = jobLogUrlResult.filter(
    log => !log.name.endsWith('_json'),
  );
  const logViewerUrl = getLogViewerUrl(
    selectedJob.id,
    currentRepo.name,
    null,
    fullJob,
  );

  const artifactsLoaded =
    !artifactsResult.error && !artifactsResult.value.failureStatus;
  let jobDetails = artifactsLoaded
    ? formatArtifacts(
        artifactsResult.value.data?.artifacts || [],
        artifactsParams,
      )
    : [];
  if (builtFromResult?.value && !builtFromResult.value.failureStatus) {
    jobDetails = [...jobDetails, ...builtFromResult.value.data];
  }

  let perfJobDetail = [];
  let perfLoaded = !perfResult.error && !perfResult.value.failureStatus;
  if (perfLoaded) {
    try {
      perfJobDetail = processPerfData(
        perfResult.value,
        currentRepo.name,
        frameworks,
      );
    } catch {
      // The frameworks are not loaded yet, or the response has another shape.
      perfLoaded = false;
    }
  }

  return {
    panel: {
      job: fullJob,
      jobDetails,
      jobLogUrls,
      logViewerUrl,
      logViewerFullUrl: `${window.location.origin}${logViewerUrl}`,
      perfJobDetail,
      // A job resolved from the URL before its push has loaded carries its
      // revision itself (the jobs list API returns push_revision).
      jobRevision: push ? push.revision : selectedJob.push_revision || null,
      logParseStatus: jobLogUrls[0]?.parse_status || 'unavailable',
      classifications: classificationsResult.classifications,
      testGroups: taskData.testGroups,
      bugs: classificationsResult.bugs,
      taskExpired: taskData.taskExpired,
    },
    complete:
      artifactsLoaded &&
      perfLoaded &&
      !taskData.taskExpired &&
      // Bug suggestions and perf data both come out of the parsed log.
      jobLogUrls.every(log => log.parse_status !== 'pending'),
  };
};

/**
 * The classic failure summary data (`/bug_suggestions/`) of a job.
 *
 * @returns {Promise<?{ bugSuggestions: Array, complete: boolean }>} null when
 *   the request was aborted: whatever aborted it owns the state from there.
 */
const loadBugSuggestions = (jobId, signal) =>
  BugSuggestionsModel.get(jobId, signal).then(
    // An error answered as JSON resolves with its body rather than rejecting.
    result =>
      Array.isArray(result)
        ? { bugSuggestions: prepareBugSuggestions(result), complete: true }
        : { bugSuggestions: [], complete: false },
    error =>
      error.name === 'AbortError'
        ? null
        : { bugSuggestions: [], complete: false },
  );

// An entry is only good for the frameworks its perf data was named with: they
// arrive after the first job when that job is selected from the URL.
const cachedFor = (entry, frameworks) =>
  entry && entry.frameworks === frameworks ? entry : null;

/**
 * Custom hook for managing job details fetching with proper cleanup and debouncing.
 *
 * What it returns is derived from the selected job on every render: the data
 * loaded for another job is never returned, and neither is a blank in between
 * for a job that is in the session cache (see jobDetailsCache). While a job is
 * loading, `panelLoading` is true and `selectedJobFull` is the job as the push
 * list has it, which is enough to say which job the panel is about.
 *
 * @param {Object} selectedJob - The currently selected job from Redux
 * @param {Object} currentRepo - The current repository
 * @param {Array} pushList - List of pushes to find the job's push
 * @param {Array} frameworks - Performance frameworks for perf data processing
 * @returns {Object} - Job details state and loading flags
 */
function useJobDetails(selectedJob, currentRepo, pushList, frameworks) {
  // The last load to land, with the job it belongs to. Bug suggestions are
  // the classic failure summary data (`/bug_suggestions/`), fetched here so
  // they load in the background rather than when their section of the Summary
  // tab is opened. `null` means not yet loaded.
  const [loaded, setLoaded] = useState(NOTHING_LOADED);

  const previousJobIdRef = useRef(null);
  const isFirstLoadRef = useRef(true);

  // Latest push list, readable from the load effect without retriggering it.
  // The push list is replaced on every poll cycle; keying the effect on it
  // would refetch job details (and flicker the details panel) once a minute.
  const pushListRef = useRef(pushList);
  pushListRef.current = pushList;

  const jobId = selectedJob?.id ?? null;
  const key =
    jobId !== null && currentRepo
      ? jobDetailsCacheKey(currentRepo.name, jobId)
      : null;
  // Only a finished job is read from, or written to, the cache.
  const isFinal = selectedJob?.state === 'completed';

  const applyClassifications = useCallback(
    (jobKey, { classifications, bugs }, failureClassificationId) => {
      // The job is loaded once: when the push list says it was classified
      // since, the job of the panel is brought in line with it.
      const update = panel => ({
        ...panel,
        classifications,
        bugs,
        job:
          failureClassificationId == null
            ? panel.job
            : {
                ...panel.job,
                failure_classification_id: failureClassificationId,
              },
      });
      setLoaded(prev =>
        prev.key === jobKey && prev.panel
          ? { ...prev, panel: update(prev.panel) }
          : prev,
      );
      updateCachedJobDetails(jobKey, entry => ({
        ...entry,
        panel: update(entry.panel),
        failureClassificationId:
          failureClassificationId ?? entry.failureClassificationId,
      }));
    },
    [],
  );

  // Update classifications when the classification changed event fires
  const updateClassifications = useCallback(async () => {
    if (!key) return;

    try {
      applyClassifications(key, await fetchClassifications(jobId));
    } catch (error) {
      if (error.name !== 'AbortError') {
        // eslint-disable-next-line no-console
        console.error('Error updating classifications:', error);
      }
    }
  }, [key, jobId, applyClassifications]);

  // Listen for classification changed events
  useEffect(() => {
    window.addEventListener(
      thEvents.classificationChanged,
      updateClassifications,
    );

    return () => {
      window.removeEventListener(
        thEvents.classificationChanged,
        updateClassifications,
      );
    };
  }, [updateClassifications]);

  // Main effect for loading job details
  useEffect(() => {
    if (!selectedJob) {
      previousJobIdRef.current = null;
      isFirstLoadRef.current = true;
      return undefined;
    }
    if (!key) return undefined;

    // The first load of a job starts at once. Loading the selected job again
    // (it completed, it was classified) is debounced.
    const shouldDebounce =
      !isFirstLoadRef.current && previousJobIdRef.current === jobId;
    previousJobIdRef.current = jobId;
    isFirstLoadRef.current = false;

    const abortController = new AbortController();
    const { signal } = abortController;
    const failureClassificationId = selectedJob.failure_classification_id;

    const cached = isFinal
      ? cachedFor(getCachedJobDetails(key), frameworks)
      : null;
    if (cached) {
      // Already rendered from the cache. Holding it in state too keeps it on
      // screen once the entry is evicted or too old to be served.
      setLoaded(prev =>
        prev.key === key &&
        prev.panel === cached.panel &&
        prev.bugSuggestions === cached.bugSuggestions
          ? prev
          : { key, panel: cached.panel, bugSuggestions: cached.bugSuggestions },
      );
      // The one thing a job of the push list tells that the entry is behind
      // on: someone classified it since.
      if (cached.failureClassificationId !== failureClassificationId) {
        fetchClassifications(jobId, signal)
          .then(result => {
            if (signal.aborted) return;
            applyClassifications(key, result, failureClassificationId);
          })
          .catch(error => {
            if (error.name !== 'AbortError') {
              // eslint-disable-next-line no-console
              console.error('Error updating classifications:', error);
            }
          });
      }
      return () => abortController.abort();
    }

    const load = () => {
      const panelTask = loadPanel({
        selectedJob,
        currentRepo,
        push: pushListRef.current.find(p => p.id === selectedJob.push_id),
        frameworks,
        signal,
      }).catch(error => {
        if (error.name === 'AbortError') return null;
        // eslint-disable-next-line no-console
        console.error('Error loading job details:', error);
        return { panel: EMPTY_PANEL, complete: false, failed: true };
      });
      const bugSuggestionsTask = loadBugSuggestions(jobId, signal);

      // Until its own result lands, each half keeps what is on screen for
      // this job (it is being loaded again), or stays loading (a new job).
      panelTask.then(result => {
        if (!result || signal.aborted) return;
        setLoaded(prev => {
          const sameJob = prev.key === key;
          // A failed reload leaves the data already shown where it is.
          if (result.failed && sameJob && prev.panel) return prev;
          return {
            key,
            panel: result.panel,
            bugSuggestions: sameJob ? prev.bugSuggestions : null,
          };
        });
      });
      bugSuggestionsTask.then(result => {
        if (!result || signal.aborted) return;
        setLoaded(prev => ({
          key,
          panel: prev.key === key ? prev.panel : null,
          bugSuggestions: result.bugSuggestions,
        }));
      });

      Promise.all([panelTask, bugSuggestionsTask]).then(([panel, bugs]) => {
        if (signal.aborted || !isFinal) return;
        if (!panel?.complete || !bugs?.complete) return;
        setCachedJobDetails(key, {
          panel: panel.panel,
          bugSuggestions: bugs.bugSuggestions,
          failureClassificationId,
          frameworks,
        });
      });
    };

    let debounceTimer = null;
    if (shouldDebounce) {
      // Debounce for rapid job switching (e.g., keyboard navigation)
      debounceTimer = setTimeout(load, JOB_DETAILS_DEBOUNCE_MS);
    } else {
      load();
    }

    return () => {
      clearTimeout(debounceTimer);
      abortController.abort();
    };
    // We track the specific fields that should trigger a reload. The
    // selectedJob object itself is deliberately NOT a dependency: polling
    // replaces job objects with identical data, and refetching on identity
    // changes makes the details panel flicker.
  }, [
    selectedJob?.id,
    selectedJob?.state,
    selectedJob?.result,
    selectedJob?.failure_classification_id,
    currentRepo,
    frameworks,
  ]);

  // Derived during render, not in an effect: a job in the cache then paints
  // in the commit that selects it, and what was loaded for the job selected
  // before is never rendered under this one.
  const current = key && loaded.key === key ? loaded : null;
  const cached =
    key && isFinal ? cachedFor(peekCachedJobDetails(key), frameworks) : null;
  const panel = current?.panel ?? cached?.panel ?? null;
  const shown = panel ?? EMPTY_PANEL;
  const bugSuggestions =
    current?.bugSuggestions ?? cached?.bugSuggestions ?? null;
  const panelLoading = Boolean(key) && !panel;
  const bugSuggestionsLoading = Boolean(key) && bugSuggestions === null;

  // Summary tab data (`summary.jsonl`), loaded here rather than in the tab so
  // it survives tab switches and job reselection, and is cached per artifact.
  const { summary, summaryLoading, summaryError } = useJobSummary(
    selectedJob,
    shown.jobDetails,
  );
  const lineBugSuggestions = useLineBugSuggestions(
    selectedJob,
    summary,
    bugSuggestions,
    bugSuggestionsLoading,
  );

  return {
    // Until the job itself is loaded, the job of the push list stands in.
    selectedJobFull: key ? (shown.job ?? selectedJob) : null,
    jobDetails: shown.jobDetails,
    jobLogUrls: shown.jobLogUrls,
    panelLoading,
    // The artifacts are part of the panel: they land with the rest of it.
    jobArtifactsLoading: panelLoading,
    logViewerUrl: shown.logViewerUrl,
    logViewerFullUrl: shown.logViewerFullUrl,
    perfJobDetail: shown.perfJobDetail,
    jobRevision: shown.jobRevision,
    logParseStatus: shown.logParseStatus,
    classifications: shown.classifications,
    testGroups: shown.testGroups,
    bugs: shown.bugs,
    bugSuggestions,
    bugSuggestionsLoading,
    lineBugSuggestions,
    summary,
    summaryLoading,
    summaryError,
    taskExpired: shown.taskExpired,
  };
}

export default useJobDetails;
