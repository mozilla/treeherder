import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import PropTypes from 'prop-types';
import { Button } from 'react-bootstrap';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faExclamationCircle,
  faTimes,
} from '@fortawesome/free-solid-svg-icons';
import { Link } from 'react-router';

import { getJobsUrl, getPerfCompareBaseURL } from '../../helpers/url';
import { getStatus } from '../perf-helpers/helpers';
import { notify } from '../../shared/stores/notificationStore';
import { formatTaskclusterError } from '../../helpers/errorMessage';
import { toMercurialDateStr } from '../../helpers/display';
import RepositoryModel from '../../models/repository';
import JobModel from '../../models/job';
import PushModel from '../../models/push';
import TaskclusterModel from '../../models/taskcluster';
import { getAction } from '../../helpers/taskcluster';
import Clipboard from '../../shared/Clipboard';
import {
  formatRequestedNote,
  useRequestedActions,
} from '../perf-helpers/requestedActions';
import {
  findActiveBackfill,
  findQueuedJob,
  previousPushTime,
  trackBackfill,
} from '../perf-helpers/backfillTracker';

const STATUS_DISPLAY = {
  failed: { label: 'Job failed', className: 'text-danger' },
  in_progress: {
    label: 'Jobs queued or running — no backfill needed',
    className: 'text-info',
  },
  not_run: { label: 'Job not run', className: 'text-warning' },
};

const TOOLTIP_WIDTH = 280;
const TOOLTIP_FALLBACK_HEIGHT = 186; // approximate height before first measurement
const CHART_RIGHT_EDGE_THRESHOLD = 1275; // x-coord where tooltip clips the chart edge
const NARROW_WINDOW_MAX = 1825; // window width where clipping occurs
const HORIZONTAL_NUDGE = 100; // px to shift left to avoid right-edge clip

