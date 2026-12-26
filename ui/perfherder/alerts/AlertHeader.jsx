import { useEffect, useState } from 'react';
import PropTypes from 'prop-types';
import { Link } from 'react-router';
import {
  Dropdown,
  Container,
  Row,
  Col,
  Button,
  Form,
  InputGroup,
} from 'react-bootstrap';

import { getJobsUrl, getPerfCompareBaseURL } from '../../helpers/url';
import { toMercurialShortDateStr } from '../../helpers/display';
import SimpleTooltip from '../../shared/SimpleTooltip';

import Assignee from './Assignee';
import TagsList from './TagsList';
import AlertHeaderTitle from './AlertHeaderTitle';
import { getStatus, extractBugIds } from '../perf-helpers/helpers';
import { bugResolutionMap } from '../perf-helpers/constants';
import ConfirmCulpritModal from './ConfirmCulpritModal';
import PushModel from '../../models/push';

const AlertHeader = ({
  frameworks,
  alertSummary,
  repoModel,
  issueTrackers = [],
  user,
  updateAssignee,
  changeRevision,
  updateViewState,
  culpritBugId = null,
  onConfirmCulprit = () => {},
}) => {
  const [candidateBugIds, setCandidateBugIds] = useState([]);
  // true until the push lookup for the Confirm culprit button has finished
  const [isFetchingBugs, setIsFetchingBugs] = useState(() =>
    Boolean(user.isStaff && !alertSummary.bug_number),
  );
  const [showCulpritModal, setShowCulpritModal] = useState(false);
  const [inEditMode, setInEditMode] = useState(false);
  const [newRevisionTo, setnewRevisionTo] = useState(alertSummary.revision);
  const [newRevisionFrom, setnewRevisionFrom] = useState(
    alertSummary.prev_push_revision,
  );
  const revisionToType = 'to';

  const handleEditMode = () => {
    setnewRevisionTo('');
    setnewRevisionFrom('');
    setInEditMode(true);
  };
  const handleRevisionChange = (revisionType) => (event) => {
    // revisionType can only be "to" or "from"
    if (revisionType === revisionToType) setnewRevisionTo(event.target.value);
    else setnewRevisionFrom(event.target.value);
  };
  const saveRevision = async () => {
    // only the filled in revisions are sent, an empty From is set by the
    // backend to the push preceding the To revision
    const trimmedRevisionTo = newRevisionTo.trim();
    const trimmedRevisionFrom = newRevisionFrom.trim();

    const longHashMatch = /\b[a-f0-9]{40}\b/;
    const isInvalidRevision = (revision) =>
      revision !== '' && !longHashMatch.test(revision);
    if (
      isInvalidRevision(trimmedRevisionTo) ||
      isInvalidRevision(trimmedRevisionFrom)
    ) {
      updateViewState({
        errorMessages: [
          `Invalid Revision format, expected a 40 character hash.`,
        ],
      });
      return;
    }
    const response = await changeRevision(
      trimmedRevisionTo,
      trimmedRevisionFrom,
    );
    if (!response.failureStatus) {
      setInEditMode(false);
    }
  };
  // the Confirm culprit button is only shown to staff, for summaries without a bug
  const canConfirmCulprit = Boolean(user.isStaff && !alertSummary.bug_number);
  useEffect(() => {
    let cancelled = false;
    setCandidateBugIds([]);
    if (!canConfirmCulprit) {
      setIsFetchingBugs(false);
      return undefined;
    }
    setIsFetchingBugs(true);
    (async () => {
      const { data, failureStatus } = await PushModel.getList({
        repo: alertSummary.repository,
        revision: alertSummary.revision,
      });
      if (cancelled) return;
      setIsFetchingBugs(false);
      if (failureStatus || !data?.results?.length) return;
      setCandidateBugIds(
        extractBugIds(
          data.results[0].revisions.map((commit) => commit.comments),
        ),
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [alertSummary.repository, alertSummary.revision, canConfirmCulprit]);

  const confirmCulprit = () => {
    if (!candidateBugIds.length) {
      updateViewState({
        errorMessages: ['No bug found in the culprit push commit messages.'],
      });
    } else {
      setShowCulpritModal(true);
    }
  };
  const isRegression = alertSummary.alerts.some((alert) => alert.is_regression);
  const handleCulpritSelected = (bugId) => {
    setShowCulpritModal(false);
    onConfirmCulprit(bugId, isRegression);
  };
  let culpritLabel = 'Confirm culprit';
  if (culpritBugId) culpritLabel = `Culprit: Bug ${culpritBugId}`;
  else if (candidateBugIds.length === 1)
    culpritLabel = `Confirm culprit: Bug ${candidateBugIds[0]}`;
  else if (candidateBugIds.length > 1)
    culpritLabel = `Confirm culprit (${candidateBugIds.length} bugs)`;
  const cancelEditMode = () => {
    setInEditMode(false);
  };
  const getIssueTrackerUrl = () => {
    const { issue_tracker_url: issueTrackerUrl } = issueTrackers.find(
      (tracker) => tracker.id === alertSummary.issue_tracker,
    );
    return issueTrackerUrl + alertSummary.bug_number;
  };
  const handleRevertRevision = (revisionType) => () => {
    // revisionType can only be "to" or "from"
    if (revisionType === revisionToType)
      setnewRevisionTo(alertSummary.original_revision);
    else setnewRevisionFrom(alertSummary.original_prev_push_revision);
  };
  const bugNumber = alertSummary.bug_number
    ? `Bug ${alertSummary.bug_number}`
    : '';
  const bugResolution =
    alertSummary.bug_resolution != null && alertSummary.issue_tracker === 1
      ? `(${getStatus(alertSummary.bug_resolution, bugResolutionMap)})`
      : '';

  const performanceTags = alertSummary.performance_tags || [];
  const alertSummaryDatetime = new Date(alertSummary.push_timestamp * 1000);
  const formattedSummaryRevision = alertSummary.revision.slice(0, 12);
  const created = new Date(alertSummary.created.slice(0, 19));

  return (
    <Container>
      <AlertHeaderTitle alertSummary={alertSummary} frameworks={frameworks} />
      <Row className="font-weight-normal gap-2">
        <Col className="p-0 pe-1" xs="auto">
          <Row>
            <SimpleTooltip
              text={toMercurialShortDateStr(alertSummaryDatetime)}
              tooltipText="Push date"
            />
          </Row>
          <Row>
            <SimpleTooltip
              text={toMercurialShortDateStr(created)}
              tooltipText="Alert Summary created"
            />
          </Row>
        </Col>
        {user.isStaff && (
          <Col className="p-0" xs="auto">
            <Button
              variant="darker-secondary"
              size="xs"
              onClick={handleEditMode}
              title="Click to edit revision"
            >
              Edit Revisions
            </Button>
          </Col>
        )}
        <Col className="p-0" xs="auto">
          <Dropdown tag="span">
            <Dropdown.Toggle
              className="btn-xs"
              variant="secondary"
              data-testid="push-dropdown"
            >
              {formattedSummaryRevision}
            </Dropdown.Toggle>
            <Dropdown.Menu className="overflow-auto dropdown-menu-height">
              <Dropdown.Item
                tag="a"
                className="text-dark"
                href={getJobsUrl({
                  repo: alertSummary.repository,
                  fromchange: alertSummary.prev_push_revision,
                  tochange: alertSummary.revision,
                })}
                target="_blank"
                rel="noopener noreferrer"
              >
                Jobs
              </Dropdown.Item>
              <Dropdown.Item
                tag="a"
                className="text-dark"
                href={repoModel.getPushLogRangeHref({
                  fromchange: alertSummary.prev_push_revision,
                  tochange: alertSummary.revision,
                })}
                target="_blank"
                rel="noopener noreferrer"
              >
                Pushlog
              </Dropdown.Item>
              <Dropdown.Item
                className="text-dark"
                disabled
                data-testid="prev-push-revision"
              >
                From: {`${alertSummary.prev_push_revision.slice(0, 12)}`}
              </Dropdown.Item>
              <Dropdown.Item
                className="text-dark"
                disabled
                data-testid="to-push-revision"
              >
                To: {formattedSummaryRevision}
              </Dropdown.Item>
            </Dropdown.Menu>
          </Dropdown>
        </Col>
        {bugNumber && (
          <Col className="p-0" xs="auto">
            {alertSummary.issue_tracker && issueTrackers.length > 0 ? (
              <a
                className="btn btn-secondary btn-xs text-white"
                href={getIssueTrackerUrl(alertSummary)}
                target="_blank"
                rel="noopener noreferrer"
              >
                {bugNumber}{' '}
                <span style={{ fontSize: '0.9em' }}>{bugResolution}</span>
              </a>
            ) : (
              { bugNumber }
            )}
          </Col>
        )}
        {canConfirmCulprit && (
          <Col className="p-0" xs="auto">
            <Button
              variant="darker-secondary"
              size="xs"
              onClick={confirmCulprit}
              disabled={isFetchingBugs}
              title="Use the bug of the culprit push to file the regression bug"
            >
              {culpritLabel}
            </Button>
          </Col>
        )}
        <Col className="p-0" xs="auto">
          <Assignee
            assigneeUsername={alertSummary.assignee_username}
            updateAssignee={updateAssignee}
            user={user}
          />
        </Col>
      </Row>
      <ConfirmCulpritModal
        showModal={showCulpritModal}
        toggle={() => setShowCulpritModal(false)}
        bugIds={candidateBugIds}
        isRegression={isRegression}
        onConfirm={handleCulpritSelected}
      />
      <Row className="px-0 py-2">
        <a
          className="p-0"
          href={getPerfCompareBaseURL(
            alertSummary.repository,
            alertSummary.prev_push_revision,
            alertSummary.repository,
            alertSummary.revision,
            alertSummary.framework,
          )}
          target="_blank"
          rel="noopener noreferrer"
        >
          PerfCompare comparison
        </a>
        {(alertSummary.original_revision !== alertSummary.revision ||
          alertSummary.original_prev_push_revision !==
            alertSummary.prev_push_revision) && (
          <span className="px-2">Revisions have been modified.</span>
        )}
      </Row>
      {alertSummary.duplicated_summaries.length > 0 && (
        <Row>
          Duplicated summaries:
          {alertSummary.duplicated_summaries.map((summary, index) => (
            <Link
              key={summary.id}
              className="text-dark me-1"
              target="_blank"
              to={`/perfherder/alerts?id=${summary.id}&hideDwnToInv=0`}
              id={`duplicated alert summary ${summary.id.toString()} `}
              style={{ marginLeft: '5px' }}
            >
              Alert #{summary.id} - {getStatus(summary.status)}
              {alertSummary.duplicated_summaries.length - 1 !== index && ', '}
            </Link>
          ))}
        </Row>
      )}
      <Row>
        {performanceTags.length > 0 && (
          <Col className="p-0" xs="auto">
            <TagsList tags={alertSummary.performance_tags} />
          </Col>
        )}
      </Row>
      {inEditMode && (
        <div>
          <Row className="mb-2">
            <Col xs="2" className="p-0 align-content-center">
              <span className="align-middle">Current From: </span>
            </Col>
            <Col xs="2" className="p-0 align-content-center">
              <span className="align-middle">
                {`${alertSummary.prev_push_revision.slice(0, 12)}`}{' '}
              </span>
            </Col>

            <Col xs="5" className="p-0">
              <InputGroup size="sm">
                <Form.Control
                  value={newRevisionFrom}
                  placeholder="Leave empty to use the push before To"
                  onChange={handleRevisionChange('from')}
                  autoFocus
                />
              </InputGroup>
            </Col>
            <Col xs="3" className="p-0">
              <Button
                className="ms-1"
                size="sm"
                disabled={
                  alertSummary.original_prev_push_revision ===
                  alertSummary.prev_push_revision
                }
                onClick={handleRevertRevision('from')}
              >
                Reset Revision
              </Button>
            </Col>
          </Row>
          <Row className="mb-2">
            <Col xs="2" className="p-0 align-content-center">
              <span className="align-middle">Current To: </span>
            </Col>
            <Col xs="2" className="p-0 align-content-center">
              <span className="align-middle">{formattedSummaryRevision} </span>
            </Col>
            <Col xs="5" className="p-0">
              <InputGroup size="sm">
                <Form.Control
                  value={newRevisionTo}
                  placeholder="Enter desired revision"
                  onChange={handleRevisionChange('to')}
                  autoFocus
                />
              </InputGroup>
            </Col>
            <Col xs="3" className="p-0">
              <Button
                className="ms-1"
                size="sm"
                disabled={
                  alertSummary.original_revision === alertSummary.revision
                }
                onClick={handleRevertRevision('to')}
              >
                Reset Revision
              </Button>
            </Col>
          </Row>
          <Row>
            <Col className="p-0">
              <Button
                variant="primary"
                className="ms-1"
                size="xs"
                disabled={
                  newRevisionTo.trim() === '' && newRevisionFrom.trim() === ''
                }
                onClick={saveRevision}
              >
                Save
              </Button>
              <Button
                variant="secondary"
                className="ms-1"
                size="xs"
                onClick={cancelEditMode}
              >
                Cancel
              </Button>
            </Col>
          </Row>
        </div>
      )}
    </Container>
  );
};

AlertHeader.propTypes = {
  alertSummary: PropTypes.shape({}).isRequired,
  repoModel: PropTypes.shape({}).isRequired,
  user: PropTypes.shape({}).isRequired,
  issueTrackers: PropTypes.arrayOf(PropTypes.shape({})),
  culpritBugId: PropTypes.number,
  onConfirmCulprit: PropTypes.func,
};

export default AlertHeader;
