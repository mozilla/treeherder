import React from 'react';
import PropTypes from 'prop-types';
import { Dropdown, Col, Form } from 'react-bootstrap';
import template from 'lodash/template';
import templateSettings from 'lodash/templateSettings';

import {
  formatPushDescription,
  getAcknowledgeByDate,
  getFilledBugSummary,
  getFrameworkName,
  getStatus,
  updateAlertSummary,
} from '../perf-helpers/helpers';
import { create, getData } from '../../helpers/http';
import TextualSummary, {
  getAgentAttachmentName,
} from '../perf-helpers/textualSummary';
import {
  bugzillaBugsApi,
  bzBaseUrl,
  getApiUrl,
  getPerfCompareBaseURL,
} from '../../helpers/url';
import {
  alertStatusMap,
  severeAlertSeverities,
  summaryStatusMap,
} from '../perf-helpers/constants';
import DropdownMenuItems from '../../shared/DropdownMenuItems';
import BrowsertimeAlertsExtraData from '../../models/browsertimeAlertsExtraData';
import PushModel from '../../models/push';
import { getAlertTasks } from '../perf-helpers/alertTasks';
import { isWeekend } from '../perf-helpers/alertCountdownHelper';

import AlertModal from './AlertModal';
import FileBugModal from './FileBugModal';
import NotesModal from './NotesModal';
import TagsModal from './TagsModal';
import AlertStatusCountdown from './AlertStatusCountdown';

// below the 2.5 MB request limit, which also carries comment 0
const maxAgentDataBytes = 2 * 1000 * 1000;

export default class StatusDropdown extends React.Component {
  constructor(props) {
    super(props);
    const { issueTrackers = [], alertSummary, frameworks } = this.props;
    this.state = {
      showBugModal: false,
      showFileBugModal: false,
      showCriticalFileBugModal: false,
      showAddCommentModal: false,
      showNotesModal: false,
      showTagsModal: false,
      selectedValue: issueTrackers[0]?.text,
      browsertimeAlertsExtraData: new BrowsertimeAlertsExtraData(
        alertSummary,
        frameworks,
      ),
      isWeekend: isWeekend(),
      fileBugErrorMessage: null,
      addCommentErrorMessage: null,
      prefilledBugId: '',
    };
  }

  // Opens the File Bug or Add Comment modal with the bug id prefilled
  openModalWithBugId = (modalState, bugId) => {
    this.setState({
      [modalState]: true,
      prefilledBugId: bugId ? String(bugId) : '',
    });
  };

  getCulpritDetails = async (culpritId) => {
    const bugDetails = await getData(bugzillaBugsApi(`bug/${culpritId}`));
    if (bugDetails.failureStatus) {
      return bugDetails;
    }

    const bugData = bugDetails.data.bugs[0];
    const bugVersion = 'Default';

    let needinfoFrom = '';
    if (bugData.assigned_to !== 'nobody@mozilla.org') {
      needinfoFrom = bugData.assigned_to;
    } else {
      const componentInfo = await getData(
        bugzillaBugsApi(`component/${bugData.product}/${bugData.component}`),
      );
      needinfoFrom = componentInfo.data.triage_owner;
    }

    // Using set because it doesn't keep duplicates by default
    const ccList = new Set([bugData.creator]);

    return {
      bug_version: bugVersion,
      needinfoFrom,
      ccList,
      component: bugData.component,
      product: bugData.product,
    };
  };

  getSevereTests = (alertSummary) => {
    const { alerts = [], related_alerts: relatedAlerts = [] } = alertSummary;
    const names = [
      ...alerts.filter((alert) => alert.status !== alertStatusMap.reassigned),
      ...relatedAlerts.filter(
        (alert) => alert.status === alertStatusMap.reassigned,
      ),
    ]
      .filter(
        (alert) =>
          severeAlertSeverities.includes(alert.severity) &&
          ![alertStatusMap.invalid, alertStatusMap.infra].includes(alert.status),
      )
      .map(({ series_signature: signature }) => {
        const { suite, test, machine_platform: platform } = signature;
        const name = test && test !== suite ? `${suite} ${test}` : suite;

        return `${name} ${platform}`;
      });

    return Array.from(new Set(names)).join(', ');
  };

