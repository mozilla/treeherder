import React from 'react';
import PropTypes from 'prop-types';
import { Link } from 'react-router';

import { getInspectTaskUrl } from '../helpers/url';
import { getJobSearchStrHref } from '../helpers/job';
import { toDateStr } from '../helpers/display';
import { checkRootUrl } from '../taskcluster-auth-callback/constants';

import Clipboard from './Clipboard';
import PendingValue from './PendingValue';

const getTimeFields = function getTimeFields(job, partial) {
  if (partial) {
    // No timestamp to tell the rows from. The state of the job tells which
    // ones it will have once loaded.
    return [
      'Requested',
      ...(job.state !== 'pending' ? ['Started'] : []),
      ...(job.state === 'completed' ? ['Ended'] : []),
      'Duration',
    ].map((title) => ({ title, pending: true }));
  }

  // time fields to show in detail panel, but that should be grouped together
  const {
    end_timestamp: endTimestamp,
    start_timestamp: startTimestamp,
    submit_timestamp: submitTimestamp,
    duration,
  } = job;
  const durationStr = `${duration} minute${duration > 1 ? 's' : ''}`;
  const timeFields = [
    { title: 'Requested', value: toDateStr(submitTimestamp) },
  ];

  if (startTimestamp) {
    timeFields.push({ title: 'Started', value: toDateStr(startTimestamp) });
  }
  if (endTimestamp) {
    timeFields.push({ title: 'Ended', value: toDateStr(endTimestamp) });
  }
  timeFields.push({
    title: 'Duration',
    value: startTimestamp
      ? durationStr
      : `Not started (queued for ${durationStr})`,
  });

  return timeFields;
};

export default class JobInfo extends React.PureComponent {
  renderFieldValue(field) {
    if (field.pending) {
      return <PendingValue />;
    }

    if (field.url) {
      return (
        <a
          title={field.value}
          href={field.url}
          target="_blank"
          rel="noopener noreferrer"
        >
          {field.value}
        </a>
      );
    }

    if (field.subfields) {
      return (
        <ul className="list-unstyled ml-1">
          {field.subfields.map((sf) => (
            <li key={sf.name}>
              {sf.name}: <span>{sf.value}</span>
            </li>
          ))}
        </ul>
      );
    }

    return <span>{field.value}</span>;
  }

  render() {
    const {
      job,
      extraFields = [],
      showJobFilters = true,
      currentRepo = null,
      partial = false,
    } = this.props;
    const {
      searchStr,
      task_id: taskId,
      build_platform: buildPlatform,
      job_type_name: jobTypeName,
      build_architecture: buildArchitecture,
      build_os: buildOs,
      submit_timestamp: submitTimestamp,
    } = job;
    const timeFields = getTimeFields(job, partial);

    return (
      <ul
        id="job-info"
        className="list-unstyled ms-1 fs-80"
        aria-busy={partial || undefined}
      >
        <>
          <strong>Job: </strong>
          {showJobFilters ? (
            <React.Fragment>
              <Link
                title="Filter jobs containing these keywords"
                to={{ search: getJobSearchStrHref(searchStr) }}
              >
                {searchStr}
              </Link>
            </React.Fragment>
          ) : (
            <span>{searchStr}</span>
          )}
        </>
        {taskId && currentRepo && (
          <li>
            <strong>Task: </strong>
            <a
              id="taskInfo"
              href={getInspectTaskUrl(
                taskId,
                checkRootUrl(currentRepo.tc_root_url),
                submitTimestamp,
              )}
              target="_blank"
              rel="noopener noreferrer"
            >
              {taskId}
            </a>
            <Clipboard description="task ID" text={taskId} />
          </li>
        )}
        {taskId && (job.taskQueueId || partial) && (
          <li>
            <strong>Task Queue: </strong>
            {partial ? <PendingValue /> : <span>{job.taskQueueId}</span>}
          </li>
        )}
        <li>
          <strong>Build: </strong>
          {partial ? (
            <PendingValue />
          ) : (
            <span>
              {[buildArchitecture, buildPlatform, buildOs]
                .filter((val) => val && val !== '-')
                .join(' ')}
            </span>
          )}
        </li>
        <li>
          <strong>Job name: </strong>
          <span>{jobTypeName}</span>
          <Clipboard description="job Name" text={jobTypeName} />
        </li>
        {[...timeFields, ...extraFields].map((field) => (
          <li key={`${field.title}${field.value ?? ''}`}>
            <strong>{field.title}: </strong>
            {this.renderFieldValue(field)}
            {field.clipboard && (
              <Clipboard
                description={field.clipboard.description}
                text={field.clipboard.text}
              />
            )}
          </li>
        ))}
      </ul>
    );
  }
}

JobInfo.propTypes = {
  job: PropTypes.shape({
    searchStr: PropTypes.string,
    taskId: PropTypes.string,
    buildPlatform: PropTypes.string,
    jobTypeName: PropTypes.string,
    buildArchitecture: PropTypes.string,
    buildOs: PropTypes.string,
    submitTimestamp: PropTypes.string,
  }).isRequired,
  extraFields: PropTypes.arrayOf(
    PropTypes.exact({
      title: PropTypes.string.isRequired,
      url: PropTypes.string,
      value: PropTypes.string,
      clipboard: PropTypes.exact({
        description: PropTypes.string.isRequired,
        text: PropTypes.string,
      }),
      subfields: PropTypes.arrayOf(
        PropTypes.exact({
          name: PropTypes.string.isRequired,
          value: PropTypes.string.isRequired,
        }),
      ),
    }),
  ),
  showJobFilters: PropTypes.bool,
  currentRepo: PropTypes.shape({}),
  // The job is the one of the push list, standing in while the job itself is
  // loading: it has no build, no task queue and no timestamp. Their rows hold
  // their place rather than showing values made up from the missing fields.
  partial: PropTypes.bool,
};
