import { useState, useEffect, useRef, useCallback } from 'react';
import PropTypes from 'prop-types';
import { Button, Dropdown, Nav } from 'react-bootstrap';
import { Tab, Tabs, TabList, TabPanel } from 'react-tabs';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faAngleDown,
  faAngleUp,
  faTimes,
  faEllipsisH,
} from '@fortawesome/free-solid-svg-icons';

import { thEvents } from '../../../helpers/constants';
import JobArtifacts from '../../../shared/JobArtifacts';
import JobTestGroups from '../JobTestGroups';
import { clearSelectedJob } from '../../../shared/stores/selectedJobStore';
import {
  usePinnedJobsStore,
  pinJob,
  addBug,
} from '../../../shared/stores/pinnedJobsStore';

import PerformanceTab from './PerformanceTab';
import AnnotationsTab from './AnnotationsTab';
import SimilarJobsTab from './SimilarJobsTab';
import SummaryTab from './summaryTab/SummaryTab';
import TabPlaceholder from './TabPlaceholder';

const getTabNames = ({ showPerf }) => {
  // The order in here has to match the order within the render method
  return [
    'summary',
    'artifacts',
    'annotations',
    'similar',
    'perf',
    'test-groups',
  ].filter((name) => !(name === 'perf' && !showPerf));
};

const getDefaultTabIndex = (status, { showPerf }) => {
  let idx = 0;
  const tabNames = getTabNames({ showPerf });
  const tabIndexes = tabNames.reduce(
    (acc, name) => ({ ...acc, [name]: idx++ }),
    {},
  );
  let tabIndex = showPerf ? tabIndexes.perf : tabIndexes.artifacts;
  if (['busted', 'testfailed', 'exception'].includes(status)) {
    tabIndex = tabIndexes.summary;
  }
  return tabIndex;
};

