import React, { useEffect, useRef, useState } from 'react';
import PropTypes from 'prop-types';
import { Button, Dropdown } from 'react-bootstrap';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faChartBar } from '@fortawesome/free-regular-svg-icons';
import {
  faEllipsisH,
  faRedo,
  faThumbtack,
  faTimesCircle,
  faCrosshairs,
  faGaugeHigh,
} from '@fortawesome/free-solid-svg-icons';

import {
  geckoProfileTaskName,
  sxsTaskName,
  thEvents,
} from '../../../helpers/constants';
import { triggerTask } from '../../../helpers/performance';
import { formatTaskclusterError } from '../../../helpers/errorMessage';
import {
  isReftest,
  isPerfTest,
  canConfirmFailure,
  confirmFailure,
  findJobInstance,
} from '../../../helpers/job';
import {
  getInspectTaskUrl,
  getReftestUrl,
  getPerfAnalysisUrl,
  isResourceUsageProfile,
} from '../../../helpers/url';
import JobModel from '../../../models/job';
import TaskclusterModel from '../../../models/taskcluster';
import CustomJobActions from '../../CustomJobActions';
import { pinJob } from '../../../shared/stores/pinnedJobsStore';
import { notify } from '../../../shared/stores/notificationStore';
import { getAction } from '../../../helpers/taskcluster';
import { checkRootUrl } from '../../../taskcluster-auth-callback/constants';
import {
  usePushesStore,
  markPushActive,
} from '../../../shared/stores/pushesStore';

import LogUrls from './LogUrls';

