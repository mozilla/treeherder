import { Fragment, useState, useCallback, useEffect, useMemo } from 'react';
import PropTypes from 'prop-types';
import { Button } from 'react-bootstrap';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faAngleDown, faAngleUp } from '@fortawesome/free-solid-svg-icons';

import {
  buildFailureSuggestions,
  matchBugSuggestions,
  computeSummaryDivergence,
  findNewFailureLines,
  groupFailureLines,
  listTestsByOutcome,
  withLineBugSuggestions,
  withWorkerLines,
} from '../../../../helpers/testSummary';
import {
  requiredInternalOccurrences,
  thEvents,
} from '../../../../helpers/constants';
import { getResultState, isReftest } from '../../../../helpers/job';
import { getReftestUrl } from '../../../../helpers/url';
import BugFiler from '../../../../shared/BugFiler';
import InternalIssueFiler from '../../../../shared/InternalIssueFiler';
import ListItem from '../../../../shared/tabs/failureSummary/ListItem';
import SuggestionsListItem from '../../../../shared/tabs/failureSummary/SuggestionsListItem';
import TabPlaceholder from '../TabPlaceholder';

import FoldedLines from './FoldedLines';
import NewFailuresMessage from './NewFailuresMessage';
import SummaryItem from './SummaryItem';
import TestOutcomeList from './TestOutcomeList';

const OUTCOME_LIST_ID = 'summary-outcome-list';

// The counts of the summary line that open the list of their tests.
const OUTCOME_LISTS = [
  { outcome: 'skipped', label: 'skipped', title: 'Skipped tests' },
  {
    outcome: 'knownIntermittent',
    label: 'known intermittent',
    title: 'Known intermittent tests',
  },
  {
    outcome: 'notFinished',
    label: 'not finished',
    title: 'Tests not finished',
  },
];

// A count of the summary line. With tests behind it, it is the button that
// shows and hides their list.
const OutcomeCount = ({ count, label, open, onToggle }) =>
  count > 0 ? (
    <Button
      variant="link"
      className="summary-count-toggle text-muted"
      onClick={onToggle}
      aria-expanded={open}
      aria-controls={open ? OUTCOME_LIST_ID : undefined}
    >
      {count} {label}
      <FontAwesomeIcon icon={open ? faAngleUp : faAngleDown} className="ms-1" />
    </Button>
  ) : (
    <span className="text-muted">
      {count} {label}
    </span>
  );

OutcomeCount.propTypes = {
  count: PropTypes.number.isRequired,
  label: PropTypes.string.isRequired,
  open: PropTypes.bool.isRequired,
  onToggle: PropTypes.func.isRequired,
};

