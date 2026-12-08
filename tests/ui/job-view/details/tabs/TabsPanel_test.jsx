import {
  render,
  screen,
  act,
  waitFor,
  fireEvent,
} from '@testing-library/react';

import TabsPanel from '../../../../../ui/job-view/details/tabs/TabsPanel';

// Stands in for the Summary tab, and says whether it was told the job is
// still loading.
jest.mock(
  '../../../../../ui/job-view/details/tabs/summaryTab/SummaryTab',
  () => ({
    __esModule: true,
    default: ({ panelLoading = false }) =>
      require('react').createElement('div', {
        'data-testid': 'summary-tab',
        'data-loading': String(panelLoading),
      }),
  }),
);
jest.mock('../../../../../ui/shared/JobArtifacts', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('../../../../../ui/job-view/details/tabs/PerformanceTab', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('../../../../../ui/job-view/details/tabs/AnnotationsTab', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('../../../../../ui/job-view/details/tabs/SimilarJobsTab', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('../../../../../ui/job-view/details/JobTestGroups', () => ({
  __esModule: true,
  default: () => null,
}));

const currentRepo = {
  name: 'autoland',
  tc_root_url: 'https://firefox-ci-tc.services.mozilla.com',
};

const selectedJob = {
  id: 1,
  task_id: 'TASK_A',
  retry_id: 0,
  resultStatus: 'testfailed',
};

const summaryArtifactUrl =
  'https://firefox-ci-tc.services.mozilla.com/api/queue/v1/task/TASK_A/runs/0/artifacts/public/summary.jsonl';

const makeJobDetails = () => [
  { url: summaryArtifactUrl, value: 'summary.jsonl', path: '' },
  { url: 'https://example.com/log.txt', value: 'log.txt', path: '' },
];

const renderTabsPanel = (props = {}) =>
  render(
    <TabsPanel
      selectedJob={selectedJob}
      selectedJobFull={{ ...selectedJob }}
      currentRepo={currentRepo}
      jobDetails={makeJobDetails()}
      classifications={[]}
      classificationMap={{}}
      bugs={[]}
      togglePinBoardVisibility={() => {}}
      jobLogUrls={[]}
      logParseStatus="parsed"
      perfJobDetail={[]}
      testGroups={[]}
      {...props}
    />,
  );

describe('TabsPanel summary tab', () => {
  let fetchMock;
  let originalOffsetWidth;

  beforeAll(() => {
    // Give elements realistic widths so checkTabOverflow doesn't hide tabs in jsdom
    originalOffsetWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'offsetWidth',
    );
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get() {
        if (this.id === 'tab-header-buttons') return 100;
        if (this.getAttribute('role') === 'tab') return 50;
        return 1000;
      },
    });
  });

  afterAll(() => {
    if (originalOffsetWidth) {
      Object.defineProperty(
        HTMLElement.prototype,
        'offsetWidth',
        originalOffsetWidth,
      );
    }
  });

  beforeEach(() => {
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    window.fetch = fetchMock;
  });

  afterEach(() => {
    delete window.fetch;
  });

  it('always shows the Summary tab without probing the artifact', () => {
    renderTabsPanel();

    expect(screen.getByRole('tab', { name: 'Summary' })).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves a user-selected tab when jobDetails is replaced with identical content', async () => {
    const { rerender } = renderTabsPanel();

    await screen.findByRole('tab', { name: 'Summary' });

    const annotationsTab = screen.getByRole('tab', { name: 'Annotations' });
    fireEvent.click(annotationsTab);
    expect(annotationsTab).toHaveAttribute('aria-selected', 'true');

    await act(async () => {
      rerender(
        <TabsPanel
          selectedJob={selectedJob}
          selectedJobFull={{ ...selectedJob }}
          currentRepo={currentRepo}
          jobDetails={makeJobDetails()}
          classifications={[]}
          classificationMap={{}}
          bugs={[]}
          togglePinBoardVisibility={() => {}}
          jobLogUrls={[]}
          logParseStatus="parsed"
          perfJobDetail={[]}
          testGroups={[]}
        />,
      );
    });

    await waitFor(() =>
      expect(
        screen.getByRole('tab', { name: 'Annotations' }),
      ).toHaveAttribute('aria-selected', 'true'),
    );
  });

  it('selects the Summary tab by default for a failed job', () => {
    renderTabsPanel();

    expect(screen.getByRole('tab', { name: 'Summary' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('selects the Artifacts tab by default for a non-failed job', () => {
    const successJob = { ...selectedJob, resultStatus: 'success' };
    renderTabsPanel({
      selectedJob: successJob,
      selectedJobFull: { ...successJob },
    });

    expect(
      screen.getByRole('tab', { name: 'Artifacts and Debugging Tools' }),
    ).toHaveAttribute('aria-selected', 'true');
  });

  describe('while the job is loading', () => {
    const successJob = { ...selectedJob, resultStatus: 'success' };
    const perfJobDetail = [{ title: 'tp5', value: 12 }];
    const tabNames = () =>
      screen.getAllByRole('tab').map(tab => tab.textContent);

    const loadingProps = (job = successJob) => ({
      selectedJob: job,
      // What the push list knows of the job stands in for the full job.
      selectedJobFull: job,
      panelLoading: true,
      jobDetails: [],
    });
    const loadedProps = (job = successJob) => ({
      selectedJob: job,
      selectedJobFull: { ...job },
      panelLoading: false,
      perfJobDetail,
      testGroups: ['dom/tests/browser.toml'],
    });
    const tabsPanel = props => (
      <TabsPanel
        currentRepo={currentRepo}
        jobDetails={makeJobDetails()}
        classifications={[]}
        classificationMap={{}}
        bugs={[]}
        togglePinBoardVisibility={() => {}}
        jobLogUrls={[]}
        logParseStatus="parsed"
        {...props}
      />
    );

    it('shows the four tabs every job has, over a placeholder', () => {
      render(tabsPanel(loadingProps()));

      expect(tabNames()).toEqual([
        'Summary',
        'Artifacts and Debugging Tools',
        'Annotations',
        'Similar Jobs',
      ]);
      expect(
        screen.getByRole('status', { name: 'Loading' }),
      ).toBeInTheDocument();
    });

    it('shows the placeholder under every tab but Summary, which has its own', () => {
      render(tabsPanel(loadingProps()));

      fireEvent.click(screen.getByRole('tab', { name: 'Annotations' }));
      expect(
        screen.getByRole('status', { name: 'Loading' }),
      ).toBeInTheDocument();

      fireEvent.click(screen.getByRole('tab', { name: 'Similar Jobs' }));
      expect(
        screen.getByRole('status', { name: 'Loading' }),
      ).toBeInTheDocument();

      fireEvent.click(screen.getByRole('tab', { name: 'Summary' }));
      expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull();
      expect(screen.getByTestId('summary-tab')).toHaveAttribute(
        'data-loading',
        'true',
      );
    });

    it('adds the Performance and Test Groups tabs once the job is loaded', () => {
      const { rerender } = render(tabsPanel(loadingProps()));

      rerender(tabsPanel(loadedProps()));

      expect(tabNames()).toEqual([
        'Summary',
        'Artifacts and Debugging Tools',
        'Annotations',
        'Similar Jobs',
        'Performance',
        'Test Groups',
      ]);
      expect(screen.queryByRole('status', { name: 'Loading' })).toBeNull();
    });

    it('opens the Performance tab of a job that turns out to have one', () => {
      const { rerender } = render(tabsPanel(loadingProps()));

      rerender(tabsPanel(loadedProps()));

      expect(screen.getByRole('tab', { name: 'Performance' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
    });

    it('stays on the tab the user picked when the Performance tab arrives', () => {
      const { rerender } = render(tabsPanel(loadingProps()));
      fireEvent.click(screen.getByRole('tab', { name: 'Annotations' }));

      rerender(tabsPanel(loadedProps()));

      expect(screen.getByRole('tab', { name: 'Annotations' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
    });

    it('goes back to the default tab for the next job, whatever was picked', () => {
      const { rerender } = render(tabsPanel(loadingProps()));
      fireEvent.click(screen.getByRole('tab', { name: 'Annotations' }));
      rerender(tabsPanel(loadedProps()));

      const failedJob = { ...selectedJob, id: 2 };
      rerender(tabsPanel(loadingProps(failedJob)));

      expect(screen.getByRole('tab', { name: 'Summary' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
    });

    it.each([
      ['served from the cache', false],
      ['loaded again', true],
    ])(
      'opens a job selected again on its default tab, not on the tab picked the last time (%s)',
      (name, loadsAgain) => {
        const { rerender } = render(tabsPanel(loadedProps()));
        fireEvent.click(screen.getByRole('tab', { name: 'Annotations' }));

        // Another job, which has no Performance tab.
        const otherJob = { ...successJob, id: 2 };
        rerender(tabsPanel({ ...loadedProps(otherJob), perfJobDetail: [] }));
        if (loadsAgain) rerender(tabsPanel(loadingProps()));
        rerender(tabsPanel(loadedProps()));

        expect(
          screen.getByRole('tab', { name: 'Performance' }),
        ).toHaveAttribute('aria-selected', 'true');
      },
    );
  });
});
