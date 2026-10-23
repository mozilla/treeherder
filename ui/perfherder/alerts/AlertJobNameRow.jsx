import React from 'react';
import PropTypes from 'prop-types';

import { getJobsUrl } from '../../helpers/url';
import {
  getAlertJobName,
  getAlertJobLink,
  getGraphsRangeLink,
} from '../perf-helpers/helpers';

// Renders a header row naming the job the alerts below originate from, when
// `alert` starts a new job group within `alerts`.
export default function AlertJobNameRow({
  alert,
  previousAlert,
  alerts,
  alertSummary,
  jobsLoading,
}) {
  const jobName = getAlertJobName(alert);
  if (previousAlert && getAlertJobName(previousAlert) === jobName) return null;

  const link = getAlertJobLink(
    alert,
    alertSummary.repository,
    alertSummary.revision,
  );

  // the consecutive alerts of this job group
  const start = alerts.indexOf(alert);
  const groupAlerts = [];
  for (
    let i = start;
    i < alerts.length && getAlertJobName(alerts[i]) === jobName;
    i += 1
  ) {
    groupAlerts.push(alerts[i]);
  }

  const jobRangeLink = getJobsUrl({
    repo: alertSummary.repository,
    fromchange: alertSummary.prev_push_revision,
    tochange: alertSummary.revision,
    ...(jobName && { searchStr: jobName }),
  });
  const previousRun = alert.originating_job?.previousRun;
  const showPreviousJobLink = previousRun?.pushes != null;
  const previousJobLink = showPreviousJobLink
    ? getJobsUrl({
        repo: alertSummary.repository,
        fromchange: previousRun.revision,
        tochange: alertSummary.revision,
        searchStr: jobName,
      })
    : null;
  const graphRangeLink = getGraphsRangeLink(groupAlerts, alertSummary);

  return (
    <tr className="border-start border-end bg-lightgray">
      <td colSpan="9" className="text-left font-weight-bold py-1 ps-3">
        {link ? (
          <a
            href={link}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="alert-job-name-link"
          >
            {jobName}
          </a>
        ) : (
          <span className="text-muted">
            {jobsLoading ? 'Retrieving job...' : 'Unknown job'}
          </span>
        )}
        <span className="ms-3 font-weight-normal">
          <a
            href={jobRangeLink}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="alert-job-range-link"
          >
            Job Range
          </a>
          <span className="mx-1">|</span>
          <a
            href={graphRangeLink}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="alert-graph-range-link"
          >
            Graph Range
          </a>
          {showPreviousJobLink && (
            <>
              <span className="mx-1">|</span>
              <a
                href={previousJobLink}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="alert-previous-job-link"
              >
                {`To Previous Job: ${previousRun.pushes} ${
                  previousRun.pushes === 1 ? 'push' : 'pushes'
                } (${previousRun.revision.slice(0, 12)})`}
              </a>
            </>
          )}
        </span>
      </td>
    </tr>
  );
}

AlertJobNameRow.propTypes = {
  alert: PropTypes.shape({}).isRequired,
  previousAlert: PropTypes.shape({}),
  alerts: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  jobsLoading: PropTypes.bool,
  alertSummary: PropTypes.shape({
    repository: PropTypes.string,
    revision: PropTypes.string,
    prev_push_revision: PropTypes.string,
  }).isRequired,
};

AlertJobNameRow.defaultProps = {
  jobsLoading: false,
  previousAlert: null,
};