const SummaryTab = ({
  panelLoading = false,
  summary = null,
  summaryLoading = false,
  summaryError = null,
  selectedJob,
  jobLogUrls = [],
  jobDetails = [],
  logParseStatus = 'pending',
  logViewerFullUrl = null,
  addBug = null,
  pinJob,
  currentRepo,
  bugSuggestions = null,
  bugSuggestionsLoading = false,
  lineBugSuggestions = null,
}) => {
  const [isBugFilerOpen, setIsBugFilerOpen] = useState(false);
  const [isInternalIssueFilerOpen, setIsInternalIssueFilerOpen] =
    useState(false);
  const [activeSuggestion, setActiveSuggestion] = useState(null);

  const failureSuggestions = useMemo(
    () => buildFailureSuggestions(summary),
    [summary],
  );

  // Lines the classic list does not hold (all of them when the log was not
  // parsed) get their bugs from their own text instead. The worker's own
  // lines (a max-run-time abort) cannot be in the artifact, so they are taken
  // from the classic list. Without an artifact there is no summary to
  // complete: the classic list is then shown as is.
  const suggestions = useMemo(() => {
    const matched = withLineBugSuggestions(
      matchBugSuggestions(failureSuggestions, bugSuggestions || []),
      lineBugSuggestions,
    );
    return summary ? withWorkerLines(matched, bugSuggestions || []) : matched;
  }, [summary, failureSuggestions, bugSuggestions, lineBugSuggestions]);

  // Compare the two summaries once both are loaded. When they disagree, the
  // classic Failure Summary is rendered stacked below the summary so no
  // failure line is lost to the reader.
  const divergence = useMemo(
    () =>
      summary && bugSuggestions && !bugSuggestionsLoading
        ? computeSummaryDivergence(suggestions, bugSuggestions)
        : { diverged: false, onlyInSummary: [], onlyInClassic: [] },
    [summary, suggestions, bugSuggestions, bugSuggestionsLoading],
  );

  // New failure lines of both lists, flagged exactly as the Failure Summary tab
  // flagged them. Only the API's lines carry the data this needs
  // (`failure_new_in_rev` / `counter`); the summary lines borrow it from the API
  // line with the same text, in matchBugSuggestions. Not memoized: that call
  // mutates and returns the same array, so a memo keyed on `suggestions` would
  // miss the bug suggestions arriving.
  const newSummaryFailures = findNewFailureLines(suggestions, currentRepo.name);
  const newClassicFailures = findNewFailureLines(
    bugSuggestions || [],
    currentRepo.name,
  );

  // A test keeps its first lines in sight, a harness error what names it, and
  // the rest folds under a row that shows it (see groupFailureLines). The line flagged "NEW", which the
  // banner points at, is never one of the folded ones. Opening a fold is the
  // job's choice, the next job starts with them all folded.
  const newLineIndex = newSummaryFailures.firstIndex;
  const lineGroups = useMemo(
    () => groupFailureLines(suggestions, { newIndex: newLineIndex }),
    [suggestions, newLineIndex],
  );
  const [foldChoice, setFoldChoice] = useState({ jobId: null, open: {} });
  const foldChoices =
    foldChoice.jobId === selectedJob.id ? foldChoice.open : {};

  // The classic failure summary is shown whenever the API returned lines.
  // Anything narrower hides data the reader can no longer reach elsewhere:
  // this tab replaced the Failure Summary tab, and a job can have bug
  // suggestions with no summary.jsonl at all (nothing to diverge from).
  const hasClassicLines = !!bugSuggestions?.length;

  // The classic failure summary is a second opinion on failures the summary
  // above already lists, so it sits under a heading that folds it away, folded
  // by default. Not when it holds lines the summary does not (an infra or
  // harness error the artifact cannot see): a reader classifying from the
  // summary alone would miss them, so the heading counts them and the section
  // starts open. When the artifact found nothing, it is the only content there
  // is: shown as is, with no heading, nothing to fold, and no border or note
  // setting it apart from a summary with nothing in it.
  const summaryIsEmpty = !summaryLoading && suggestions.length === 0;
  const classicFoldable = !summaryIsEmpty;
  const classicOnlyCount = divergence.onlyInClassic.length;
  // The reader's own choice once made; until then the divergence decides.
  const [showClassic, setShowClassic] = useState(null);
  const [prevSummaryIsEmpty, setPrevSummaryIsEmpty] = useState(summaryIsEmpty);
  if (summaryIsEmpty !== prevSummaryIsEmpty) {
    // The artifact finished loading (or another job was selected): forget the
    // choice rather than keeping the previous job's.
    setPrevSummaryIsEmpty(summaryIsEmpty);
    setShowClassic(null);
  }
  const classicOpen = !classicFoldable || (showClassic ?? classicOnlyCount > 0);

  // The tests behind the "skipped", "known intermittent" and "not finished"
  // counts, listed on a click on the count, one list at a time. The choice is
  // the job's: the next one starts with them all folded.
  const outcomeLists = useMemo(() => listTestsByOutcome(summary), [summary]);
  const [outcomeChoice, setOutcomeChoice] = useState({
    jobId: null,
    outcome: null,
  });
  const openOutcome =
    outcomeChoice.jobId === selectedJob.id ? outcomeChoice.outcome : null;
  const openOutcomeList = OUTCOME_LISTS.find(
    ({ outcome }) => outcome === openOutcome && outcomeLists[outcome].length,
  );
  const outcomeCount = ({ outcome, label }) => (
    <OutcomeCount
      count={summary.counts[outcome] || 0}
      label={label}
      open={openOutcomeList?.outcome === outcome}
      onToggle={() =>
        setOutcomeChoice({
          jobId: selectedJob.id,
          outcome: openOutcomeList?.outcome === outcome ? null : outcome,
        })
      }
    />
  );

  // Number of failing tests (not error lines — a test can emit several).
  const failedCount = summary?.counts.failed || 0;
  // Failures that are not tests (harness errors, leaks, crashes): listed below
  // but not counted as failed tests, a job can pass with some.
  const otherFailures = summary?.otherFailures || 0;

  const fileBug = useCallback(
    (suggestion) => {
      pinJob(selectedJob);
      setActiveSuggestion(suggestion);
      setIsBugFilerOpen(true);
    },
    [pinJob, selectedJob],
  );

  const fileInternalIssue = useCallback(
    (suggestion) => {
      pinJob(selectedJob);
      setActiveSuggestion(suggestion);
      setIsInternalIssueFilerOpen(true);
    },
    [pinJob, selectedJob],
  );

  // An internal issue filed from the pin board escalates to a real Bugzilla
  // bug once it has been seen enough times. The listener lived in the Failure
  // Summary tab until that tab was removed.
  const checkInternalFailureOccurrences = useCallback(
    (bugInternalId) => {
      const classicSuggestions = bugSuggestions || [];
      const existingBug = classicSuggestions
        .flatMap((s) => s.bugs.open_recent)
        .filter((bug) => bug.id === null)
        .find((bug) => bug.internal_id === bugInternalId);
      if (!existingBug) return;

      if (existingBug.occurrences >= requiredInternalOccurrences - 1) {
        existingBug.occurrences += 1;
        fileBug(
          classicSuggestions.find((s) =>
            s.bugs.open_recent.some(
              (bug) => bug.internal_id === existingBug.internal_id,
            ),
          ),
        );
      }
    },
    [bugSuggestions, fileBug],
  );

  useEffect(() => {
    const onInternalIssueClassification = (event) =>
      checkInternalFailureOccurrences(event.detail.internalBugId);

    window.addEventListener(
      thEvents.internalIssueClassification,
      onInternalIssueClassification,
    );

    return () =>
      window.removeEventListener(
        thEvents.internalIssueClassification,
        onInternalIssueClassification,
      );
  }, [checkInternalFailureOccurrences]);

  const bugFilerCallback = async (data) => {
    await addBug({ id: data.id, newBug: data.id });
    window.dispatchEvent(new CustomEvent(thEvents.saveClassification));
    window.open(data.url);
  };

  const internalIssueFilerCallback = async (data) => {
    await addBug({ ...data, newBug: `i${data.internal_id}` });
    window.dispatchEvent(new CustomEvent(thEvents.saveClassification));
    checkInternalFailureOccurrences(data.internal_id);
  };

  const logs = jobLogUrls.filter(
    (jlu) => !jlu.name.includes('perfherder-data'),
  );
  const jobLogsAllParsed =
    logs.length > 0 && logs.every((jlu) => jlu.parse_status !== 'pending');

  // What the tab shows comes from three loads: the job, its summary artifact
  // and its bug suggestions. Rendering them as they land makes the tab change
  // several times over for one job (a line saying there is no summary, then
  // the summary, then its bugs and the classic section), so a placeholder
  // stands for all of it until the last one is in.
  const loading = panelLoading || summaryLoading || bugSuggestionsLoading;

  return (
    <div id="summary-tab" role="region" aria-label="Summary">
      {/* The placeholder and the content take turns in one slot, so the
          filers below keep their place, and what is typed in them, when the
          summary loads again (the job went from running to completed). */}
      {loading ? (
        <TabPlaceholder />
      ) : (
        <>
          {!!summary && (
            <p className="failure-summary-line-empty mb-0">
              <strong>{summary.counts.total}</strong> tests:{' '}
              <span className="text-success">
                {summary.counts.passed || 0} passed
              </span>
              {', '}
              <span className={failedCount ? 'text-danger' : ''}>
                {failedCount} failed
              </span>
              {', '}
              {/* Always rendered, zero included, so the row keeps one shape. */}
              {outcomeCount(OUTCOME_LISTS[0])}
              {summary.counts.knownIntermittent > 0 && (
                <>
                  {', '}
                  {outcomeCount(OUTCOME_LISTS[1])}
                </>
              )}
              {/* Tests the harness stopped before it could finish them. */}
              {summary.counts.notFinished > 0 && (
                <>
                  {', '}
                  {outcomeCount(OUTCOME_LISTS[2])}
                </>
              )}
              {otherFailures > 0 && (
                <>
                  {', '}
                  <span className="text-muted">
                    {otherFailures} other{' '}
                    {otherFailures === 1 ? 'error' : 'errors'}
                  </span>
                </>
              )}
            </p>
          )}
          <ul className="list-unstyled w-100 h-100 mb-0 overflow-auto text-small font-size-11">
            {openOutcomeList && (
              <li>
                <TestOutcomeList
                  id={OUTCOME_LIST_ID}
                  title={`${openOutcomeList.title} (${summary.counts[openOutcomeList.outcome]})`}
                  groups={outcomeLists[openOutcomeList.outcome]}
                />
              </li>
            )}
            {summaryError && <ListItem text={summaryError} />}

            {!jobLogsAllParsed &&
              logs.map((jobLog) => (
                <li key={jobLog.id}>
                  <p className="failure-summary-line-empty mb-0">
                    Log parsing in progress.
                    <br />
                    <a
                      title="Open the raw log in a new window"
                      target="_blank"
                      rel="noopener noreferrer"
                      href={jobLog.url}
                    >
                      The raw log
                    </a>{' '}
                    is available. This panel will automatically recheck every 5
                    seconds.
                  </p>
                </li>
              ))}

            {logParseStatus === 'failed' && (
              <ListItem text="Log parsing failed.  Unable to generate failure summary." />
            )}

            {logParseStatus === 'skipped-size' && (
              <ListItem text="Log parsing was skipped since the log exceeds the size limit." />
            )}

            {!logs.length && (
              <ListItem
                text={`No logs yet available for this ${getResultState(
                  selectedJob,
                )} job.`}
              />
            )}

            {!summaryError && suggestions.length === 0 && (
              <ListItem
                text={
                  // A run something cut short has no failure of its own to show:
                  // saying so keeps it from reading as a clean one.
                  (summary?.interrupted &&
                    'No failures found in the summary: the harness stopped before the run finished.') ||
                  (summary
                    ? 'No failures found in the summary.'
                    : 'No summary artifact for this job.')
                }
              />
            )}
            {newSummaryFailures.count > 0 && (
              <li>
                <NewFailuresMessage count={newSummaryFailures.count} />
              </li>
            )}
            {lineGroups.map(({ visible, hidden }) => {
              const firstIndex = visible[0].index;
              const foldOpen = foldChoices[firstIndex] === true;
              const summaryItem = ({ suggestion, index }) => (
                <SummaryItem
                  key={`${selectedJob.id}-${index}`}
                  suggestion={suggestion}
                  showNewButton={index === newSummaryFailures.firstIndex}
                  toggleBugFiler={fileBug}
                  toggleInternalIssueFiler={fileInternalIssue}
                  selectedJob={selectedJob}
                  jobDetails={jobDetails}
                  currentRepo={currentRepo}
                  addBug={addBug}
                />
              );

              return (
                <Fragment key={`${selectedJob.id}-${firstIndex}`}>
                  {visible.map(summaryItem)}
                  {hidden.length > 0 && (
                    <FoldedLines
                      id={`summary-folded-lines-${firstIndex}`}
                      label={`${hidden.length} more lines for this ${
                        visible[0].suggestion.testLine ? 'test' : 'error'
                      }`}
                      open={foldOpen}
                      onToggle={() =>
                        setFoldChoice({
                          jobId: selectedJob.id,
                          open: { ...foldChoices, [firstIndex]: !foldOpen },
                        })
                      }
                    >
                      {hidden.map(summaryItem)}
                    </FoldedLines>
                  )}
                </Fragment>
              );
            })}
            {hasClassicLines && (
              <li
                className={classicFoldable ? 'border-top mt-2 pt-2' : undefined}
              >
                {classicFoldable && (
                  <h3 className="font-size-12 mb-0">
                    <Button
                      variant="link"
                      className="failure-summary-line-empty p-0 fw-bold text-decoration-none"
                      onClick={() => setShowClassic(!classicOpen)}
                      aria-expanded={classicOpen}
                      aria-controls="classic-failure-summary"
                    >
                      <FontAwesomeIcon
                        icon={classicOpen ? faAngleUp : faAngleDown}
                        className="me-2"
                      />
                      Failure Summary (classic)
                      {classicOnlyCount > 0 && (
                        <span className="fw-normal text-muted ms-2">
                          {`${classicOnlyCount} ${
                            classicOnlyCount === 1 ? 'line' : 'lines'
                          } not shown above`}
                        </span>
                      )}
                    </Button>
                  </h3>
                )}
                <div id="classic-failure-summary">
                  {classicOpen && (
                    <>
                      {classicFoldable && divergence.diverged && (
                        <p className="failure-summary-line-empty text-muted mb-0">
                          The classic failure summary below differs from the
                          summary above.
                        </p>
                      )}
                      <NewFailuresMessage count={newClassicFailures.count} />
                      <ul className="list-unstyled w-100 mb-0">
                        {(bugSuggestions || []).map((suggestion, index) => (
                          <SuggestionsListItem
                            key={`classic-${selectedJob.id}-${index}`} // eslint-disable-line react/no-array-index-key
                            index={index}
                            suggestion={suggestion}
                            showNewButton={
                              index === newClassicFailures.firstIndex
                            }
                            toggleBugFiler={() => fileBug(suggestion)}
                            toggleInternalIssueFiler={() =>
                              fileInternalIssue(suggestion)
                            }
                            selectedJob={selectedJob}
                            addBug={addBug}
                            currentRepo={currentRepo}
                            jobDetails={jobDetails}
                          />
                        ))}
                      </ul>
                    </>
                  )}
                </div>
              </li>
            )}
          </ul>
        </>
      )}
      {isBugFilerOpen && (
        <BugFiler
          isOpen={isBugFilerOpen}
          toggle={() => setIsBugFilerOpen(false)}
          suggestion={activeSuggestion}
          suggestions={suggestions}
          fullLog={logs[0]?.url}
          parsedLog={logViewerFullUrl}
          reftestUrl={
            isReftest(selectedJob) && logs[0] ? getReftestUrl(logs[0].url) : ''
          }
          successCallback={bugFilerCallback}
          selectedJob={selectedJob}
          currentRepo={currentRepo}
          platform={selectedJob.platform}
        />
      )}
      {isInternalIssueFilerOpen && (
        <InternalIssueFiler
          isOpen={isInternalIssueFilerOpen}
          suggestion={activeSuggestion}
          toggle={() => setIsInternalIssueFilerOpen(false)}
          jobGroupName={selectedJob.job_group_name}
          jobTypeName={selectedJob.job_type_name}
          successCallback={internalIssueFilerCallback}
        />
      )}
    </div>
  );
};

SummaryTab.propTypes = {
  panelLoading: PropTypes.bool,
  summary: PropTypes.shape({}),
  summaryLoading: PropTypes.bool,
  summaryError: PropTypes.string,
  selectedJob: PropTypes.shape({}).isRequired,
  jobLogUrls: PropTypes.arrayOf(PropTypes.shape({})),
  jobDetails: PropTypes.arrayOf(PropTypes.shape({})),
  logParseStatus: PropTypes.string,
  logViewerFullUrl: PropTypes.string,
  addBug: PropTypes.func,
  pinJob: PropTypes.func.isRequired,
  currentRepo: PropTypes.shape({}).isRequired,
  bugSuggestions: PropTypes.arrayOf(PropTypes.shape({})),
  bugSuggestionsLoading: PropTypes.bool,
  lineBugSuggestions: PropTypes.instanceOf(Map),
};

export default SummaryTab;