  filterValidAlerts = () => {
    const { filteredAlerts = [], alertSummary } = this.props;
    return filteredAlerts.filter(
      (alert) =>
        alert.status === alertStatusMap.acknowledged ||
        alert.status === alertStatusMap.untriaged ||
        (alert.status === alertStatusMap.reassigned && alert.summary_id !== alertSummary.id),
    );
  };

  fileBug = async (culpritId) => {
    const {
      alertSummary,
      repoModel,
      updateViewState,
      frameworks,
      user,
    } = this.props;
    const { browsertimeAlertsExtraData, showCriticalFileBugModal } = this.state;

    const perfCompareURL = getPerfCompareBaseURL(
      alertSummary.repository,
      alertSummary.prev_push_revision,
      alertSummary.repository,
      alertSummary.revision,
      alertSummary.framework,
    );

    const result = await this.getBugTemplate(
      alertSummary.framework,
      updateViewState,
    );

    const validAlerts = this.filterValidAlerts();

    const textualSummary = new TextualSummary(
      frameworks,
      validAlerts,
      alertSummary,
      null,
      await browsertimeAlertsExtraData.enrichAndRetrieveAlerts(),
    );
    const templateArgs = await this.getTemplateArgs(
      frameworks,
      alertSummary,
      repoModel,
      textualSummary,
      user,
      perfCompareURL,
      {
        attachAgentData: true,
        alertTasks: await this.fetchAlertTasks(alertSummary, validAlerts),
      },
    );

    if (showCriticalFileBugModal) {
      templateArgs.criticalTests = this.getSevereTests(alertSummary);
    }

    templateSettings.interpolate = /{{([\s\S]+?)}}/g;
    const text = showCriticalFileBugModal ? result.critical_text : result.text;
    const fillTemplate = template(text);
    const commentText = fillTemplate(templateArgs);
    const bugTitle = `${getFilledBugSummary(alertSummary)}`;
    const culpritDetails = await this.getCulpritDetails(culpritId);
    const componentInfo = await getData(
      bugzillaBugsApi(
        `component/${result.default_product}/${result.default_component}`,
      ),
    );

    let defaultParams = {
      type: templateArgs.bugType,
      version: 'unspecified',
      cc: [result.cc_list],
      description: commentText,
      component: result.default_component,
      product: result.default_product,
      keywords: result.keywords,
      summary: bugTitle,
      whiteboard: result.status_whiteboard,
      needinfo_from: componentInfo.data.triage_owner,
      is_backout_requested: showCriticalFileBugModal,
      agent_data: templateArgs.agentData,
      agent_data_file_name: getAgentAttachmentName(alertSummary.id),
    };

    if (!culpritDetails.failureStatus) {
      let cc = culpritDetails.ccList.add(result.cc_list);
      cc = Array.from(cc);
      defaultParams = {
        ...defaultParams,
        cc,
        needinfo_from: culpritDetails.needinfoFrom,
        component: culpritDetails.component,
        product: culpritDetails.product,
        regressed_by: culpritId,
      };
    }

    const createResult = await create(
      getApiUrl('/bugzilla/create_bug/'),
      defaultParams,
    );
    if (createResult.failureStatus) {
      return {
        failureStatus: createResult.failureStatus,
        data: createResult.data,
      };
    }
    window.open(`${bzBaseUrl}show_bug.cgi?id=${createResult.data.id}`);

    // Link to bug
    const params = {
      bug_number: parseInt(createResult.data.id, 10),
    };
    this.changeAlertSummary(params);

    return {
      failureStatus: null,
    };
  };

  // null on failure, so the bug is still filed
  fetchAlertTasks = async (alertSummary, alerts) => {
    try {
      return await getAlertTasks(alertSummary, alerts);
    } catch {
      return null;
    }
  };

