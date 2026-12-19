import { render, act } from '@testing-library/react';

import Platform from '../../../../ui/job-view/pushes/Platform';

let mockLatestProps;

jest.mock('../../../../ui/job-view/pushes/JobsAndGroups', () => {
  const MockJobsAndGroups = (props) => {
    mockLatestProps = props;
    return (
      <td data-testid="jobs-and-groups">
        {props.groups.map((group) =>
          group.jobs.map((job) => (
            <span
              key={job.id}
              data-testid={`job-${job.id}`}
              data-visible={String(job.visible)}
            />
          )),
        )}
      </td>
    );
  };
  return MockJobsAndGroups;
});

const makeJob = (id, extra = {}) => ({
  id,
  task_run: `task${id}.0`,
  state: 'completed',
  resultStatus: 'success',
  ...extra,
});

const makePlatform = (jobs) => ({
  name: 'Linux x64',
  option: 'opt',
  groups: [{ symbol: 'M', tier: 1, mapKey: 'group-M', jobs }],
});

const renderPlatform = (props) =>
  render(
    <table>
      <tbody>
        <Platform {...props} />
      </tbody>
    </table>,
  );

describe('Platform', () => {
  let defaultProps;

  beforeEach(() => {
    mockLatestProps = undefined;
    defaultProps = {
      platform: makePlatform([makeJob(1), makeJob(2)]),
      filterModel: { showJob: jest.fn(() => true) },
      pushGroupState: 'collapsed',
      duplicateJobsVisible: false,
      groupCountsExpanded: false,
      runnableVisible: false,
      toggleSelectedRunnableJob: jest.fn(),
    };
  });

  const wrap = (props) => (
    <table>
      <tbody>
        <Platform {...props} />
      </tbody>
    </table>
  );

  it('renders the jobs the filter shows', () => {
    const { getByTestId } = renderPlatform(defaultProps);

    expect(getByTestId('job-1')).toHaveAttribute('data-visible', 'true');
    expect(getByTestId('job-2')).toHaveAttribute('data-visible', 'true');
  });

  it('renders nothing when the filter hides all of its jobs', () => {
    const { queryByTestId } = renderPlatform({
      ...defaultProps,
      filterModel: { showJob: jest.fn(() => false) },
    });

    expect(queryByTestId('jobs-and-groups')).not.toBeInTheDocument();
  });

  it('keeps the same filter callback when the jobs and filters change', () => {
    const { rerender } = renderPlatform(defaultProps);
    const firstCallback = mockLatestProps.filterPlatformCb;

    rerender(
      wrap({
        ...defaultProps,
        platform: makePlatform([makeJob(1), makeJob(2), makeJob(3)]),
      }),
    );
    expect(mockLatestProps.filterPlatformCb).toBe(firstCallback);

    rerender(
      wrap({
        ...defaultProps,
        filterModel: { showJob: jest.fn(() => true) },
      }),
    );
    expect(mockLatestProps.filterPlatformCb).toBe(firstCallback);
  });

  it('filters each job once when the platform changes', () => {
    const { rerender, getByTestId } = renderPlatform(defaultProps);

    defaultProps.filterModel.showJob.mockClear();
    rerender(
      wrap({
        ...defaultProps,
        platform: makePlatform([makeJob(1), makeJob(2), makeJob(3)]),
      }),
    );

    expect(defaultProps.filterModel.showJob).toHaveBeenCalledTimes(3);
    expect(getByTestId('job-3')).toHaveAttribute('data-visible', 'true');
  });

  it('does not re-filter when only the group display props change', () => {
    const { rerender } = renderPlatform(defaultProps);

    defaultProps.filterModel.showJob.mockClear();
    rerender(
      wrap({
        ...defaultProps,
        pushGroupState: 'expanded',
        duplicateJobsVisible: true,
        groupCountsExpanded: true,
      }),
    );

    expect(defaultProps.filterModel.showJob).not.toHaveBeenCalled();
    expect(mockLatestProps.pushGroupState).toBe('expanded');
    expect(mockLatestProps.duplicateJobsVisible).toBe(true);
    expect(mockLatestProps.groupCountsExpanded).toBe(true);
  });

  it('the filter callback uses the latest platform and filters', () => {
    const { rerender, getByTestId, queryByTestId } =
      renderPlatform(defaultProps);
    const { filterPlatformCb } = mockLatestProps;
    // Hide everything but the selected job.
    const filterModel = { showJob: jest.fn(() => false) };

    rerender(
      wrap({
        ...defaultProps,
        filterModel,
        platform: makePlatform([makeJob(1), makeJob(2), makeJob(3)]),
      }),
    );
    expect(queryByTestId('jobs-and-groups')).not.toBeInTheDocument();

    act(() => {
      filterPlatformCb('task3.0');
    });

    expect(getByTestId('job-3')).toHaveAttribute('data-visible', 'true');
    expect(getByTestId('job-1')).toHaveAttribute('data-visible', 'false');
  });

  it('only shows runnable jobs when runnable jobs are visible', () => {
    const platform = makePlatform([
      makeJob(1),
      makeJob(2, { state: 'runnable' }),
    ]);
    const { rerender, getByTestId } = renderPlatform({
      ...defaultProps,
      platform,
    });

    expect(getByTestId('job-2')).toHaveAttribute('data-visible', 'false');

    rerender(wrap({ ...defaultProps, platform, runnableVisible: true }));

    expect(getByTestId('job-2')).toHaveAttribute('data-visible', 'true');
  });
});