const TabsPanel = ({
  panelLoading = false,
  jobArtifactsLoading = false,
  jobDetails,
  jobLogUrls = [],
  logParseStatus = 'pending',
  bugs,
  perfJobDetail = [],
  jobRevision = null,
  classifications,
  togglePinBoardVisibility,
  classificationMap,
  logViewerFullUrl = null,
  selectedJob,
  selectedJobFull,
  currentRepo,
  testGroups = [],
  bugSuggestions = null,
  bugSuggestionsLoading = false,
  lineBugSuggestions = null,
  summary = null,
  summaryLoading = false,
  summaryError = null,
}) => {
  // Zustand hooks
  const pinnedJobs = usePinnedJobsStore((state) => state.pinnedJobs);
  const isPinBoardVisible = usePinnedJobsStore(
    (state) => state.isPinBoardVisible,
  );

  // Action handlers using standalone Zustand functions
  const clearSelectedJobAction = useCallback((countPinnedJobs) => {
    clearSelectedJob(countPinnedJobs);
  }, []);

  const pinJobAction = useCallback((job) => {
    pinJob(job);
  }, []);

  const addBugAction = useCallback((bug, job) => {
    addBug(bug, job);
  }, []);

  const [overflowTabs, setOverflowTabs] = useState([]);
  const [showOverflowDropdown, setShowOverflowDropdown] = useState(false);
  const [dropdownShow, setDropdownShow] = useState(false);

  const showPerf = !!perfJobDetail.length;

  const [tabIndex, setTabIndex] = useState(() =>
    selectedJob
      ? getDefaultTabIndex(selectedJob.resultStatus, { showPerf })
      : 0,
  );

  // The job whose tab the user chose themselves, by a click or a shortcut.
  const [pickedTabJobId, setPickedTabJobId] = useState(null);
  const pickTab = useCallback(
    (index) => {
      setTabIndex(index);
      setPickedTabJobId(selectedJob?.id ?? null);
    },
    [selectedJob?.id],
  );

  // Reset to the default tab whenever the job or the set of visible tabs
  // changes. This is derived during render (not in an effect) so the selected
  // tab is always consistent with the rendered tabs within a single commit —
  // an effect would briefly commit a frame with the selection on the wrong
  // tab, which flickers the tab header.
  const defaultTabKey = selectedJob ? `${selectedJob.id}-${showPerf}` : null;
  const [prevDefaultTabKey, setPrevDefaultTabKey] = useState(defaultTabKey);
  if (defaultTabKey !== prevDefaultTabKey) {
    setPrevDefaultTabKey(defaultTabKey);
    // The Performance tab shows up once the job is loaded. It is the default
    // tab of a job that has one, but not worth pulling the user away from a
    // tab they chose for this job while it was loading. The tabs before it
    // keep their index, so the choice still points at the same tab.
    const keepPickedTab = selectedJob?.id === pickedTabJobId && showPerf;
    if (!keepPickedTab) {
      // The choice is dropped with it: it holds while the job stays selected,
      // not for the next time the job is opened.
      setPickedTabJobId(null);
      if (selectedJob) {
        setTabIndex(getDefaultTabIndex(selectedJob.resultStatus, { showPerf }));
      }
    }
  }

  const tabListRef = useRef(null);
  const resizeObserverRef = useRef(null);

  const checkTabOverflow = useCallback(() => {
    if (!tabListRef.current) return;

    const container = tabListRef.current;
    const tabsContainer = container.querySelector('.tab-header-tabs');
    const controlsContainer = container.querySelector('#tab-header-buttons');

    if (!tabsContainer || !controlsContainer) return;

    const containerWidth = container.offsetWidth;
    const controlsWidth = controlsContainer.offsetWidth;
    const availableWidth = containerWidth - controlsWidth - 40; // 40px buffer for overflow button

    const tabs = Array.from(tabsContainer.children);
    let totalWidth = 0;
    let overflowIndex = -1;

    tabs.forEach((tab, index) => {
      totalWidth += tab.offsetWidth + 12; // 12px for tighter spacing
      if (totalWidth > availableWidth && overflowIndex === -1) {
        overflowIndex = index;
      }
    });

    const showPerf = !!perfJobDetail.length;
    const enableTestGroupsTab = testGroups && testGroups.length > 0;

    // Create tab data array (order must match the render method)
    const allTabs = [];
    allTabs.push({
      key: 'summary',
      label: 'Summary',
      index: allTabs.length,
    });
    allTabs.push({
      key: 'artifacts',
      label: 'Artifacts and Debugging Tools',
      index: allTabs.length,
    });
    allTabs.push({
      key: 'annotations',
      label: 'Annotations',
      index: allTabs.length,
    });
    allTabs.push({
      key: 'similar',
      label: 'Similar Jobs',
      index: allTabs.length,
    });

    if (showPerf) {
      allTabs.push({
        key: 'perf',
        label: 'Performance',
        index: allTabs.length,
      });
    }
    if (enableTestGroupsTab) {
      allTabs.push({
        key: 'testgroups',
        label: 'Test Groups',
        index: allTabs.length,
      });
    }

    if (container.closest('.mobile-job-details')) {
      tabs.forEach((tab, index) => {
        if (tab.getAttribute('role') === 'tab') {
          tab.style.display = index === tabIndex ? '' : 'none';
        }
      });
      setOverflowTabs(allTabs.filter((tab) => tab.index !== tabIndex));
      setShowOverflowDropdown(allTabs.length > 1);
      return;
    }

    // Use CSS to hide/show tabs instead of conditional rendering
    if (overflowIndex > -1 && overflowIndex < allTabs.length) {
      // Hide tabs that overflow
      tabs.forEach((tab, index) => {
        if (index >= overflowIndex) {
          tab.style.display = 'none';
        } else {
          tab.style.display = '';
        }
      });
      setOverflowTabs(allTabs.slice(overflowIndex));
      setShowOverflowDropdown(true);
    } else {
      // Show all tabs
      tabs.forEach((tab) => {
        tab.style.display = '';
      });
      setOverflowTabs([]);
      setShowOverflowDropdown(false);
    }
  }, [perfJobDetail, testGroups, tabIndex]);

  const setupResizeObserver = useCallback(() => {
    if (tabListRef.current && window.ResizeObserver) {
      resizeObserverRef.current = new ResizeObserver((entries) => {
        // Use requestAnimationFrame to prevent ResizeObserver loop errors
        window.requestAnimationFrame(() => {
          if (!Array.isArray(entries) || !entries.length) {
            return;
          }
          checkTabOverflow();
        });
      });
      resizeObserverRef.current.observe(tabListRef.current);
    }
  }, [checkTabOverflow]);

  const onSelectNextTab = useCallback(() => {
    const nextIndex = tabIndex + 1;
    const tabCount = getTabNames({
      showPerf: !!perfJobDetail.length,
    }).length;
    pickTab(nextIndex < tabCount ? nextIndex : 0);
  }, [tabIndex, perfJobDetail, pickTab]);

  const handleOverflowTabClick = useCallback(
    (newTabIndex) => {
      pickTab(newTabIndex);
      setDropdownShow(false);
    },
    [pickTab],
  );

  // Effect for setting up event listeners and resize observer
  useEffect(() => {
    window.addEventListener(thEvents.selectNextTab, onSelectNextTab);
    setupResizeObserver();
    // Initial check after component mounts
    const timeoutId = setTimeout(() => checkTabOverflow(), 100);

    return () => {
      window.removeEventListener(thEvents.selectNextTab, onSelectNextTab);
      if (resizeObserverRef.current) {
        resizeObserverRef.current.disconnect();
      }
      clearTimeout(timeoutId);
    };
  }, [onSelectNextTab, setupResizeObserver, checkTabOverflow]);

  // Effect for checking overflow when performance tab changes
  useEffect(() => {
    const timeoutId = setTimeout(() => checkTabOverflow(), 100);
    return () => clearTimeout(timeoutId);
  }, [checkTabOverflow]);

  const countPinnedJobs = Object.keys(pinnedJobs).length;
  const enableTestGroupsTab = testGroups && testGroups.length > 0;

  return (
    <div id="tabs-panel" role="region" aria-label="Job">
      {!!selectedJobFull && !!selectedJob && (
        <Tabs
          selectedTabClassName="selected-tab"
          selectedIndex={tabIndex}
          onSelect={pickTab}
        >
          <div className="tab-headers-wrapper" ref={tabListRef}>
            <TabList className="tab-headers">
              <span className="tab-header-tabs">
                <Tab>Summary</Tab>
                <Tab>Artifacts and Debugging Tools</Tab>
                <Tab>Annotations</Tab>
                <Tab>Similar Jobs</Tab>
                {showPerf && <Tab>Performance</Tab>}
                {enableTestGroupsTab && <Tab>Test Groups</Tab>}
                {showOverflowDropdown && overflowTabs.length > 0 && (
                  <Dropdown
                    className="d-inline-block ms-2 align-middle"
                    drop="down"
                    show={dropdownShow}
                    onToggle={(isOpen) => setDropdownShow(isOpen)}
                  >
                    <Dropdown.Toggle
                      variant="link"
                      className="bg-transparent text-light border-0 p-1 tab-overflow-toggle d-inline-flex align-items-center"
                      title="More tabs"
                      aria-label="More tab options"
                      bsPrefix="custom-dropdown-toggle"
                      style={{ height: '100%' }}
                    >
                      <FontAwesomeIcon
                        icon={faEllipsisH}
                        className="text-light"
                      />
                    </Dropdown.Toggle>
                    <Dropdown.Menu
                      align="start"
                      className="tab-overflow-menu"
                      style={{
                        zIndex: 10000,
                      }}
                      popperConfig={{
                        strategy: 'fixed',
                        modifiers: [
                          {
                            name: 'offset',
                            options: {
                              offset: [0, 4],
                            },
                          },
                          {
                            name: 'preventOverflow',
                            options: {
                              boundary: 'viewport',
                              padding: 8,
                            },
                          },
                          {
                            name: 'flip',
                            options: {
                              fallbackPlacements: ['bottom-end', 'top-end'],
                            },
                          },
                        ],
                      }}
                      renderOnMount
                    >
                      {overflowTabs.map((tab) => (
                        <Nav.Item key={tab.key}>
                          <Nav.Link
                            onClick={() => handleOverflowTabClick(tab.index)}
                            className={`py-2 text-light dropdown-item ${
                              tabIndex === tab.index ? 'active' : ''
                            }`}
                            style={{ cursor: 'pointer', display: 'block' }}
                          >
                            {tab.label}
                          </Nav.Link>
                        </Nav.Item>
                      ))}
                    </Dropdown.Menu>
                  </Dropdown>
                )}
              </span>
              <span
                id="tab-header-buttons"
                className="details-panel-controls pull-right"
              >
                <Button
                  id="pinboard-btn"
                  className="btn pinboard-btn-text"
                  onClick={togglePinBoardVisibility}
                  title={
                    isPinBoardVisible
                      ? 'Close the pinboard'
                      : 'Open the pinboard'
                  }
                >
                  PinBoard
                  {!!countPinnedJobs && (
                    <div
                      id="pin-count-group"
                      title={`You have ${countPinnedJobs} job${
                        countPinnedJobs > 1 ? 's' : ''
                      } pinned`}
                      className={`${
                        countPinnedJobs > 99 ? 'pin-count-group-3-digit' : ''
                      }`}
                    >
                      <div
                        className={`pin-count-text ${
                          countPinnedJobs > 99 ? 'pin-count-group-3-digit' : ''
                        }`}
                      >
                        {countPinnedJobs}
                      </div>
                    </div>
                  )}
                  <FontAwesomeIcon
                    icon={isPinBoardVisible ? faAngleDown : faAngleUp}
                    title={isPinBoardVisible ? 'expand' : 'collapse'}
                    className="ms-1"
                  />
                </Button>
                <Button
                  onClick={() => clearSelectedJobAction(countPinnedJobs)}
                  className="btn details-panel-close-btn bg-transparent border-0"
                  aria-label="Close"
                >
                  <FontAwesomeIcon icon={faTimes} title="Close" />
                </Button>
              </span>
            </TabList>
          </div>
          <TabPanel>
            <SummaryTab
              // Reset the tab's modal state when another job is selected.
              key={selectedJobFull?.id}
              panelLoading={panelLoading}
              summary={summary}
              summaryLoading={summaryLoading}
              summaryError={summaryError}
              selectedJob={selectedJobFull}
              jobLogUrls={jobLogUrls}
              jobDetails={jobDetails}
              logParseStatus={logParseStatus}
              logViewerFullUrl={logViewerFullUrl}
              addBug={addBugAction}
              pinJob={pinJobAction}
              currentRepo={currentRepo}
              bugSuggestions={bugSuggestions}
              bugSuggestionsLoading={bugSuggestionsLoading}
              lineBugSuggestions={lineBugSuggestions}
            />
          </TabPanel>
          {/* While the job is loading, a placeholder stands for the content
              of these tabs: they would show an empty list, or go and fetch
              with a job that is not loaded yet. The Summary tab, mounted
              above, shows the same placeholder itself. */}
          <TabPanel>
            {panelLoading ? (
              <TabPlaceholder />
            ) : (
              <JobArtifacts
                jobDetails={jobDetails}
                jobArtifactsLoading={jobArtifactsLoading}
                repoName={currentRepo.name}
                selectedJob={selectedJobFull}
              />
            )}
          </TabPanel>
          <TabPanel>
            {panelLoading ? (
              <TabPlaceholder />
            ) : (
              <AnnotationsTab
                classificationMap={classificationMap}
                classifications={classifications}
                bugs={bugs}
                selectedJobFull={selectedJobFull}
              />
            )}
          </TabPanel>
          <TabPanel>
            {panelLoading ? (
              <TabPlaceholder />
            ) : (
              <SimilarJobsTab
                repoName={currentRepo?.name}
                classificationMap={classificationMap}
                selectedJobFull={selectedJobFull}
              />
            )}
          </TabPanel>
          {showPerf && (
            <TabPanel>
              <PerformanceTab
                key={selectedJobFull?.id}
                selectedJobFull={selectedJobFull}
                currentRepo={currentRepo}
                repoName={currentRepo?.name}
                jobDetails={jobDetails}
                perfJobDetail={perfJobDetail}
                revision={jobRevision}
              />
            </TabPanel>
          )}
          {enableTestGroupsTab && (
            <TabPanel>
              <JobTestGroups testGroups={testGroups} />
            </TabPanel>
          )}
        </Tabs>
      )}
    </div>
  );
};

TabsPanel.propTypes = {
  classificationMap: PropTypes.shape({}).isRequired,
  jobDetails: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  panelLoading: PropTypes.bool,
  jobArtifactsLoading: PropTypes.bool,
  classifications: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  togglePinBoardVisibility: PropTypes.func.isRequired,
  bugs: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  selectedJob: PropTypes.shape({}),
  selectedJobFull: PropTypes.shape({}),
  currentRepo: PropTypes.shape({}),
  perfJobDetail: PropTypes.arrayOf(PropTypes.shape({})),
  jobRevision: PropTypes.string,
  jobLogUrls: PropTypes.arrayOf(PropTypes.shape({})),
  logParseStatus: PropTypes.string,
  logViewerFullUrl: PropTypes.string,
  testGroups: PropTypes.arrayOf(PropTypes.string),
  bugSuggestions: PropTypes.arrayOf(PropTypes.shape({})),
  bugSuggestionsLoading: PropTypes.bool,
  lineBugSuggestions: PropTypes.instanceOf(Map),
  summary: PropTypes.shape({}),
  summaryLoading: PropTypes.bool,
  summaryError: PropTypes.string,
};

export default TabsPanel;
