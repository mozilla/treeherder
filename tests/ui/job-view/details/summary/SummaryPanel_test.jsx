import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';

import SummaryPanel from '../../../../../ui/job-view/details/summary/SummaryPanel';
import {
  usePushesStore,
  initialState as pushesInitialState,
} from '../../../../../ui/shared/stores/pushesStore';

const selectedJobFull = {
  id: 1,
  task_id: 'TASK_ID',
  state: 'completed',
  result: 'success',
  resultStatus: 'success',
  push_id: 1,
  searchStr: 'test job',
  submit_timestamp: 0,
  job_type_name: 'build-linux',
  job_group_name: 'Build',
  job_type_symbol: 'B',
  build_platform: 'linux',
};

const renderPanel = (extraProps = {}) =>
  render(
    <MemoryRouter>
      <SummaryPanel
        selectedJobFull={selectedJobFull}
        currentRepo={{ name: 'autoland', tc_root_url: 'https://tc.example' }}
        classificationMap={{}}
        bugs={[]}
        user={{ isLoggedIn: true, email: '' }}
        jobLogUrls={[{ name: 'live_backing.log', parse_status: 'parsed' }]}
        logParseStatus="parsed"
        {...extraProps}
      />
    </MemoryRouter>,
  );

describe('SummaryPanel log parsing status', () => {
  beforeEach(() => {
    usePushesStore.setState({
      ...pushesInitialState,
      decisionTaskMap: { 1: { id: 'DEC_TASK' } },
    });
  });

  it('shows the parse status when the task is not expired', () => {
    renderPanel();

    expect(screen.getByText('Log parsing status:')).toBeInTheDocument();
    expect(screen.getByText('parsed')).toBeInTheDocument();
    expect(
      screen.queryByText('Expired, not available'),
    ).not.toBeInTheDocument();
  });

  it('shows an expired message for the log status when the task is expired', () => {
    renderPanel({ taskExpired: true });

    expect(screen.getByText('Expired, not available')).toBeInTheDocument();
    expect(screen.queryByText('parsed')).not.toBeInTheDocument();
  });

  it('says nothing of the logs and artifacts of a job that is still loading', () => {
    renderPanel({ panelLoading: true, jobLogUrls: [] });

    // The job itself is shown: the push list knows that much.
    expect(screen.getByText('build-linux')).toBeInTheDocument();
    expect(screen.queryByText('Log parsing status:')).not.toBeInTheDocument();
    expect(screen.queryByText('No logs')).not.toBeInTheDocument();
    expect(screen.queryByText('No artifacts')).not.toBeInTheDocument();
  });
});

describe('SummaryPanel of a job that is still loading', () => {
  // A job as the push list has it: no timestamps, no build, no task queue.
  const pushListJob = {
    id: 1,
    task_id: 'TASK_ID',
    state: 'completed',
    result: 'testfailed',
    resultStatus: 'testfailed',
    failure_classification_id: 1,
    push_id: 1,
    searchStr: 'test job',
    duration: 25,
    job_type_name: 'test-linux/opt-mochitest-1',
    job_group_name: 'Mochitests',
    job_type_symbol: '1',
  };
  // The labels of the rows of the job info list, in order.
  const rowTitles = () =>
    [...document.querySelectorAll('#job-info > li > strong')].map(
      (label) => label.textContent,
    );
  const renderLoading = (job = pushListJob, extraProps = {}) =>
    renderPanel({
      selectedJobFull: job,
      panelLoading: true,
      jobLogUrls: [],
      logParseStatus: 'unavailable',
      ...extraProps,
    });

  beforeEach(() => {
    usePushesStore.setState({
      ...pushesInitialState,
      decisionTaskMap: { 1: { id: 'DEC_TASK' } },
    });
  });

  it('shows what the push list knows of the job', () => {
    renderLoading();

    expect(screen.getByText('testfailed')).toBeInTheDocument();
    expect(screen.getByText('test job')).toBeInTheDocument();
    expect(screen.getByText('TASK_ID')).toBeInTheDocument();
    expect(screen.getByText('test-linux/opt-mochitest-1')).toBeInTheDocument();
  });

  it('holds the place of the rows it has no value for yet', () => {
    renderLoading();

    expect(rowTitles()).toEqual([
      'Task: ',
      'Task Queue: ',
      'Build: ',
      'Job name: ',
      'Requested: ',
      'Started: ',
      'Ended: ',
      'Duration: ',
    ]);
    // Not made up from the timestamps the push list does not have.
    expect(screen.queryByText('Invalid Date')).not.toBeInTheDocument();
    expect(screen.queryByText(/Not started/)).not.toBeInTheDocument();
    expect(screen.queryByText(/25 minutes/)).not.toBeInTheDocument();
  });

  it.each([
    ['pending', ['Requested: ', 'Duration: ']],
    ['running', ['Requested: ', 'Started: ', 'Duration: ']],
  ])('holds the time rows a %s job has', (state, timeRows) => {
    renderLoading({ ...pushListJob, state, result: 'unknown' });

    expect(rowTitles().slice(4)).toEqual(timeRows);
  });

  it('names the classification of a classified job at once', () => {
    renderLoading(
      { ...pushListJob, failure_classification_id: 4 },
      { classificationMap: { 4: { name: 'intermittent' } } },
    );

    expect(screen.getByText('intermittent')).toBeInTheDocument();
    expect(screen.queryByText('Invalid Date')).not.toBeInTheDocument();
  });

  it('shows no classification for a job that has none', () => {
    renderLoading(pushListJob, {
      classificationMap: { 1: { name: 'not classified' } },
    });

    expect(screen.queryByText('not classified')).not.toBeInTheDocument();
  });
});