  getPushRevisions = async (alertSummary) => {
    const { repository, revision } = alertSummary;
    const { data, failureStatus } = await PushModel.getList({
      repo: repository,
      revision,
    });
    return (failureStatus ? [] : data?.results?.[0]?.revisions) || [];
  };

  // null if it fails or is too big, so the bug is filed without it
  getAgentData = (textualSummary, pushRevisions, repoModel, alertTasks) => {
    try {
      const agentData = textualSummary.getAgentData(
        pushRevisions,
        repoModel,
        alertTasks,
      );
      const size = new Blob([JSON.stringify(agentData)]).size;
      return size <= maxAgentDataBytes ? agentData : null;
    } catch {
      return null;
    }
  };

  async getTemplateArgs(
    frameworks,
    alertSummary,
    repoModel,
    textualSummary,
    user,
    perfCompareURL,
    { attachAgentData = false, alertTasks = null } = {},
  ) {
    const frameworkName = getFrameworkName(frameworks, alertSummary.framework);
    const revisionHref = repoModel.getPushLogHref(alertSummary.revision);
    const pushRevisions = await this.getPushRevisions(alertSummary);
    return {
      bugType: 'defect',
      framework: frameworkName,
      revision: alertSummary.revision,
      revisionHref,
      pushDescription: formatPushDescription(
        alertSummary.revision,
        revisionHref,
        pushRevisions,
      ),
      alertHref: `${window.location.origin}/perfherder/alerts?id=${alertSummary.id}`,
      changesSummary: textualSummary.summaryLine,
      alertSummary: textualSummary.markdown,
      // only filed bugs get the attachment, other comments point to the API
      agentDetails: textualSummary.getAgentDetails(attachAgentData),
      agentData: attachAgentData
        ? this.getAgentData(
            textualSummary,
            pushRevisions,
            repoModel,
            alertTasks,
          )
        : null,
      alertSummaryId: alertSummary.id,
      acknowledgeByDate: getAcknowledgeByDate(),
      user: user.email,
      perfCompareURL,
    };
  }

  copySummary = async (isReply = false) => {
    const {
      alertSummary,
      repoModel,
      frameworks,
      updateViewState,
      user,
    } = this.props;

    const perfCompareURL = getPerfCompareBaseURL(
      alertSummary.repository,
      alertSummary.prev_push_revision,
      alertSummary.repository,
      alertSummary.revision,
      alertSummary.framework,
    );

    const { browsertimeAlertsExtraData } = this.state;
    const result = await this.getBugTemplate(
      alertSummary.framework,
      updateViewState,
    );

    const validAlerts = this.filterValidAlerts();

    const textualSummary = new TextualSummary(
      frameworks,
      validAlerts,
      alertSummary,
      null,
      await browsertimeAlertsExtraData.enrichAndRetrieveAlerts(),
    );
    const templateArgs = await this.getTemplateArgs(
      frameworks,
      alertSummary,
      repoModel,
      textualSummary,
      user,
      perfCompareURL,
    );

    let templateText;

    const isImprovement = !textualSummary.alerts.some(
      (item) => item.is_regression === true,
    );
    if (isReply || isImprovement) {
      templateText = result.no_action_required_text;
    } else {
      // It's NOT a reply AND there IS a regression
      templateText = result.text;
    }

    templateSettings.interpolate = /{{([\s\S]+?)}}/g;
    const fillTemplate = template(templateText);
    const commentText = fillTemplate(templateArgs);

    // can't access the clipboardData on event unless it's done from react's
    // onCopy, onCut or onPaste props so using this workaround
    navigator.clipboard.writeText(commentText).then(() => { });
  };

  async getBugTemplate(framework, updateViewState) {
    let result;

    const { data, failureStatus } = await getData(
      getApiUrl(`/performance/bug-template/?framework=${framework}`),
    );
    if (failureStatus) {
      updateViewState({
        errorMessages: [`Failed to retrieve bug template: ${data}`],
      });
    } else {
      [result] = data;
    }
    return result;
  }

