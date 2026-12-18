import { render, screen, fireEvent } from '@testing-library/react';

import PushHeatmap from '../../../../ui/job-view/pushes/PushHeatmap';
import { useSelectedJobStore } from '../../../../ui/shared/stores/selectedJobStore';

let nextId = 1;
const job = (overrides = {}) => ({
  id: nextId++,
  task_id: `task${nextId}`,
  retry_id: 0,
  platform: 'linux2404-64',
  job_type_name: 'test-linux2404-64/debug-web-platform-tests-1',
  job_group_symbol: 'W',
  job_type_symbol: 'Wr1',
  result: 'success',
  state: 'completed',
  resultStatus: 'success',
  failure_classification_id: 1,
  ...overrides,
});

const failed = (overrides = {}) =>
  job({ result: 'testfailed', resultStatus: 'testfailed', ...overrides });

const group = { symbol: 'W', tier: 1, mapKey: '1W1linux2404-64debug' };

const platforms = [
  {
    name: 'Linux 24.04',
    option: 'debug',
    groups: [
      {
        ...group,
        jobs: [
          failed(),
          failed({ job_group_symbol: 'W-swr' }),
          failed({ job_group_symbol: 'W-swr' }),
          job({ job_group_symbol: 'M', job_type_symbol: '1' }),
        ],
      },
    ],
  },
  {
    name: 'Windows 11 25H2',
    option: 'opt',
    groups: [{ ...group, jobs: [job(), job({ job_group_symbol: 'X' })] }],
  },
];

