import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import PropTypes from 'prop-types';
import countBy from 'lodash/countBy';
import { Button } from 'react-bootstrap';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faExclamationCircle,
  faTimes,
} from '@fortawesome/free-solid-svg-icons';
import { Link } from 'react-router';

import { alertStatusMap, endpoints } from '../perf-helpers/constants';
import {
  getApiUrl,
  getJobsUrl,
  getPerfCompareBaseSubtestsURL,
} from '../../helpers/url';
import { create } from '../../helpers/http';
import RepositoryModel from '../../models/repository';
import { displayNumber, getStatus } from '../perf-helpers/helpers';
import Clipboard from '../../shared/Clipboard';
import { toMercurialDateStr } from '../../helpers/display';
import JobModel from '../../models/job';
import PushModel from '../../models/push';
import TaskclusterModel from '../../models/taskcluster';
import { notify } from '../../shared/stores/notificationStore';
import { getAction } from '../../helpers/taskcluster';
import { formatTaskclusterError } from '../../helpers/errorMessage';
import {
  formatRequestedNote,
  useRequestedActions,
} from '../perf-helpers/requestedActions';
import {
  findActiveBackfill,
  previousPushTime,
  trackBackfill,
} from '../perf-helpers/backfillTracker';

const GraphTooltip = ({
  testData,
  infraAffectedData,
  user,
  updateData,
  projects = [],
  sharedBackfills = [],
  updateStateParams,
  lockTooltip,
  closeTooltip,
  datum,
  x,
  y,
  windowWidth,
}) => {
  const testDetails = testData.find(
    (item) => item.signature_id === datum.signature_id,
  );

  const isDatumAffected = infraAffectedData.has(datum.revision);

  const flotIndex = testDetails.data.findIndex((item) =>
    datum.dataPointId
      ? item.dataPointId === datum.dataPointId
      : item.pushId === datum.pushId,
  );
  const dataPointDetails = testDetails.data[flotIndex];

  const retriggers = countBy(testDetails.resultSetData, (resultSetId) =>
    resultSetId === datum.pushId ? 'retrigger' : 'original',
  );
  const retriggerNum = retriggers.retrigger - 1;
  const prevFlotDataPointIndex = flotIndex - 1;
  const value = dataPointDetails.y;

  const v0 =
    prevFlotDataPointIndex !== -1
      ? testDetails.data[prevFlotDataPointIndex].y
      : value;
  const deltaValue = value - v0;
  const deltaPercent = value / v0 - 1;
  let alert;
  let alertStatus;
  let isCommonAlert = false;
  let commonAlertStatus;

  if (dataPointDetails.alertSummary?.alerts) {
    alert = dataPointDetails.alertSummary.alerts.find(
      (alert) => alert.series_signature.id === testDetails.signature_id,
    );
  }

  if (datum.commonAlert) {
    isCommonAlert = true;
  }

  if (alert) {
    alertStatus =
      alert.status === alertStatusMap.acknowledged && testDetails.alertSummary
        ? getStatus(testDetails.alertSummary.status)
        : getStatus(alert.status, alertStatusMap);
  } else if (isCommonAlert) {
    commonAlertStatus = getStatus(datum.commonAlert.status);
  }

  const currentRepo = RepositoryModel.getRepo(
    testDetails.repository_name,
    projects,
  );

  let prevRevision;
  let prevPushId;
  let pushUrl;
  const originalDataPointIdx = testDetails.data.findIndex(
    (e) => e.revision === dataPointDetails.revision,
  );

  if (prevFlotDataPointIndex !== -1 && originalDataPointIdx > 0) {
    const prevDataPointIdx = originalDataPointIdx - 1;
    const repoModel = new RepositoryModel(currentRepo);

    prevRevision = testDetails.data[prevDataPointIdx].revision;
    prevPushId = testDetails.data[prevDataPointIdx].pushId;
    pushUrl = repoModel.getPushLogRangeHref({
      fromchange: prevRevision,
      tochange: dataPointDetails.revision,
    });
  }

  const { requested, markRequested, isPending, setPending } =
    useRequestedActions(testDetails.repository_name, dataPointDetails.jobId);
  const activeBackfill = findActiveBackfill(sharedBackfills, {
    jobId: dataPointDetails.jobId,
    signatureId: testDetails.signature_id,
    pushId: dataPointDetails.pushId,
  });
  const backfillBlocked = Boolean(
    requested.backfill || activeBackfill || isPending('backfill'),
  );
  const requestedNote = formatRequestedNote(requested, activeBackfill);

  // Only a clicked graph point displays the tooltip jobs hyperlink
  const [fetchedJob, setFetchedJob] = useState(null);
  const jobSearchStr =
    fetchedJob?.jobId === dataPointDetails.jobId ? fetchedJob.searchStr : '';

  useEffect(() => {
    if (!lockTooltip || !dataPointDetails.jobId) return;

    const controller = new AbortController();
    JobModel.get(
      testDetails.repository_name,
      dataPointDetails.jobId,
      controller.signal,
    )
      .then((job) =>
        setFetchedJob({
          jobId: dataPointDetails.jobId,
          searchStr: job.searchStr || '',
        }),
      )
      .catch(() => {});

    return () => controller.abort();
  }, [lockTooltip, dataPointDetails.jobId, testDetails.repository_name]);

  const jobsUrl = getJobsUrl({
    repo: testDetails.repository_name,
    revision: dataPointDetails.revision,
    selectedJob: dataPointDetails.jobId,
    group_state: 'expanded',
    ...(jobSearchStr ? { searchStr: jobSearchStr.split(' ') } : {}),
  });

  const createAlert = async () => {
    let data;
    let failureStatus;

    ({ data, failureStatus } = await create(getApiUrl(endpoints.alertSummary), {
      repository_id: testDetails.projectId,
      framework_id: testDetails.framework_id,
      push_id: dataPointDetails.pushId,
      prev_push_id: prevPushId,
    }));

    if (failureStatus) {
      return updateStateParams({
        errorMessages: [
          `Failed to create an alert summary for push ${dataPointDetails.push_id}: ${data}`,
        ],
      });
    }

    const newAlertSummaryId = data.alert_summary_id;
    ({ data, failureStatus } = await create(getApiUrl(endpoints.alert), {
      summary_id: newAlertSummaryId,
      signature_id: testDetails.signature_id,
    }));

    if (failureStatus) {
      updateStateParams({
        errorMessages: [
          `Failed to create an alert for alert summary ${newAlertSummaryId}: ${data}`,
        ],
      });
    }

    updateData(
      testDetails.signature_id,
      testDetails.projectId,
      newAlertSummaryId,
      flotIndex,
    );
  };

  const retriggerJob = async () => {
    if (!currentRepo) {
      notify(
        'Unknown repository for this data point; cannot retrigger.',
        'danger',
      );
      return;
    }
    const { jobId } = dataPointDetails;
    setPending({ action: 'retrigger', jobId });
    try {
      const job = await JobModel.get(currentRepo.name, jobId);
      // Only a retrigger Taskcluster accepted counts as requested.
      if (await JobModel.retrigger([job], currentRepo, notify, 1)) {
        markRequested('retrigger', jobId);
      }
    } catch (e) {
      notify(formatTaskclusterError(e), 'danger', { sticky: true });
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
    const { jobId, pushId, x: pointX } = dataPointDetails;
    const { signature_id: signatureId } = testDetails;
    const prevX = previousPushTime(
      [...testDetails.data, ...(testDetails.missingData || [])],
      pointX,
    );
    setPending({ action: 'backfill', jobId });
    try {
      const job = await JobModel.get(currentRepo.name, jobId);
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
    } catch (e) {
      notify(formatTaskclusterError(e), 'danger', { sticky: true });
    } finally {
      setPending(null);
    }
  };

  const tooltipRef = useRef(null);
  const [tooltipHeight, setTooltipHeight] = useState(0);

  useLayoutEffect(() => {
    if (!tooltipRef.current) return;

    const element = tooltipRef.current;

    const measure = () => {
      const h = element.getBoundingClientRect().height;
      // prevents setting 0 height and avoid re-render loop that cause flickering
      if (h && Math.abs(h - tooltipHeight) > 1) setTooltipHeight(h);
    };

    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => measure());
    ro.observe(element);

    return () => ro.disconnect();
  }, [tooltipHeight]);

  const verticalOffset = 10;
  const horizontalOffset = x >= 1275 && windowWidth <= 1825 ? 100 : 0;
  const effectiveHeight = tooltipHeight || 186;
  const centered = {
    x: x - 280 / 2 - horizontalOffset,
    y: y - effectiveHeight - verticalOffset,
  };

  return (
    <foreignObject width="100%" height="100%" x={centered.x} y={centered.y}>
      <div
        ref={tooltipRef}
        className={`graph-tooltip ${lockTooltip ? 'locked' : null}`}
        xmlns="http://www.w3.org/1999/xhtml"
        data-testid="graphTooltip"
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
            <p>
              {displayNumber(value)}
              {testDetails.measurementUnit && (
                <span> {testDetails.measurementUnit}</span>
              )}
              <span className="text-secondary">
                {testDetails.lowerIsBetter
                  ? ' (lower is better)'
                  : ' (higher is better)'}
              </span>
            </p>
            <p className="small">
              &Delta; {displayNumber(deltaValue.toFixed(1))} (
              {(100 * deltaPercent).toFixed(1)}%)
            </p>
            {isDatumAffected && (
              <p className="small text-warning">
                Could be affected by infra changes.
              </p>
            )}
          </div>

          <div>
            <span>
              <a href={pushUrl} target="_blank" rel="noopener noreferrer">
                {dataPointDetails.revision.slice(0, 12)}
              </a>{' '}
              {(dataPointDetails.jobId || prevRevision) && '('}
              {dataPointDetails.jobId && (
                <a href={jobsUrl} target="_blank" rel="noopener noreferrer">
                  job
                </a>
              )}
              {dataPointDetails.jobId && prevRevision && ', '}
              {prevRevision && (
                <a
                  href={getPerfCompareBaseSubtestsURL(
                    testDetails.repository_name,
                    prevRevision,
                    testDetails.repository_name,
                    dataPointDetails.revision,
                    testDetails.framework_id,
                    testDetails.parentSignature || testDetails.signature_id,
                    testDetails.parentSignature || testDetails.signature_id,
                  )}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  compare
                </a>
              )}
              {(dataPointDetails.jobId || prevRevision) && ') '}
              <Clipboard
                text={dataPointDetails.revision}
                description="Revision"
              />
            </span>
            {dataPointDetails.alertSummary && (
              <p>
                <Link
                  to={`/perfherder/alerts?id=${dataPointDetails.alertSummary.id}`}
                  target="_blank"
                >
                  <FontAwesomeIcon
                    className="text-warning"
                    icon={faExclamationCircle}
                    size="sm"
                  />
                  {` Alert # ${dataPointDetails.alertSummary.id}`}
                </Link>
                <span className="text-secondary">
                  {` - ${alertStatus} `}
                  {alert?.related_summary_id && (
                    <span>
                      {alert.related_summary_id !==
                      dataPointDetails.alertSummary.id
                        ? 'to'
                        : 'from'}
                      <Link
                        to={`/perfherder/alerts?id=${alert.related_summary_id}`}
                        target="_blank"
                        rel="noopener noreferrer"
                      >{` alert # ${alert.related_summary_id}`}</Link>
                    </span>
                  )}
                </span>
                <Clipboard
                  text={dataPointDetails.alertSummary.id.toString()}
                  description="Alert Summary id"
                />
              </p>
            )}
            {isCommonAlert && !dataPointDetails.alertSummary && (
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
            )}
            {!dataPointDetails.alertSummary && !dataPointDetails.commonAlert && prevPushId && (
              <p className="pt-2">
                {user.isStaff ? (
                  <Button
                    variant="outline-darker-info"
                    size="sm"
                    onClick={createAlert}
                  >
                    create alert
                  </Button>
                ) : (
                  <span>(log in as a sheriff to create)</span>
                )}
              </p>
            )}
            {dataPointDetails.jobId && (
              <p className="pt-2">
                {user.isStaff ? (
                  <>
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
                  </>
                ) : (
                  <span>(log in as a sheriff to backfill/retrigger)</span>
                )}
              </p>
            )}
            {requestedNote && (
              <p className="small text-info" data-testid="requestedNote">
                {requestedNote}
              </p>
            )}
            <p className="small text-white pt-2">
              {`Push time: ${toMercurialDateStr(dataPointDetails.x)}`}
            </p>
            <p className="small text-white pt-2">
              {`Trigger date: ${toMercurialDateStr(
                dataPointDetails.retrigger_time,
              )}`}
            </p>
            {Boolean(retriggerNum) && (
              <p className="small">{`Retriggers: ${retriggerNum}`}</p>
            )}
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

GraphTooltip.propTypes = {
  dataPoint: PropTypes.shape({}),
  testData: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  user: PropTypes.shape({}).isRequired,
  updateData: PropTypes.func.isRequired,
  projects: PropTypes.arrayOf(PropTypes.shape({})),
  sharedBackfills: PropTypes.arrayOf(PropTypes.shape({})),
};

export default GraphTooltip;
