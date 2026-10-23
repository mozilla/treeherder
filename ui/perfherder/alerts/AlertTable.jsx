import React from 'react';
import PropTypes from 'prop-types';
import { Container, Form, Table, Row, Col } from 'react-bootstrap';
import orderBy from 'lodash/orderBy';
import xor from 'lodash/xor';

import {
  alertStatusMap,
  maximumVisibleAlertSummaryRows,
  browsertimeId,
} from '../perf-helpers/constants';
import {
  genericErrorMessage,
  errorMessageClass,
} from '../../helpers/constants';
import RepositoryModel from '../../models/repository';
import {
  getInitializedAlerts,
  containsText,
  updateAlertSummary,
  groupAlertsByJob,
  fetchOriginatingJobs,
  fetchPushDistance,
} from '../perf-helpers/helpers';
import TruncatedText from '../../shared/TruncatedText';
import ErrorBoundary from '../../shared/ErrorBoundary';
import TableColumnHeader from '../shared/TableColumnHeader';
import SortButtonDisabled from '../shared/SortButtonDisabled';
import { tableSort, getNextSort, sort, sortTables } from '../perf-helpers/sort';

import AlertTableRow from './AlertTableRow';
import AlertJobNameRow from './AlertJobNameRow';
import AlertHeader from './AlertHeader';
import StatusDropdown from './StatusDropdown';
import DownstreamSummary from './DownstreamSummary';
import AlertActionPanel from './AlertActionPanel';
import SelectAlertsDropdown from './SelectAlertsDropdown';
import CollapsableRows from './CollapsableRows';

const getStarredIds = (alerts) =>
  alerts.filter((alert) => alert.starred).map((alert) => alert.id);

export default class AlertTable extends React.Component {
  constructor(props) {
    super(props);
    this.statusDropdownRef = React.createRef();
    this.isConfirmingCulprit = false;
    this.state = {
      alertSummary: null,
      // bug id is only valid for the revision it was confirmed on
      confirmedCulprit: null,
      jobsLoading: true,
      downstreamIds: [],
      filteredAlerts: [],
      filteredAndSortedAlerts: [],
      allSelected: false,
      selectedAlerts: [],
      tableConfig: {
        Test: {
          name: 'Test',
          sortValue: 'title',
          currentSort: tableSort.default,
        },
        Platform: {
          name: 'Platform',
          sortValue: 'machine_platform',
          currentSort: tableSort.default,
        },
        TagsOptions: {
          name: 'Tags & Options',
          sortValue: 'tags',
          currentSort: tableSort.default,
        },
        Magnitude: {
          name: 'Magnitude of Change',
          sortValue: 'amount_abs',
          currentSort: tableSort.default,
        },
        Confidence: {
          name: 'Confidence',
          sortValue: 'confidence_level_rank',
          currentSort: tableSort.default,
        },
        DebuggingInformation: {
          name: 'Debug Tools',
          sortValue: '',
          currentSort: tableSort.default,
        },
        NoiseProfile: {
          name: 'Information',
          sortValue: 'noise_profile',
          currentSort: tableSort.default,
        },
      },
    };
    this.starredOnLoad = new Set();
    this.snapshotSummaryId = null;
  }

  componentDidMount() {
    this.processAlerts();
  }

  componentWillUnmount() {
    this.unmounted = true;
  }

  componentDidUpdate(prevProps) {
    const { filters, alertSummary } = this.props;

    if (prevProps.filters !== filters) {
      this.updateFilteredAlerts();
    }
    if (prevProps.alertSummary !== alertSummary) {
      this.processAlerts();
    }
  }

  processAlerts = () => {
    const { alertSummary = null, optionCollectionMap } = this.props;

    const alerts = getInitializedAlerts(alertSummary, optionCollectionMap);
    alertSummary.alerts = orderBy(alerts, ['title'], ['desc']);

    const starredIds = getStarredIds(alerts);
    const isNewSummary = alertSummary.id !== this.snapshotSummaryId;
    if (isNewSummary) {
      this.snapshotSummaryId = alertSummary.id;
      this.starredOnLoad = new Set(starredIds);
    }
    const previousStarredIds = getStarredIds(
      this.state.alertSummary?.alerts ?? [],
    );
    const isStarRefresh =
      !isNewSummary && xor(starredIds, previousStarredIds).length > 0;

    this.setState({ alertSummary, jobsLoading: true }, () => {
      this.getDownstreamList();
      this.updateFilteredAlerts(isStarRefresh);
      this.loadOriginatingJobs();
    });
  };