function ActionBar({
  user,
  selectedJobFull,
  logParseStatus,
  jobLogUrls = [],
  jobDetails = [],
  currentRepo,
  isTryRepo,
  logViewerUrl = null,
  logViewerFullUrl = null,
  taskExpired = false,
}) {
  const [customJobActionsShowing, setCustomJobActionsShowing] = useState(false);
  const decisionTaskMap = usePushesStore((state) => state.decisionTaskMap);

  const getResourceUsageProfile = () =>
    jobDetails.find((artifact) => isResourceUsageProfile(artifact.value));

  const canCancel = () =>
    selectedJobFull.state === 'pending' || selectedJobFull.state === 'running';

  const createGeckoProfile = async () => {
    if (taskExpired) {
      return undefined;
    }

    // Creates a new job on this push; keep polling it.
    markPushActive(selectedJobFull.push_id);

    return triggerTask(
      selectedJobFull,
      notify,
      decisionTaskMap,
      currentRepo,
      geckoProfileTaskName,
    );
  };

  const createSideBySide = async () => {
    if (taskExpired) {
      return;
    }

    // Creates a new job on this push; keep polling it.
    markPushActive(selectedJobFull.push_id);

    await triggerTask(
      selectedJobFull,
      notify,
      decisionTaskMap,
      currentRepo,
      sxsTaskName,
    );
  };

  const retriggerJob = async (jobs) => {
    // The retrigger keyboard shortcut and jobRetrigger event can reach this
    // even though the button is disabled, so guard here too.
    if (taskExpired) {
      return;
    }

    // Spin the retrigger button when retriggers happen
    document
      .querySelector('#retrigger-btn > svg')
      .classList.remove('action-bar-spin');
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        document
          .querySelector('#retrigger-btn > svg')
          .classList.add('action-bar-spin');
      });
    });

    JobModel.retrigger(jobs, currentRepo, notify, 1, decisionTaskMap);

    // Keep polling these pushes for the newly created jobs even if they
    // otherwise looked complete.
    jobs.forEach((job) => markPushActive(job.push_id));
  };

  const backfillJob = async () => {
    if (!canBackfill()) {
      return;
    }

    if (!selectedJobFull.id) {
      notify('Job not yet loaded for backfill', 'warning');
      return;
    }

    const { id: decisionTaskId } = decisionTaskMap[selectedJobFull.push_id];

    // Backfill creates new jobs on this push; keep polling it.
    markPushActive(selectedJobFull.push_id);

    TaskclusterModel.load(decisionTaskId, selectedJobFull, currentRepo).then(
      (results) => {
        try {
          const backfilltask = getAction(results.actions, 'backfill');

          return TaskclusterModel.submit({
            action: backfilltask,
            decisionTaskId,
            taskId: results.originalTaskId,
            input: {},
            staticActionVariables: results.staticActionVariables,
            currentRepo,
          }).then(
            () => {
              notify(
                'Request sent to backfill job via actions.json',
                'success',
              );
            },
            (e) => {
              // The full message is too large to fit in a Treeherder
              // notification box.
              notify(formatTaskclusterError(e), 'danger', { sticky: true });
            },
          );
        } catch (e) {
          notify(formatTaskclusterError(e), 'danger', { sticky: true });
        }
      },
    );
  };

  const handleConfirmFailure = async () => {
    if (taskExpired) {
      return;
    }

    confirmFailure(selectedJobFull, notify, decisionTaskMap, currentRepo);

    // Confirming a failure retriggers the job; keep polling this push.
    markPushActive(selectedJobFull.push_id);
  };

  // Can we backfill? Excludes 'try' repos and tasks whose Taskcluster
  // definition has expired (backfill needs a live task definition).
  const canBackfill = () => !isTryRepo && !taskExpired;

  const backfillButtonTitle = () => {
    let title = '';

    if (isTryRepo) {
      title = title.concat('backfill not available in this repository');
    }

    if (taskExpired) {
      title = title.concat(
        title ? ' / ' : '',
        'Taskcluster task expired — backfill unavailable',
      );
    }

    if (title === '') {
      title =
        'Trigger jobs of this type on prior pushes ' +
        'to fill in gaps where the job was not run';
    } else {
      // Cut off trailing '/ ' if one exists, capitalize first letter
      title = title.replace(/\/ $/, '');
      title = title.replace(/^./, (l) => l.toUpperCase());
    }
    return title;
  };

  const createInteractiveTask = async () => {
    if (taskExpired) {
      return;
    }

    const { id: decisionTaskId } = decisionTaskMap[selectedJobFull.push_id];
    const results = await TaskclusterModel.load(
      decisionTaskId,
      selectedJobFull,
      currentRepo,
    );

    try {
      const interactiveTask = getAction(results.actions, 'create-interactive');

      if (user.email === '') {
        notify('Please login before creating an interactive task');
        return;
      }

      await TaskclusterModel.submit({
        action: interactiveTask,
        decisionTaskId,
        taskId: results.originalTaskId,
        input: {
          notify: user.email,
        },
        staticActionVariables: results.staticActionVariables,
        currentRepo,
      });

      notify(
        `Request sent to create an interactive job via actions.json.
          You will soon receive an email containing a link to interact with the task.`,
        'success',
      );
    } catch (e) {
      // The full message is too large to fit in a Treeherder
      // notification box.
      notify(formatTaskclusterError(e), 'danger', { sticky: true });
    }
  };

  const cancelJobs = (jobs) => {
    JobModel.cancel(
      jobs.filter(({ state }) => state === 'pending' || state === 'running'),
      currentRepo,
      notify,
      decisionTaskMap,
    );
  };

  const cancelJob = () => {
    cancelJobs([selectedJobFull]);
  };

  const toggleCustomJobActions = () => {
    if (taskExpired) {
      return;
    }

    setCustomJobActionsShowing((showing) => !showing);
  };

  // Open the logviewer and provide notifications if it isn't available
  const onOpenLogviewer = () => {
    switch (logParseStatus) {
      case 'pending':
        notify('Log parsing in progress, log viewer not yet available');
        break;
      case 'failed':
        notify('Log parsing has failed, log viewer is unavailable', 'warning');
        break;
      case 'skipped-size':
        notify('Log parsing was skipped, log viewer is unavailable', 'warning');
        break;
      case 'unavailable':
        notify('No logs available for this job');
        break;
      case 'parsed':
        document.querySelector('.logviewer-btn').click();
    }
  };

  // Open the raw log and provide notifications if it isn't available
  const onOpenRawLog = () => {
    const rawLogButton = document.querySelector('.rawlog-btn');

    if (rawLogButton) {
      rawLogButton.click();
    } else {
      notify('No logs available for this job');
    }
  };

  // Open the gecko profile and provide notifications if it isn't available
  const onOpenGeckoProfile = () => {
    const resourceUsageProfile = getResourceUsageProfile();

    if (resourceUsageProfile) {
      window.open(
        getPerfAnalysisUrl(resourceUsageProfile.url, selectedJobFull),
        '_blank',
      );
    } else {
      notify('No resource usage profile available for this job');
    }
  };

  const onRetriggerJob = (event) => {
    retriggerJob([event.detail.job]);
  };

  // The window listeners are registered once and call through this ref, so
  // they always see the latest props and store values (jobDetails,
  // decisionTaskMap and taskExpired all arrive async after selection).
  const handlersRef = useRef();
  handlersRef.current = {
    onOpenLogviewer,
    onOpenRawLog,
    onOpenGeckoProfile,
    onRetriggerJob,
  };

  useEffect(() => {
    const listeners = {
      [thEvents.openLogviewer]: (event) =>
        handlersRef.current.onOpenLogviewer(event),
      [thEvents.openRawLog]: (event) => handlersRef.current.onOpenRawLog(event),
      [thEvents.openGeckoProfile]: (event) =>
        handlersRef.current.onOpenGeckoProfile(event),
      [thEvents.jobRetrigger]: (event) =>
        handlersRef.current.onRetriggerJob(event),
    };

    Object.entries(listeners).forEach(([name, listener]) =>
      window.addEventListener(name, listener),
    );

    return () => {
      Object.entries(listeners).forEach(([name, listener]) =>
        window.removeEventListener(name, listener),
      );
    };
  }, []);

  const resourceUsageProfile = getResourceUsageProfile();
  const expiredTitleSuffix = taskExpired
    ? ' (unavailable — Taskcluster task expired)'
    : '';

  // For running tasks, fall back to the live.log artifact for raw log only.
  let rawLogUrls = jobLogUrls;
  if (selectedJobFull.state === 'running' && jobDetails && !jobLogUrls.length) {
    const liveLog = jobDetails.find((detail) =>
      detail.value.includes('live.log'),
    );
    if (liveLog) {
      rawLogUrls = [{ url: liveLog.url, name: 'live.log', id: 'live' }];
    }
  }

  return (
    <div id="actionbar">
      <nav className="navbar navbar-dark details-panel-navbar">
        <ul className="nav actionbar-nav">
          <LogUrls
            logUrls={jobLogUrls}
            rawLogUrls={rawLogUrls}
            logViewerUrl={logViewerUrl}
            logViewerFullUrl={logViewerFullUrl}
            taskExpired={taskExpired}
          />
          <li className="th-desktop-only">
            <Button
              id="pin-job-btn"
              title="Add this job to the pinboard"
              className="actionbar-nav-btn bg-transparent border-0"
              onClick={() => pinJob(selectedJobFull)}
            >
              <FontAwesomeIcon icon={faThumbtack} title="Pin job" />
            </Button>
          </li>
          <li>
            <Button
              id="retrigger-btn"
              title={`Retrigger job (r)${expiredTitleSuffix}`}
              className="actionbar-nav-btn bg-transparent border-0 icon-green"
              onClick={() => retriggerJob([selectedJobFull])}
              disabled={taskExpired}
            >
              <FontAwesomeIcon icon={faRedo} />
            </Button>
          </li>
          {resourceUsageProfile &&
            // not shown at the same time as the reftest analyzer to avoid running out of space.
            !isReftest(selectedJobFull) && (
              <li className="th-desktop-only">
                <a
                  title="Show the resource usage profile in the Firefox Profiler (g)"
                  className="actionbar-nav-btn btn"
                  target="_blank"
                  rel="noopener noreferrer"
                  href={getPerfAnalysisUrl(
                    resourceUsageProfile.url,
                    selectedJobFull,
                  )}
                >
                  <FontAwesomeIcon icon={faGaugeHigh} />
                </a>
              </li>
            )}
          {isReftest(selectedJobFull) &&
            jobLogUrls.map((jobLogUrl) => (
              <li key={`reftest-${jobLogUrl.id}`} className="th-desktop-only">
                <a
                  title="Launch the Reftest Analyzer in a new window"
                  className="actionbar-nav-btn"
                  target="_blank"
                  rel="noopener noreferrer"
                  href={getReftestUrl(jobLogUrl.url)}
                >
                  <FontAwesomeIcon
                    icon={faChartBar}
                    title="Reftest analyzer"
                  />
                </a>
              </li>
            ))}
          <li className="th-desktop-only">
            <Button
              id="find-job-btn"
              title="Scroll to selection"
              className="actionbar-nav-btn bg-transparent border-0"
              onClick={() => findJobInstance(jobLogUrls[0]?.job_id, true)}
            >
              <FontAwesomeIcon icon={faCrosshairs} title="Find job instance" />
            </Button>
          </li>
          {canCancel() && (
            <li>
              <Button
                title={`Must be logged in to cancel a job${expiredTitleSuffix}`}
                className="bg-transparent border-0 actionbar-nav-btn hover-warning"
                onClick={() => cancelJob()}
                disabled={taskExpired}
              >
                <FontAwesomeIcon icon={faTimesCircle} title="Cancel job" />
              </Button>
            </li>
          )}
          <li className="ms-auto d-flex align-items-center">
            <Dropdown>
              <Dropdown.Toggle
                className="bg-transparent text-light border-0 pe-2 py-2 m-0 d-flex align-items-center"
                bsPrefix="btn"
              >
                <FontAwesomeIcon icon={faEllipsisH} title="Other job actions" />
              </Dropdown.Toggle>
              <Dropdown.Menu
                className="actionbar-menu dropdown-menu"
                align="start"
                style={{
                  zIndex: 10000,
                }}
                popperConfig={{
                  strategy: 'fixed',
                  modifiers: [
                    {
                      name: 'offset',
                      options: {
                        offset: [0, 4],
                      },
                    },
                    {
                      name: 'preventOverflow',
                      options: {
                        boundary: 'viewport',
                        padding: 8,
                      },
                    },
                    {
                      name: 'flip',
                      options: {
                        fallbackPlacements: ['bottom-end', 'top-end'],
                      },
                    },
                  ],
                }}
                renderOnMount
              >
                <Dropdown.Item
                  as="a"
                  id="backfill-btn"
                  className={`${!canBackfill() ? 'disabled' : ''}`}
                  title={backfillButtonTitle()}
                  onClick={() => !canBackfill() || backfillJob()}
                >
                  Backfill
                </Dropdown.Item>
                {selectedJobFull.task_id && (
                  <React.Fragment>
                    <Dropdown.Item
                      as="a"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ps-4"
                      href={getInspectTaskUrl(
                        selectedJobFull.task_id,
                        checkRootUrl(currentRepo.tc_root_url),
                        selectedJobFull.submit_timestamp,
                      )}
                    >
                      Inspect Task
                    </Dropdown.Item>
                    <Dropdown.Item
                      as="a"
                      className="py-2"
                      disabled={taskExpired}
                      title={
                        taskExpired
                          ? 'Taskcluster task expired — action unavailable'
                          : undefined
                      }
                      onClick={() => createInteractiveTask()}
                    >
                      Create Interactive Task
                    </Dropdown.Item>
                    {isPerfTest(selectedJobFull) && (
                      <Dropdown.Item
                        as="a"
                        className="py-2"
                        disabled={taskExpired}
                        title={
                          taskExpired
                            ? 'Taskcluster task expired — action unavailable'
                            : undefined
                        }
                        onClick={() => createGeckoProfile()}
                      >
                        Create Gecko Profile
                      </Dropdown.Item>
                    )}
                    {isPerfTest(selectedJobFull) &&
                      !selectedJobFull.hasSideBySide && (
                        <Dropdown.Item
                          as="a"
                          className="py-2"
                          disabled={taskExpired}
                          title={
                            taskExpired
                              ? 'Taskcluster task expired — action unavailable'
                              : undefined
                          }
                          onClick={() => createSideBySide()}
                        >
                          Generate side-by-side
                        </Dropdown.Item>
                      )}
                    {canConfirmFailure(selectedJobFull) && (
                      <Dropdown.Item
                        as="a"
                        className="py-2"
                        disabled={taskExpired}
                        title={
                          taskExpired
                            ? 'Taskcluster task expired — action unavailable'
                            : undefined
                        }
                        onClick={() => handleConfirmFailure()}
                      >
                        Confirm Test Failures
                      </Dropdown.Item>
                    )}
                    <Dropdown.Item
                      as="a"
                      onClick={() => toggleCustomJobActions()}
                      className="dropdown-item"
                      disabled={taskExpired}
                      title={
                        taskExpired
                          ? 'Taskcluster task expired — action unavailable'
                          : undefined
                      }
                    >
                      Custom Action...
                    </Dropdown.Item>
                  </React.Fragment>
                )}
              </Dropdown.Menu>
            </Dropdown>
          </li>
        </ul>
      </nav>
      {customJobActionsShowing && (
        <CustomJobActions
          job={selectedJobFull}
          pushId={selectedJobFull.push_id}
          currentRepo={currentRepo}
          toggle={toggleCustomJobActions}
        />
      )}
    </div>
  );
}

ActionBar.propTypes = {
  user: PropTypes.shape({}).isRequired,
  selectedJobFull: PropTypes.shape({}).isRequired,
  logParseStatus: PropTypes.string.isRequired,
  jobLogUrls: PropTypes.arrayOf(PropTypes.shape({})),
  jobDetails: PropTypes.arrayOf(PropTypes.shape({})),
  currentRepo: PropTypes.shape({}).isRequired,
  isTryRepo: PropTypes.bool,
  logViewerUrl: PropTypes.string,
  logViewerFullUrl: PropTypes.string,
  taskExpired: PropTypes.bool,
};

export default React.memo(ActionBar);