  toggle = (state) => {
    this.setState((prevState) => ({
      [state]: !prevState[state],
    }));

    if (this.state.showFileBugModal) {
      this.setState({
        fileBugErrorMessage: null,
      });
    }
  };

  updateAndClose = async (event, params, state) => {
    event.preventDefault();
    this.changeAlertSummary(params);
    this.toggle(state);
  };

  fileBugAndClose = async (event, params, state) => {
    event.preventDefault();
    const culpritId = params.bug_number;
    const createResult = await this.fileBug(culpritId);

    if (createResult.failureStatus) {
      this.setState({
        fileBugErrorMessage: `Failure: ${createResult.data}`,
      });
    } else {
      this.toggle(state);
    }
  };

  addComment = async (bugId) => {
    const {
      alertSummary,
      repoModel,
      updateViewState,
      frameworks,
      user,
    } = this.props;
    const { browsertimeAlertsExtraData } = this.state;

    const perfCompareURL = getPerfCompareBaseURL(
      alertSummary.repository,
      alertSummary.prev_push_revision,
      alertSummary.repository,
      alertSummary.revision,
      alertSummary.framework,
    );

    const result = await this.getBugTemplate(
      alertSummary.framework,
      updateViewState,
    );
    if (!result) {
      return { failureStatus: 'Failed to retrieve bug template' };
    }

    const validAlerts = this.filterValidAlerts();

    const textualSummary = new TextualSummary(
      frameworks,
      validAlerts,
      alertSummary,
      null,
      await browsertimeAlertsExtraData.enrichAndRetrieveAlerts(),
    );
    const templateArgs = await this.getTemplateArgs(
      frameworks,
      alertSummary,
      repoModel,
      textualSummary,
      user,
      perfCompareURL,
    );
    templateSettings.interpolate = /{{([\s\S]+?)}}/g;
    const fillTemplate = template(result.no_action_required_text);
    const commentText = fillTemplate(templateArgs);
    const createResult = await create(getApiUrl('/bugzilla/post_comment/'), {
      bug_id: bugId,
      comment: commentText,
    });
    if (createResult.failureStatus) {
      return {
        failureStatus: createResult.failureStatus,
        data: createResult.data,
      };
    }
    window.open(`${bzBaseUrl}show_bug.cgi?id=${bugId}`);
    this.changeAlertSummary({ bug_number: bugId });

    return { failureStatus: null };
  };

  addCommentAndClose = async (event, params, state) => {
    event.preventDefault();
    const bugId = params.bug_number;
    const result = await this.addComment(bugId);

    if (result.failureStatus) {
      this.setState({
        addCommentErrorMessage: `Failure: ${result.data}`,
      });
    } else {
      this.toggle(state);
    }
  };

  changeAlertSummary = async (params) => {
    const { alertSummary, updateState, updateViewState } = this.props;

    const { data, failureStatus } = await updateAlertSummary(
      alertSummary.id,
      params,
    );

    if (failureStatus) {
      return updateViewState({
        errorMessages: [
          `Failed to update alert summary ${alertSummary.id}: ${data}`,
        ],
      });
    }
    updateState({ alertSummary: data });
  };

  isResolved = (alertStatus) =>
    alertStatus === 'backedout' ||
    alertStatus === 'fixed' ||
    alertStatus === 'wontfix';

  isValidStatus = (alertStatus, status) =>
    alertStatus === 'investigating' ||
    (alertStatus !== status && this.isResolved(alertStatus));