  getCulpritBugId = () => {
    const { confirmedCulprit, alertSummary } = this.state;
    return confirmedCulprit?.revision === alertSummary.revision
      ? confirmedCulprit.bugId
      : null;
  };

  setCulpritBugId = (bugId) => {
    const { alertSummary } = this.state;
    this.setState({
      confirmedCulprit: { revision: alertSummary.revision, bugId },
    });
  };

  // Yes on the Confirm culprit modal: file a regression bug for a regression,
  // or comment on the culprit bug for an improvement.
  confirmCulprit = async (bugId, isRegression) => {
    const { updateViewState } = this.props;
    const statusDropdown = this.statusDropdownRef.current;
    if (!statusDropdown || this.isConfirmingCulprit) return;

    this.isConfirmingCulprit = true;
    const action = isRegression
      ? 'file the regression bug'
      : 'comment on the bug';
    try {
      const { failureStatus, data } = isRegression
        ? await statusDropdown.fileBug(bugId)
        : await statusDropdown.addComment(bugId);
      if (failureStatus) {
        updateViewState({
          errorMessages: [`Failed to ${action}: ${data || failureStatus}`],
        });
      } else {
        // only remember the culprit once the action went through
        this.setCulpritBugId(bugId);
      }
    } catch (error) {
      updateViewState({
        errorMessages: [`Failed to ${action}: ${error.message || error}`],
      });
    } finally {
      this.isConfirmingCulprit = false;
    }
  };

  loadOriginatingJobs = async () => {
    const { alertSummary } = this.state;
    const jobsByAlertId = await fetchOriginatingJobs(alertSummary);

    // ignore the result if the summary changed while fetching
    if (this.unmounted || this.state.alertSummary !== alertSummary) {
      return;
    }
    alertSummary.alerts.forEach((alert) => {
      alert.originating_job = jobsByAlertId[alert.id];
    });

    // regroup in place, keeping the user's sort and selection
    this.setState((prevState) => ({
      jobsLoading: false,
      filteredAndSortedAlerts: groupAlertsByJob(
        prevState.filteredAndSortedAlerts,
      ),
    }));

    // then resolve the distance (in pushes) to the previous run of each
    // distinct job, which needs further requests
    const previousRuns = Object.values(jobsByAlertId)
      .map((job) => job.previousRun)
      .filter(Boolean);
    const distances = new Map();
    await Promise.all(
      [...new Set(previousRuns.map((run) => run.revision))].map(
        async (revision) => {
          distances.set(
            revision,
            await fetchPushDistance(
              alertSummary.repository,
              revision,
              alertSummary.revision,
            ),
          );
        },
      ),
    );
    if (this.unmounted || this.state.alertSummary !== alertSummary) {
      return;
    }
    previousRuns.forEach((run) => {
      run.pushes = distances.get(run.revision);
    });
    // new array so the rows re-render with the distances
    this.setState((prevState) => ({
      filteredAndSortedAlerts: [...prevState.filteredAndSortedAlerts],
    }));
  };

  getDownstreamList = () => {
    const { alertSummary } = this.state;

    const downstreamIds = [
      ...new Set(
        alertSummary.alerts
          .map((alert) => {
            if (
              alert.status === alertStatusMap.downstream &&
              alert.summary_id !== alertSummary.id
            ) {
              return [alert.summary_id];
            }
            return [];
          })
          .reduce((a, b) => [...a, ...b], []),
      ),
    ];

    this.setState({ downstreamIds });
  };

  filterAlert = (alert) => {
    const {
      hideDownstream,
      hideAssignedToOthers,
      filterText,
    } = this.props.filters;
    const { username } = this.props.user;
    const { alertSummary } = this.state;

    const notRelatedDownstream =
      alert.summary_id === alertSummary.id ||
      alert.status !== alertStatusMap.downstream;
    const concealableReassigned =
      hideDownstream &&
      alert.status === alertStatusMap.reassigned &&
      alert.related_summary_id !== alertSummary.id;
    const concealableDownstream =
      hideDownstream && alert.status === alertStatusMap.downstream;
    const concealableInvalid =
      hideDownstream && alert.status === alertStatusMap.invalid;
    const concealableInfra =
      hideDownstream && alert.status === alertStatusMap.infra;
    const concealableAssignedToOthers =
      hideAssignedToOthers && alertSummary.assignee_username !== username;

    const matchesFilters =
      notRelatedDownstream &&
      !concealableReassigned &&
      !concealableDownstream &&
      !concealableInvalid &&
      !concealableInfra &&
      !concealableAssignedToOthers;

    if (!filterText) return matchesFilters;

    const textToTest = `${alert.title} ${
      alertSummary.bug_number?.toString()
    } ${alertSummary.revision.toString()}`;

    // searching with filter input and one or more metricFilter buttons on
    // will produce different results compared to when all filters are off
    return containsText(textToTest, filterText) && matchesFilters;
  };

