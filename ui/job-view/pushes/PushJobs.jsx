import { useMemo, useCallback, memo } from 'react';
import PropTypes from 'prop-types';
import { useLocation } from 'react-router';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faSpinner } from '@fortawesome/free-solid-svg-icons';

import { getPushTableId } from '../../helpers/aggregateId';
import { findInstance } from '../../helpers/job';
import { getUrlParam } from '../../helpers/location';
import { getLogViewerUrl } from '../../helpers/url';
import JobModel from '../../models/job';
import { selectJobViaUrl } from '../../shared/stores/selectedJobStore';
import { togglePinJob } from '../../shared/stores/pinnedJobsStore';

import Platform from './Platform';

function PushJobs({
  push,
  repoName,
  filterModel,
  pushGroupState,
  runnableVisible,
  duplicateJobsVisible,
  groupCountsExpanded,
  platforms,
  variantPlatforms = [],
  toggleSelectedRunnableJob,
}) {
  const aggregateId = useMemo(
    () => getPushTableId(repoName, push.id, push.revision),
    [repoName, push.id, push.revision],
  );

  // Watch the URL so the variant section re-evaluates when the selection changes
  const location = useLocation();
  const selectedTaskRun = useMemo(
    () => new URLSearchParams(location.search).get('selectedTaskRun'),
    [location.search],
  );

  // Only show the variant heading when at least one of its jobs is visible.
  // Like Platform, the selected job stays visible even when filtered out.
  const hasVisibleVariantJobs = useMemo(
    () =>
      variantPlatforms.some((platform) =>
        platform.groups.some((group) =>
          group.jobs.some(
            (job) =>
              (filterModel.showJob(job) || job.task_run === selectedTaskRun) &&
              (job.state !== 'runnable' || runnableVisible),
          ),
        ),
      ),
    [variantPlatforms, filterModel, runnableVisible, selectedTaskRun],
  );

  const renderPlatform = (platform) => (
    <Platform
      platform={platform}
      filterModel={filterModel}
      pushGroupState={pushGroupState}
      key={`${platform.name}${platform.option}`}
      duplicateJobsVisible={duplicateJobsVisible}
      groupCountsExpanded={groupCountsExpanded}
      runnableVisible={runnableVisible}
      toggleSelectedRunnableJob={toggleSelectedRunnableJob}
    />
  );

  const selectJob = useCallback(
    (job, jobInstance) => {
      // URL-FIRST: Update the URL for persistence and state sync.
      // The URL change will trigger syncSelectionFromUrl in PushList,
      // which handles updating Redux state.
      selectJobViaUrl(job);

      // Also do an optimistic visual update for immediate feedback.
      // This ensures the selection appears instantly without waiting
      // for the URL sync round-trip.
      if (jobInstance?.setSelected) {
        // Deselect the currently selected job first
        const currentSelected = document.querySelector('.selected-job');
        if (currentSelected) {
          const currentJobId = currentSelected.getAttribute('data-job-id');
          const currentInstance = findInstance(currentSelected);
          if (currentInstance?.setSelected && currentJobId !== String(job.id)) {
            currentInstance.setSelected(false);
          }
        }
        // Select the new job
        jobInstance.setSelected(true);
      }
    },
    [selectJobViaUrl],
  );

  const handleLogViewerClick = useCallback(
    (jobId) => {
      // Open logviewer in a new window
      JobModel.get(repoName, jobId).then((data) => {
        if (data.logs.length > 0) {
          window.open(
            `${window.location.origin}${getLogViewerUrl(
              jobId,
              repoName,
              null,
              data,
            )}`,
          );
        }
      });
    },
    [repoName],
  );

  const handleRunnableClick = useCallback(
    (jobInstance) => {
      toggleSelectedRunnableJob(jobInstance.props.job.signature);
      jobInstance.toggleRunnableSelected();
    },
    [toggleSelectedRunnableJob],
  );

  const onJobClick = useCallback(
    (ev) => {
      const jobInstance = findInstance(ev.target);
      const selectedTaskRun = getUrlParam('selectedTaskRun');

      if (jobInstance?.props?.job) {
        const { job } = jobInstance.props;
        if (ev.metaKey || ev.ctrlKey) {
          // Pin job
          if (!selectedTaskRun) {
            selectJob(job, jobInstance);
          }
          togglePinJob(job);
        } else if (job && job.state === 'runnable') {
          // Toggle runnable
          handleRunnableClick(jobInstance);
        } else {
          selectJob(job, jobInstance);
        }
      }
    },
    [togglePinJob, selectJob, handleRunnableClick],
  );

  return (
    <div
      className="push-jobs-scroll"
      onClick={onJobClick}
      onAuxClick={(ev) => {
        if (ev.button === 1) {
          const job = findInstance(ev.target)?.props?.job;
          if (job) handleLogViewerClick(job.id);
        }
      }}
    >
      <table id={aggregateId} className="table-hover">
        <tbody>
          {platforms ? (
            platforms.map(renderPlatform)
          ) : (
            <tr>
              <td>
                <FontAwesomeIcon
                  icon={faSpinner}
                  pulse
                  className="th-spinner"
                  title="Loading..."
                />
              </td>
            </tr>
          )}
        </tbody>
        {hasVisibleVariantJobs && (
          <tbody data-testid="manifest-variant-jobs">
            <tr>
              <td
                colSpan={2}
                className="manifest-variant-heading"
                title="These jobs ran a different set of test manifests than the scheduled job with the same name (for example, backfills), so their results are not compared with it."
              >
                Different test manifests
              </td>
            </tr>
            {variantPlatforms.map(renderPlatform)}
          </tbody>
        )}
      </table>
    </div>
  );
}

PushJobs.propTypes = {
  toggleSelectedRunnableJob: PropTypes.func.isRequired,
  repoName: PropTypes.string.isRequired,
  push: PropTypes.shape({
    id: PropTypes.number,
    revision: PropTypes.string,
  }).isRequired,
  pushGroupState: PropTypes.string.isRequired,
  runnableVisible: PropTypes.bool.isRequired,
  duplicateJobsVisible: PropTypes.bool.isRequired,
  groupCountsExpanded: PropTypes.bool.isRequired,
  platforms: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  variantPlatforms: PropTypes.arrayOf(PropTypes.shape({})),
  filterModel: PropTypes.shape({}).isRequired,
};

export default memo(PushJobs);
