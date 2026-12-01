import React from 'react';
import PropTypes from 'prop-types';

import { isClassified } from '../../../helpers/job';
import JobInfo from '../../../shared/JobInfo';

import ActionBar from './ActionBar';
import ClassificationsPanel from './ClassificationsPanel';
import DependsOn from './DependsOn';
import StatusPanel from './StatusPanel';

class SummaryPanel extends React.PureComponent {
  render() {
    const {
      selectedJobFull,
      latestClassification = null,
      bugs,
      jobLogUrls = [],
      jobDetails = [],
      logViewerUrl = null,
      logViewerFullUrl = null,
      logParseStatus = 'pending',
      user,
      currentRepo,
      classificationMap,
      taskExpired = false,
      panelLoading = false,
      hiddenOnMobile = false,
    } = this.props;

    const logs = jobLogUrls.filter(
      (log) => !log.name.includes('perfherder-data'),
    );
    const artifacts = jobLogUrls.filter((artifact) =>
      artifact.name.includes('perfherder-data'),
    );

    let logParsingValue;
    if (taskExpired) {
      logParsingValue = 'Expired, not available';
    } else if (!logs.length) {
      logParsingValue = 'No logs';
    } else {
      logParsingValue = logs.map((log) => log.parse_status).join(', ');
    }
    const logStatus = [
      {
        title: 'Log parsing status',
        value: logParsingValue,
      },
    ];
    // The push list tells that a job is classified, and as what, before its
    // classifications are loaded: enough to show the block in its place.
    const classificationLoading =
      panelLoading &&
      !latestClassification &&
      !!selectedJobFull &&
      isClassified(selectedJobFull) &&
      !!classificationMap[selectedJobFull.failure_classification_id];
    const classification = classificationLoading
      ? {
          failure_classification_id: selectedJobFull.failure_classification_id,
        }
      : latestClassification;
    const artifactStatus = [
      {
        title: 'Artifact parsing status',
        value: !artifacts.length ? 'No artifacts' : null,
        subfields: artifacts.length
          ? artifacts.map((artifact) => ({
              name: artifact.name,
              value: artifact.parse_status,
            }))
          : null,
      },
    ];

    return (
      <div
        id="summary-panel"
        role="region"
        aria-label="Summary"
        aria-hidden={hiddenOnMobile || undefined}
        inert={hiddenOnMobile}
        data-testid="summary-panel"
      >
        {!!selectedJobFull && (
          <>
            <ActionBar
              selectedJobFull={selectedJobFull}
              logParseStatus={logParseStatus}
              currentRepo={currentRepo}
              isTryRepo={currentRepo?.is_try_repo}
              jobDetails={jobDetails}
              logViewerUrl={logViewerUrl}
              logViewerFullUrl={logViewerFullUrl}
              jobLogUrls={logs}
              user={user}
              taskExpired={taskExpired}
            />
            <div id="summary-panel-content">
              <ul className="list-unstyled">
                {classification && (
                  <ClassificationsPanel
                    job={selectedJobFull}
                    classification={classification}
                    classificationMap={classificationMap}
                    bugs={bugs}
                    currentRepo={currentRepo}
                    loading={classificationLoading}
                  />
                )}
                <StatusPanel
                  selectedJobFull={selectedJobFull}
                  taskExpired={taskExpired}
                />
                <JobInfo
                  job={selectedJobFull}
                  partial={panelLoading}
                  // Not known yet for a job that is still loading: its rows
                  // would claim it has no log and no artifact.
                  extraFields={
                    panelLoading ? [] : [...logStatus, ...artifactStatus]
                  }
                  currentRepo={currentRepo}
                />
                <DependsOn
                  taskIds={selectedJobFull.taskDependencies}
                  pushId={selectedJobFull.push_id}
                />
              </ul>
            </div>
          </>
        )}
      </div>
    );
  }
}

SummaryPanel.propTypes = {
  bugs: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  user: PropTypes.shape({}).isRequired,
  currentRepo: PropTypes.shape({}),
  classificationMap: PropTypes.shape({}).isRequired,
  selectedJobFull: PropTypes.shape({}),
  latestClassification: PropTypes.shape({}),
  jobLogUrls: PropTypes.arrayOf(PropTypes.shape({})),
  jobDetails: PropTypes.arrayOf(
    PropTypes.shape({
      url: PropTypes.string.isRequired,
      value: PropTypes.string.isRequired,
      title: PropTypes.string.isRequired,
    }),
  ),
  logParseStatus: PropTypes.string,
  logViewerUrl: PropTypes.string,
  logViewerFullUrl: PropTypes.string,
  taskExpired: PropTypes.bool,
  panelLoading: PropTypes.bool,
  hiddenOnMobile: PropTypes.bool,
};

export default SummaryPanel;