  getAlertsSortedByDefault = (filteredAlerts) => {
    const fields = [
      (alert) => this.starredOnLoad.has(alert.id),
      'backfill_record',
      'is_regression',
      'confidence_level_rank',
      't_value',
      'amount_abs',
      'title',
    ];
    const sortOrders = ['desc', 'asc', 'desc', 'desc', 'desc', 'desc', 'asc'];
    return orderBy(filteredAlerts, fields, sortOrders);
  };

  getAlertsInPreviousOrder = (filteredAlerts, previousAlerts) => {
    const rankById = new Map(
      previousAlerts.map((alert, index) => [alert.id, index]),
    );
    return orderBy(filteredAlerts, [
      (alert) => rankById.get(alert.id) ?? Infinity,
    ]);
  };

  updateFilteredAlerts = (keepOrder = false) => {
    const {
      alertSummary,
      tableConfig,
      filteredAndSortedAlerts: previousAlerts,
    } = this.state;
    if (!keepOrder) {
      Object.keys(tableConfig).forEach((key) => {
        tableConfig[key].currentSort = tableSort.default;
      });
    }

    const filteredAlerts = alertSummary.alerts.filter((alert) =>
      this.filterAlert(alert),
    );
    const filteredAndSortedAlerts = groupAlertsByJob(
      keepOrder
        ? this.getAlertsInPreviousOrder(filteredAlerts, previousAlerts)
        : this.getAlertsSortedByDefault(filteredAlerts),
    );
    this.setState({
      tableConfig,
      filteredAlerts,
      filteredAndSortedAlerts,
      allSelected: false,
      selectedAlerts: [],
    });
  };

  updateAssignee = async (newAssigneeUsername) => {
    const {
      updateAlertSummary: updateAlertSummaryProp = updateAlertSummary,
      updateViewState,
      fetchAlertSummaries,
    } = this.props;
    const updateAlertSummaryFunc = updateAlertSummaryProp;
    const { alertSummary } = this.state;

    const { data, failureStatus } = await updateAlertSummaryFunc(
      alertSummary.id,
      {
        assignee_username: newAssigneeUsername,
      },
    );

    if (!failureStatus) {
      // now refresh UI, by syncing with backend
      fetchAlertSummaries(alertSummary.id);
    } else {
      updateViewState({
        errorMessages: [
          `Failed to set new assignee "${newAssigneeUsername}". (${data})`,
        ],
      });
    }

    return { failureStatus };
  };

  changeRevision = async (newRevisionTo, newRevisionFrom) => {
    const {
      updateAlertSummary: updateAlertSummaryProp = updateAlertSummary,
      updateViewState,
      fetchAlertSummaries,
    } = this.props;
    const updateAlertSummaryFunc = updateAlertSummaryProp;
    const { alertSummary } = this.state;
    const { data, failureStatus } = await updateAlertSummaryFunc(
      alertSummary.id,
      {
        ...(newRevisionTo && { revision: newRevisionTo }),
        ...(newRevisionFrom && { prev_push_revision: newRevisionFrom }),
      },
    );

    if (!failureStatus) {
      // now refresh UI, by syncing with backend
      fetchAlertSummaries(alertSummary.id);
    } else {
      updateViewState({
        errorMessages: [`Failed to set revisions. (${data})`],
      });
    }

    return { failureStatus };
  };

  setSelectedAlerts = ({ selectedAlerts, allSelected }) =>
    this.setState({
      selectedAlerts,
      allSelected,
    });

  onChangeSort = (currentColumn) => {
    const { tableConfig } = this.state;
    const { filteredAlerts } = this.state;
    const { default: defaultSort } = tableSort;
    const { currentSort, sortValue } = currentColumn;
    const nextSort = getNextSort(currentSort);

    Object.keys(tableConfig).forEach((key) => {
      tableConfig[key].currentSort = defaultSort;
    });
    currentColumn.currentSort = nextSort;
    let filteredAndSortedAlerts = this.getAlertsSortedByDefault(filteredAlerts);
    if (nextSort !== defaultSort) {
      filteredAndSortedAlerts = sort(
        sortValue,
        nextSort,
        filteredAlerts,
        sortTables.alert,
      );
    }
    filteredAndSortedAlerts = groupAlertsByJob(filteredAndSortedAlerts);

    this.setState({ filteredAndSortedAlerts, tableConfig });
  };