describe('PushHeatmap', () => {
  test('shows failing platforms and folds the ones where every job passed', () => {
    render(<PushHeatmap platforms={platforms} />);

    expect(screen.getByText('Linux 24.04 debug')).toBeInTheDocument();
    expect(screen.queryByText('Windows 11 25H2 opt')).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Show 1 platform where every job passed ▸',
      }),
    );
    expect(screen.getByText('Windows 11 25H2 opt')).toBeInTheDocument();
  });

  test('draws a red cell with the unclassified count', () => {
    render(<PushHeatmap platforms={platforms} />);

    const cell = screen.getByRole('button', {
      name: 'Linux 24.04 debug, W: 3 unclassified',
    });
    expect(cell).toHaveClass('heatmap-cell-unclassified');
    expect(cell).toHaveTextContent('3');
    expect(
      screen.getByRole('img', { name: 'Linux 24.04 debug, M: 1 passed' }),
    ).toHaveTextContent('✓');
  });

  test('a failed cell lists its failed jobs; a chip selects the job', () => {
    render(<PushHeatmap platforms={platforms} />);

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Linux 24.04 debug, W: 3 unclassified',
      }),
    );
    const chip = screen.getByRole('button', { name: 'W Wr1' });
    expect(screen.getAllByRole('button', { name: 'W-swr Wr1' })).toHaveLength(
      2,
    );
    expect(screen.queryByText('Show in Jobs view')).not.toBeInTheDocument();

    fireEvent.click(chip);
    expect(useSelectedJobStore.getState().selectedJob).toBe(
      platforms[0].groups[0].jobs[0],
    );
    expect(chip).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText('W Wr1')).not.toBeInTheDocument();
  });

  test('the failed jobs open right below the row of the selected cell', () => {
    const otherPlatform = {
      name: 'macOS 15',
      option: 'debug',
      groups: [{ ...group, jobs: [failed()] }],
    };
    render(<PushHeatmap platforms={[...platforms, otherPlatform]} />);

    const cell = screen.getByRole('button', {
      name: 'Linux 24.04 debug, W: 3 unclassified',
    });
    fireEvent.click(cell);

    const row = cell.closest('tr');
    expect(cell).toHaveClass('selected');
    expect(row).toHaveClass('heatmap-row-selected');
    expect(row.nextElementSibling).toContainElement(
      screen.getByRole('region', { name: 'Failures in Linux 24.04 debug, W' }),
    );

    fireEvent.click(cell);
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    expect(row).not.toHaveClass('heatmap-row-selected');
  });

  test('classified failures get the star of the job buttons', () => {
    const classified = {
      name: 'macOS 15',
      option: 'debug',
      groups: [{ ...group, jobs: [failed({ failure_classification_id: 4 })] }],
    };
    render(<PushHeatmap platforms={[...platforms, classified]} />);

    const cell = screen.getByRole('button', {
      name: 'macOS 15 debug, W: 1 classified',
    });
    expect(cell.querySelector('.classified-icon')).toBeInTheDocument();
    expect(
      screen
        .getByRole('button', { name: 'Linux 24.04 debug, W: 3 unclassified' })
        .querySelector('.classified-icon'),
    ).not.toBeInTheDocument();

    fireEvent.click(cell);
    const chip = screen.getByText('W Wr1');
    expect(chip.querySelector('.classified-icon')).toBeInTheDocument();
  });

  test('a red cell also shows how many failures are classified', () => {
    const mixed = {
      name: 'macOS 15',
      option: 'debug',
      groups: [
        {
          ...group,
          jobs: [
            failed({ failure_classification_id: 4 }),
            failed({ failure_classification_id: 4 }),
            failed(),
          ],
        },
      ],
    };
    render(<PushHeatmap platforms={[mixed]} />);

    const cell = screen.getByRole('button', {
      name: 'macOS 15 debug, W: 1 unclassified, 2 classified',
    });
    const classified = cell.querySelector('.heatmap-also-classified');
    expect(cell).toHaveClass('heatmap-cell-unclassified');
    expect(classified).toHaveTextContent('+2');
    expect(classified.querySelector('.classified-icon')).toBeInTheDocument();
  });

  test('only the chips of exceptions get the exception dot', () => {
    const withException = {
      name: 'macOS 15',
      option: 'debug',
      groups: [
        {
          ...group,
          jobs: [
            failed({ job_type_symbol: 'Wd1' }),
            failed({
              job_type_symbol: 'Wd2',
              result: 'exception',
              resultStatus: 'exception',
            }),
          ],
        },
      ],
    };
    render(<PushHeatmap platforms={[withException]} />);

    fireEvent.click(
      screen.getByRole('button', {
        name: 'macOS 15 debug, W: 2 unclassified, 1 exception',
      }),
    );
    expect(
      screen.getByText('W Wd2').querySelector('.heatmap-dot-exception'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('W Wd1').querySelector('.heatmap-dot'),
    ).not.toBeInTheDocument();
  });

  test('a failure with a successful run in the same push gets a mitten', () => {
    const retriggered = {
      name: 'macOS 15',
      option: 'debug',
      groups: [
        {
          ...group,
          jobs: [
            failed({ job_type_name: 'wpt-1', job_type_symbol: 'wpt1' }),
            job({ job_type_name: 'wpt-1', job_type_symbol: 'wpt1' }),
            failed({ job_type_name: 'wpt-2', job_type_symbol: 'wpt2' }),
          ],
        },
      ],
    };
    render(<PushHeatmap platforms={[retriggered]} />);

    fireEvent.click(
      screen.getByRole('button', {
        name: 'macOS 15 debug, W: 2 unclassified, 1 passed',
      }),
    );
    expect(
      screen.getByText('W wpt1').querySelector('.intermittent-icon'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('W wpt2').querySelector('.intermittent-icon'),
    ).not.toBeInTheDocument();
  });

  test('counts only jobs the filter model shows', () => {
    const filterModel = { showJob: (j) => j.job_group_symbol !== 'W-swr' };
    render(
      <PushHeatmap platforms={platforms} filterModel={filterModel} />,
    );

    expect(
      screen.getByRole('button', {
        name: 'Linux 24.04 debug, W: 1 unclassified',
      }),
    ).toBeInTheDocument();
  });
});