const MissingJobTooltip = ({
  testData,
  user,
  projects = [],
  sharedBackfills = [],
  lockTooltip,
  closeTooltip,
  datum,
  x,
  y,
  windowWidth,
}) => {
  const tooltipRef = useRef(null);
  const [tooltipHeight, setTooltipHeight] = useState(0);
  const prevHeightRef = useRef(0);
  const { requested, markRequested, isPending, setPending } =
    useRequestedActions(datum.repository_name, datum.jobId);
  const activeBackfill = findActiveBackfill(sharedBackfills, {
    jobId: datum.jobId,
    signatureId: datum.signature_id,
    pushId: datum.pushId,
  });
  const backfillBlocked = Boolean(
    requested.backfill || activeBackfill || isPending('backfill'),
  );
  const requestedNote = formatRequestedNote(requested, activeBackfill);

  const testDetails = testData.find(
    (item) => item.signature_id === datum.signature_id,
  );

  useLayoutEffect(() => {
    if (!tooltipRef.current) return;

    const element = tooltipRef.current;

    const measure = () => {
      const measuredHeight = element.getBoundingClientRect().height;
      if (measuredHeight && Math.abs(measuredHeight - prevHeightRef.current) > 1) {
        prevHeightRef.current = measuredHeight;
        setTooltipHeight(measuredHeight);
      }
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => measure());
    ro.observe(element);

    return () => ro.disconnect();
  }, []);

  // Merge real and missing data points into one chronological list so we can
  // find the revision that immediately precedes this missing point (used for
  // the pushlog range link and the compare URL).
  const allPoints = useMemo(
    () => {
      if (!testDetails) return [];
      return [
        ...testDetails.data.map((dataPoint) => ({ revision: dataPoint.revision, x: dataPoint.x })),
        ...(testDetails.missingData || []).map((dataPoint) => ({ revision: dataPoint.revision, x: dataPoint.x })),
      ].sort((pointA, pointB) => pointA.x - pointB.x);
    },
    [testDetails],
  );

  if (!testDetails) return null;

  const { label: statusLabel, className: statusClass } =
    STATUS_DISPLAY[datum.status] ?? STATUS_DISPLAY.not_run;

  const isCommonAlert = Boolean(datum.commonAlert);
  const commonAlertStatus = isCommonAlert
    ? getStatus(datum.commonAlert.status)
    : null;

  const currentRepo = RepositoryModel.getRepo(
    testDetails.repository_name,
    projects,
  );

  const currentIndex = allPoints.findIndex((point) => point.revision === datum.revision);
  const prevRevision = currentIndex > 0 ? allPoints[currentIndex - 1].revision : null;

  let pushUrl;
  if (prevRevision && currentRepo) {
    const repoModel = new RepositoryModel(currentRepo);
    pushUrl = repoModel.getPushLogRangeHref({
      fromchange: prevRevision,
      tochange: datum.revision,
    });
  }

  const jobsUrl = datum.jobId
    ? getJobsUrl({
        repo: datum.repository_name,
        revision: datum.revision,
        selectedJob: datum.jobId,
        group_state: 'expanded',
      })
    : getJobsUrl({
        repo: datum.repository_name,
        revision: datum.revision,
        group_state: 'expanded',
        searchStr: testDetails.name,
      });

  const compareUrl = prevRevision
    ? getPerfCompareBaseURL(
        testDetails.repository_name,
        prevRevision,
        testDetails.repository_name,
        datum.revision,
        testDetails.framework_id,
      )
    : null;

  // The status of this point may be minutes old: do not act on a failed
  // point when another run of the job is already queued or running.
  const isAlreadyQueued = async (job) => {
    const queued = await findQueuedJob(currentRepo.name, job);
    if (queued) {
      notify(
        'A run of this job is already queued or running on this push; no new request was sent.',
        'warning',
      );
    }
    return Boolean(queued);
  };

  const retriggerJob = async () => {
    if (!currentRepo) {
      notify(
        'Unknown repository for this data point; cannot retrigger.',
        'danger',
      );
      return;
    }
    const { jobId } = datum;
    setPending({ action: 'retrigger', jobId });
    try {
      const job = await JobModel.get(currentRepo.name, jobId);
      if (await isAlreadyQueued(job)) return;
      // Only a retrigger Taskcluster accepted counts as requested.
      if (await JobModel.retrigger([job], currentRepo, notify, 1)) {
        markRequested('retrigger', jobId);
      }
    } catch (error) {
      notify(formatTaskclusterError(error), 'danger', { sticky: true });
    } finally {
      setPending(null);
    }
  };

  const backfillJob = async () => {
    if (!currentRepo) {
      notify(
        'Unknown repository for this data point; cannot backfill.',
        'danger',
      );
      return;
    }
    if (currentRepo.is_try_repo) {
      notify('Backfill is not available for try repositories.', 'warning');
      return;
    }
    // Values of the clicked point: the tooltip may show another one when the
    // request ends.
    const { jobId, pushId, x: pointX, signature_id: signatureId } = datum;
    const prevX = previousPushTime(
      [...testDetails.data, ...(testDetails.missingData || [])],
      pointX,
    );
    setPending({ action: 'backfill', jobId });
    try {
      const job = await JobModel.get(currentRepo.name, jobId);
      if (await isAlreadyQueued(job)) return;
      const { id: decisionTaskId } = await PushModel.getDecisionTaskId(
        pushId,
        notify,
      );
      const results = await TaskclusterModel.load(
        decisionTaskId,
        job,
        currentRepo,
      );
      const backfilltask = getAction(results.actions, 'backfill');
      const actionTaskId = await TaskclusterModel.submit({
        action: backfilltask,
        decisionTaskId,
        taskId: results.originalTaskId,
        input: {},
        staticActionVariables: results.staticActionVariables,
        currentRepo,
      });
      notify('Request sent to backfill job via actions.json', 'success');
      markRequested('backfill', jobId);
      trackBackfill({
        repositoryName: currentRepo.name,
        signatureId,
        jobId,
        actionTaskId,
        x: pointX.getTime(),
        prevX,
      });
    } catch (error) {
      notify(formatTaskclusterError(error), 'danger', { sticky: true });
    } finally {
      setPending(null);
    }
  };

  const verticalOffset = 10;
  const horizontalOffset =
    x >= CHART_RIGHT_EDGE_THRESHOLD && windowWidth <= NARROW_WINDOW_MAX
      ? HORIZONTAL_NUDGE
      : 0;
  const effectiveHeight = tooltipHeight || TOOLTIP_FALLBACK_HEIGHT;
  const centered = {
    x: x - TOOLTIP_WIDTH / 2 - horizontalOffset,
    y: y - effectiveHeight - verticalOffset,
  };

  return (
    <foreignObject width="100%" height="100%" x={centered.x} y={centered.y}>
      <div
        ref={tooltipRef}
        className={`graph-tooltip ${lockTooltip ? 'locked' : ''}`}
        xmlns="http://www.w3.org/1999/xhtml"
        data-testid="missingJobTooltip"
      >
        <div className="body">
          <div className="position-relative m-0">
            <Button
              variant="outline-secondary"
              className="close position-absolute end-0 m-0 px-1 py-0"
              onClick={closeTooltip}
            >
              <FontAwesomeIcon
                className="pointer text-white"
                icon={faTimes}
                size="xs"
                title="close tooltip"
              />
            </Button>
          </div>
          <div>
            <p data-testid="repoName">({testDetails.repository_name})</p>
            <p className="small" data-testid="platform">
              {testDetails.platform}
            </p>
          </div>
          <div>
            <p className={`small ${statusClass}`}>{statusLabel}</p>
          </div>
          {isCommonAlert && (
            <div>
              <p>
                <Link
                  to={`/perfherder/alerts?id=${datum.commonAlert.id}`}
                  target="_blank"
                >
                  <FontAwesomeIcon
                    className="text-warning"
                    icon={faExclamationCircle}
                    size="sm"
                  />
                  {` Alert # ${datum.commonAlert.id}`}
                </Link>
                <span className="text-secondary">{` - ${commonAlertStatus} `}</span>
                <Clipboard
                  text={datum.commonAlert.id.toString()}
                  description="Alert Summary id"
                />
                <p className="small text-danger">Common alert</p>
              </p>
            </div>
          )}
          <div>
            <span>
              <a href={pushUrl} target="_blank" rel="noopener noreferrer">
                {datum.revision.slice(0, 12)}
              </a>{' '}
              {'('}
              <a href={jobsUrl} target="_blank" rel="noopener noreferrer">
                job
              </a>
              {prevRevision && ', '}
              {prevRevision && (
                <a href={compareUrl} target="_blank" rel="noopener noreferrer">
                  compare
                </a>
              )}
              {') '}
              <Clipboard text={datum.revision} description="Revision" />
            </span>
            {datum.jobId && user.isStaff && (
              <p className="pt-2">
                <Button
                  variant="outline-darker-info"
                  size="sm"
                  onClick={retriggerJob}
                  disabled={isPending('retrigger')}
                >
                  retrigger
                </Button>{' '}
                <Button
                  variant="outline-darker-info"
                  size="sm"
                  onClick={backfillJob}
                  disabled={backfillBlocked}
                  title={
                    backfillBlocked
                      ? 'A backfill of this job is already requested or running'
                      : undefined
                  }
                >
                  backfill
                </Button>
              </p>
            )}
            {requestedNote && (
              <p className="small text-info" data-testid="requestedNote">
                {requestedNote}
              </p>
            )}
            <p className="small text-white pt-2">
              {`Push time: ${toMercurialDateStr(datum.x)}`}
            </p>
          </div>
        </div>
        <div
          className="tip"
          style={{ transform: `translateX(${horizontalOffset}px)` }}
        />
      </div>
    </foreignObject>
  );
};

MissingJobTooltip.propTypes = {
  testData: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  user: PropTypes.shape({}).isRequired,
  projects: PropTypes.arrayOf(PropTypes.shape({})),
  sharedBackfills: PropTypes.arrayOf(PropTypes.shape({})),
  lockTooltip: PropTypes.bool.isRequired,
  closeTooltip: PropTypes.func.isRequired,
  datum: PropTypes.shape({}).isRequired,
  x: PropTypes.number.isRequired,
  y: PropTypes.number.isRequired,
  windowWidth: PropTypes.number.isRequired,
};

export default MissingJobTooltip;