  render() {
    const {
      user,
      projects,
      frameworks,
      alertSummaries,
      issueTrackers = [],
      fetchAlertSummaries,
      updateViewState,
      modifyAlert = undefined,
      modifyAlerts = undefined,
      performanceTags,
      lastClickedGraphAlertId,
      setLastClickedGraphAlertId,
    } = this.props;
    const {
      alertSummary,
      downstreamIds,
      filteredAlerts,
      allSelected,
      selectedAlerts,
      tableConfig,
      filteredAndSortedAlerts,
      jobsLoading,
    } = this.state;

    const downstreamIdsLength = downstreamIds.length;
    const repo = alertSummary
      ? projects.find((repo) => repo.name === alertSummary.repository)
      : null;
    const repoModel = new RepositoryModel(repo);

    return (
      <Container fluid className="px-0 max-width-default">
        <ErrorBoundary
          errorClasses={errorMessageClass}
          message={genericErrorMessage}
        >
          {filteredAlerts.length > 0 && alertSummary && (
            <Form>
              <Container fluid className="bg-lightgray border">
                <Row className="px-0 max-width-default">
                  <Col
                    xs={10}
                    className="text-left alert-summary-header-element"
                  >
                    <Form.Group className="d-inline-flex align-items-top">
                      <SelectAlertsDropdown
                        setSelectedAlerts={this.setSelectedAlerts}
                        user={user}
                        filteredAlerts={filteredAlerts}
                        allSelected={allSelected}
                        alertSummaryId={alertSummary.id.toString()}
                      />
                      <AlertHeader
                        frameworks={frameworks}
                        alertSummary={alertSummary}
                        repoModel={repoModel}
                        issueTrackers={issueTrackers}
                        user={user}
                        updateAssignee={this.updateAssignee}
                        changeRevision={this.changeRevision}
                        updateViewState={updateViewState}
                        culpritBugId={this.getCulpritBugId()}
                        onConfirmCulprit={this.confirmCulprit}
                      />
                    </Form.Group>
                  </Col>
                  <Col className="d-flex justify-content-end p-2">
                    <StatusDropdown
                      ref={this.statusDropdownRef}
                      alertSummary={alertSummary}
                      updateState={(state) => this.setState(state)}
                      repoModel={repoModel}
                      updateViewState={updateViewState}
                      issueTrackers={issueTrackers}
                      user={user}
                      filteredAlerts={filteredAlerts}
                      frameworks={frameworks}
                      performanceTags={performanceTags}
                      culpritBugId={this.getCulpritBugId()}
                    />
                  </Col>
                </Row>
              </Container>

              <Table className="compare-table mb-0">
                <tbody>
                  <tr className="border subtest-header">
                    <th className="table-width-xs" aria-label="Select alerts">
                      {' '}
                    </th>
                    <th aria-label="Star alert or open graph"> </th>
                    <th className="align-middle">
                      <TableColumnHeader
                        column={tableConfig.Test}
                        data-testid={`${alertSummary.id} ${tableConfig.Test}`}
                        onChangeSort={this.onChangeSort}
                      />
                    </th>
                    <th className="align-middle">
                      <TableColumnHeader
                        column={tableConfig.Platform}
                        onChangeSort={this.onChangeSort}
                      />
                    </th>
                    {alertSummary.framework === browsertimeId && (
                      <th className="align-middle text-nowrap">
                        <span
                          data-testid={`${alertSummary.id} ${tableConfig.DebuggingInformation.name}`}
                        >
                          {tableConfig.DebuggingInformation.name}
                        </span>
                        <SortButtonDisabled
                          column={tableConfig.DebuggingInformation}
                        />
                      </th>
                    )}
                    <th className="align-middle">
                      <TableColumnHeader
                        column={tableConfig.NoiseProfile}
                        onChangeSort={this.onChangeSort}
                      />
                    </th>
                    <th className="align-middle text-nowrap">
                      <span>{tableConfig.TagsOptions.name}</span>
                      <SortButtonDisabled column={tableConfig.TagsOptions} />
                    </th>
                    <th className="align-middle">
                      <TableColumnHeader
                        column={tableConfig.Magnitude}
                        onChangeSort={this.onChangeSort}
                      />
                    </th>
                    <th className="align-middle">
                      <TableColumnHeader
                        column={tableConfig.Confidence}
                        onChangeSort={this.onChangeSort}
                      />
                    </th>
                  </tr>
                  {filteredAndSortedAlerts.length <=
                    maximumVisibleAlertSummaryRows &&
                    filteredAndSortedAlerts.map((alert, index) => (
                      <React.Fragment key={alert.id}>
                        <AlertJobNameRow
                          alert={alert}
                          previousAlert={filteredAndSortedAlerts[index - 1]}
                          alerts={filteredAndSortedAlerts}
                          jobsLoading={jobsLoading}
                          alertSummary={alertSummary}
                        />
                        <AlertTableRow
                          alertSummary={alertSummary}
                          alert={alert}
                          frameworks={frameworks}
                          user={user}
                          updateSelectedAlerts={(alerts) =>
                            this.setState(alerts)
                          }
                          selectedAlerts={selectedAlerts}
                          updateViewState={updateViewState}
                          modifyAlert={modifyAlert}
                          fetchAlertSummaries={fetchAlertSummaries}
                          lastClickedGraphAlertId={lastClickedGraphAlertId}
                          setLastClickedGraphAlertId={
                            setLastClickedGraphAlertId
                          }
                        />
                      </React.Fragment>
                    ))}
                  {filteredAndSortedAlerts.length >
                    maximumVisibleAlertSummaryRows && (
                    <CollapsableRows
                      filteredAndSortedAlerts={filteredAndSortedAlerts}
                      alertSummary={alertSummary}
                      jobsLoading={jobsLoading}
                      frameworks={frameworks}
                      user={user}
                      updateSelectedAlerts={(alerts) => this.setState(alerts)}
                      selectedAlerts={selectedAlerts}
                      updateViewState={updateViewState}
                      modifyAlert={modifyAlert}
                      fetchAlertSummaries={fetchAlertSummaries}
                      lastClickedGraphAlertId={lastClickedGraphAlertId}
                      setLastClickedGraphAlertId={setLastClickedGraphAlertId}
                    />
                  )}
                  {downstreamIdsLength > 0 && (
                    <tr
                      className={`${
                        alertSummary.notes
                          ? 'border-top border-start border-end'
                          : 'border'
                      }`}
                    >
                      <td
                        colSpan="9"
                        className="text-left text-muted ps-3 py-4"
                      >
                        <span className="font-weight-bold">
                          Downstream alert summaries:{' '}
                        </span>
                        {downstreamIds.map((id, index) => (
                          <DownstreamSummary
                            key={id}
                            id={id}
                            alertSummaries={alertSummaries}
                            position={downstreamIdsLength - 1 - index}
                            updateViewState={updateViewState}
                          />
                        ))}
                      </td>
                    </tr>
                  )}
                </tbody>
              </Table>
              {alertSummary.notes ||
              allSelected ||
              selectedAlerts.length > 0 ? (
                <div className="border mb-4 sticky-footer max-width-default text-left text-muted p-0">
                  {alertSummary.notes && (
                    <div className="bg-white px-3 py-4">
                      <TruncatedText
                        variant="darker-info"
                        title="Notes: "
                        maxLength={167}
                        text={alertSummary.notes}
                      />
                    </div>
                  )}
                  {selectedAlerts.length > 0 && (
                    <AlertActionPanel
                      selectedAlerts={selectedAlerts}
                      allSelected={allSelected}
                      alertSummaries={alertSummaries}
                      alertSummary={alertSummary}
                      fetchAlertSummaries={fetchAlertSummaries}
                      updateState={(state) => this.setState(state)}
                      updateViewState={updateViewState}
                      modifyAlerts={modifyAlerts}
                    />
                  )}
                </div>
              ) : (
                <br />
              )}
            </Form>
          )}
        </ErrorBoundary>
      </Container>
    );
  }
}

AlertTable.propTypes = {
  alertSummary: PropTypes.shape({}),
  user: PropTypes.shape({}).isRequired,
  alertSummaries: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  issueTrackers: PropTypes.arrayOf(PropTypes.shape({})),
  optionCollectionMap: PropTypes.shape({}).isRequired,
  filters: PropTypes.shape({
    filterText: PropTypes.string,
    hideDownstream: PropTypes.bool,
    hideAssignedToOthers: PropTypes.bool,
  }).isRequired,
  fetchAlertSummaries: PropTypes.func.isRequired,
  updateViewState: PropTypes.func.isRequired,
  modifyAlert: PropTypes.func,
  modifyAlerts: PropTypes.func,
  updateAlertSummary: PropTypes.func,
  projects: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  performanceTags: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
};