  render() {
    const {
      alertSummary,
      user,
      issueTrackers = [],
      performanceTags,
    } = this.props;
    const {
      showBugModal,
      showFileBugModal,
      showCriticalFileBugModal,
      showAddCommentModal,
      showNotesModal,
      showTagsModal,
      selectedValue,
      isWeekend,
      prefilledBugId,
    } = this.state;

    const alertStatus = getStatus(alertSummary.status);
    const alertSummaryActiveTags = alertSummary.performance_tags || [];

    const COPY_OPTIONS = [
      { label: 'Copy Summary', isReply: false },
      { label: 'Copy Reply Summary', isReply: true },
    ];

    return (
      <React.Fragment>
        {issueTrackers.length > 0 && (
          <AlertModal
            showModal={showBugModal}
            toggle={() => this.toggle('showBugModal')}
            updateAndClose={(event, inputValue) =>
              this.updateAndClose(
                event,
                {
                  bug_number: parseInt(inputValue, 10),
                  issue_tracker: issueTrackers.find(
                    (item) => item.text === selectedValue,
                  ).id,
                },
                'showBugModal',
              )
            }
            header="Link to Bug"
            title="Bug Number"
            submitButtonText="Assign"
            dropdownOption={
              <Col>
                <Form.Label htmlFor="issueTrackerSelector">
                  Select Bug Tracker
                </Form.Label>
                <Dropdown>
                  <Dropdown.Toggle variant="secondary">
                    {selectedValue}
                  </Dropdown.Toggle>
                  <Dropdown.Menu className="overflow-auto dropdown-menu-height">
                    <DropdownMenuItems
                      updateData={(selectedValue) =>
                        this.setState({ selectedValue })
                      }
                      selectedItem={selectedValue}
                      options={issueTrackers.map((item) => item.text)}
                    />
                  </Dropdown.Menu>
                </Dropdown>
              </Col>
            }
          />
        )}
        <FileBugModal
          showModal={showFileBugModal}
          toggle={() => this.toggle('showFileBugModal')}
          updateAndClose={(event, inputValue) =>
            this.fileBugAndClose(
              event,
              {
                bug_number: parseInt(inputValue, 10),
                issue_tracker: issueTrackers.find(
                  (item) => item.text === selectedValue,
                ).id,
              },
              'showFileBugModal',
            )
          }
          header="File Regression Bug for"
          title="Enter Bug Number"
          submitButtonText="File Bug"
          initialValue={prefilledBugId}
          user={user}
          errorMessage={this.state.fileBugErrorMessage}
        />
        <FileBugModal
          showModal={showCriticalFileBugModal}
          toggle={() => this.toggle('showCriticalFileBugModal')}
          updateAndClose={(event, inputValue) =>
            this.fileBugAndClose(
              event,
              {
                bug_number: parseInt(inputValue, 10),
                issue_tracker: issueTrackers.find(
                  (item) => item.text === selectedValue,
                ).id,
              },
              'showCriticalFileBugModal',
            )
          }
          header="Request backout"
          title="Enter Bug Number"
          submitButtonText="Request Backout"
          user={user}
          errorMessage={this.state.fileBugErrorMessage}
        />
        <FileBugModal
          showModal={showAddCommentModal}
          toggle={() => this.toggle('showAddCommentModal')}
          updateAndClose={(event, inputValue) =>
            this.addCommentAndClose(
              event,
              { bug_number: parseInt(inputValue, 10) },
              'showAddCommentModal',
            )
          }
          header="Add Comment to Bug"
          title="Enter Bug Number"
          submitButtonText="Add Comment"
          requireInput
          initialValue={prefilledBugId}
          user={user}
          errorMessage={this.state.addCommentErrorMessage}
        />
        <NotesModal
          showModal={showNotesModal}
          toggle={() => this.toggle('showNotesModal')}
          alertSummary={alertSummary}
          updateAndClose={this.updateAndClose}
        />
        <TagsModal
          showModal={showTagsModal}
          toggle={() => this.toggle('showTagsModal')}
          alertSummary={alertSummary}
          performanceTags={performanceTags}
          updateAndClose={this.updateAndClose}
        />
        <Dropdown as="span" className="status-drop-down-container">
          <Dropdown.Toggle className="btn-xs" variant="secondary">
            {getStatus(alertSummary.status)}
          </Dropdown.Toggle>
          <Dropdown.Menu className="overflow-auto dropdown-menu-height">
            {COPY_OPTIONS.map(({ label, isReply }) => (
              <Dropdown.Item
                key={label}
                as="button"
                type="button"
                onClick={() => this.copySummary(isReply)}
              >
                {label}
              </Dropdown.Item>
            ))}
            {!alertSummary.bug_number && user.isStaff && (
              <Dropdown.Item
                as="a"
                onClick={() => this.toggle('showFileBugModal')}
              >
                File bug
              </Dropdown.Item>
            )}
            {!alertSummary.bug_number &&
              severeAlertSeverities.includes(alertSummary.severity) &&
              user.isStaff && (
                <Dropdown.Item
                  as="a"
                  onClick={() => this.toggle('showCriticalFileBugModal')}
                >
                  Request backout
                </Dropdown.Item>
              )}
            {user.isStaff && (
              <React.Fragment>
                {!alertSummary.bug_number ? (
                  <Dropdown.Item
                    as="a"
                    onClick={() => this.toggle('showBugModal')}
                  >
                    Link to bug
                  </Dropdown.Item>
                ) : (
                  <Dropdown.Item
                    as="a"
                    onClick={() =>
                      this.changeAlertSummary({
                        bug_number: null,
                      })
                    }
                  >
                    Unlink from bug
                  </Dropdown.Item>
                )}
                <Dropdown.Item
                  as="a"
                  onClick={() => this.toggle('showAddCommentModal')}
                >
                  Add comment to bug
                </Dropdown.Item>
                <Dropdown.Item
                  as="a"
                  onClick={() => this.toggle('showNotesModal')}
                >
                  {!alertSummary.notes ? 'Add notes' : 'Edit notes'}
                </Dropdown.Item>
                {this.isResolved(alertStatus) && (
                  <Dropdown.Item
                    as="a"
                    onClick={() =>
                      this.changeAlertSummary({
                        status: summaryStatusMap.investigating,
                      })
                    }
                  >
                    Re-open
                  </Dropdown.Item>
                )}
                {this.isValidStatus(alertStatus, 'wontfix') && (
                  <Dropdown.Item
                    as="a"
                    onClick={() =>
                      this.changeAlertSummary({
                        status: summaryStatusMap.wontfix,
                      })
                    }
                  >
                    Mark as won&apos;t fix
                  </Dropdown.Item>
                )}

                {this.isValidStatus(alertStatus, 'backedout') && (
                  <Dropdown.Item
                    as="a"
                    onClick={() =>
                      this.changeAlertSummary({
                        status: summaryStatusMap.backedout,
                      })
                    }
                  >
                    Mark as backed out
                  </Dropdown.Item>
                )}

                {this.isValidStatus(alertStatus, 'fixed') && (
                  <Dropdown.Item
                    as="a"
                    onClick={() =>
                      this.changeAlertSummary({
                        status: summaryStatusMap.fixed,
                      })
                    }
                  >
                    Mark as fixed
                  </Dropdown.Item>
                )}

                <Dropdown.Item
                  as="a"
                  onClick={() => this.toggle('showTagsModal')}
                >
                  {!alertSummaryActiveTags.length ? 'Add tags' : 'Edit tags'}
                </Dropdown.Item>
              </React.Fragment>
            )}
          </Dropdown.Menu>
          {!isWeekend && <AlertStatusCountdown alertSummary={alertSummary} />}
        </Dropdown>
      </React.Fragment>
    );
  }
}

StatusDropdown.propTypes = {
  alertSummary: PropTypes.shape({}).isRequired,
  user: PropTypes.shape({}).isRequired,
  updateState: PropTypes.func.isRequired,
  issueTrackers: PropTypes.arrayOf(
    PropTypes.shape({
      text: PropTypes.string,
    }),
  ),
  repoModel: PropTypes.shape({}).isRequired,
  updateViewState: PropTypes.func.isRequired,
  filteredAlerts: PropTypes.arrayOf(PropTypes.shape({})),
  performanceTags: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
};
