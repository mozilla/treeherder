import PropTypes from 'prop-types';
import React, { useState, useEffect, useCallback, useRef } from 'react';

import { thSimplePlatforms } from '../../helpers/constants';
import { getUrlParam } from '../../helpers/location';

import JobsAndGroups from './JobsAndGroups';

function PlatformName({ title }) {
  return (
    <td className="platform">
      <span title={title}>{title}</span>
    </td>
  );
}

PlatformName.propTypes = {
  title: PropTypes.string.isRequired,
};

function Platform({
  platform,
  filterModel,
  pushGroupState,
  duplicateJobsVisible,
  groupCountsExpanded,
  runnableVisible,
  toggleSelectedRunnableJob,
}) {
  const [filteredPlatform, setFilteredPlatform] = useState(platform);

  const filter = useCallback(
    (selectedTaskRun) => {
      const newFilteredPlatform = { ...platform };

      newFilteredPlatform.visible = false;
      newFilteredPlatform.groups.forEach((group) => {
        group.visible = false;
        group.jobs.forEach((job) => {
          job.visible =
            filterModel.showJob(job) || job.task_run === selectedTaskRun;
          if (job.state === 'runnable') {
            job.visible = job.visible && runnableVisible;
          }
          job.selected = selectedTaskRun
            ? job.task_run === selectedTaskRun
            : false;
          if (job.visible) {
            newFilteredPlatform.visible = true;
            group.visible = true;
          }
        });
      });
      setFilteredPlatform(newFilteredPlatform);
    },
    [platform, filterModel, runnableVisible],
  );

  // The job buttons get this callback as a prop, so it must keep the same
  // identity when the platform's jobs or the filters change.  Otherwise
  // every button of the push would re-render each time one of its jobs is
  // updated.
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const filterCb = useCallback((selectedTaskRun) => {
    filterRef.current(selectedTaskRun);
  }, []);

  // Re-filter when the jobs or the filters change.  ``filter`` changes
  // exactly when one of its inputs does.
  useEffect(() => {
    filter(getUrlParam('selectedTaskRun'));
  }, [filter]);

  const suffix =
    (thSimplePlatforms.includes(filteredPlatform.name) &&
      filteredPlatform.option === 'opt') ||
    filteredPlatform.name.includes('Shippable') ||
    filteredPlatform.name.includes('DevEdition') ||
    ['asan', 'tsan', 'ccov', 'nightlyasrelease'].some((type) =>
      filteredPlatform.name.toLowerCase().includes(type),
    )
      ? ''
      : ` ${filteredPlatform.option}`;
  const title = `${filteredPlatform.name}${suffix}`;

  return filteredPlatform.visible ? (
    <tr key={title}>
      <PlatformName title={title} />
      <JobsAndGroups
        groups={filteredPlatform.groups}
        filterPlatformCb={filterCb}
        filterModel={filterModel}
        pushGroupState={pushGroupState}
        duplicateJobsVisible={duplicateJobsVisible}
        groupCountsExpanded={groupCountsExpanded}
        runnableVisible={runnableVisible}
        toggleSelectedRunnableJob={toggleSelectedRunnableJob}
      />
    </tr>
  ) : (
    <React.Fragment />
  );
}

Platform.propTypes = {
  platform: PropTypes.shape({}).isRequired,
  filterModel: PropTypes.shape({}).isRequired,
  pushGroupState: PropTypes.string.isRequired,
  duplicateJobsVisible: PropTypes.bool.isRequired,
  groupCountsExpanded: PropTypes.bool.isRequired,
  runnableVisible: PropTypes.bool.isRequired,
};

export default Platform;
