import AlertTable from '../../../../ui/perfherder/alerts/AlertTable';

const REVISION = 'abc123';

// AlertTable.confirmCulprit only needs the status dropdown (through its ref)
// and the view state callback, so the class is used without rendering it
const setup = ({ dropdown, revision = REVISION } = {}) => {
  const updateViewState = jest.fn();
  const table = new AlertTable({ updateViewState });
  table.state = { ...table.state, alertSummary: { revision } };
  table.setState = (update) => {
    table.state = {
      ...table.state,
      ...(typeof update === 'function' ? update(table.state) : update),
    };
  };
  if (dropdown) table.statusDropdownRef.current = dropdown;
  return { table, updateViewState };
};

const makeDropdown = (overrides = {}) => ({
  fileBug: jest.fn().mockResolvedValue({ failureStatus: null }),
  addComment: jest.fn().mockResolvedValue({ failureStatus: null }),
  ...overrides,
});

test('a regression files the regression bug with the culprit', async () => {
  const dropdown = makeDropdown();
  const { table, updateViewState } = setup({ dropdown });

  await table.confirmCulprit(111, true);

  expect(dropdown.fileBug).toHaveBeenCalledWith(111);
  expect(dropdown.addComment).not.toHaveBeenCalled();
  expect(updateViewState).not.toHaveBeenCalled();
  expect(table.getCulpritBugId()).toBe(111);
});

test('an improvement adds a comment to the bug', async () => {
  const dropdown = makeDropdown();
  const { table, updateViewState } = setup({ dropdown });

  await table.confirmCulprit(111, false);

  expect(dropdown.addComment).toHaveBeenCalledWith(111);
  expect(dropdown.fileBug).not.toHaveBeenCalled();
  expect(updateViewState).not.toHaveBeenCalled();
  expect(table.getCulpritBugId()).toBe(111);
});

test('a failed regression bug shows the error and does not keep the culprit', async () => {
  const dropdown = makeDropdown({
    fileBug: jest
      .fn()
      .mockResolvedValue({ failureStatus: 400, data: 'API key not set' }),
  });
  const { table, updateViewState } = setup({ dropdown });

  await table.confirmCulprit(111, true);

  expect(updateViewState).toHaveBeenCalledWith({
    errorMessages: ['Failed to file the regression bug: API key not set'],
  });
  expect(table.getCulpritBugId()).toBeNull();
});

test('a failed comment falls back to the failure status when there is no data', async () => {
  const dropdown = makeDropdown({
    addComment: jest.fn().mockResolvedValue({ failureStatus: 'Failed' }),
  });
  const { table, updateViewState } = setup({ dropdown });

  await table.confirmCulprit(111, false);

  expect(updateViewState).toHaveBeenCalledWith({
    errorMessages: ['Failed to comment on the bug: Failed'],
  });
  expect(table.getCulpritBugId()).toBeNull();
});

test('an error thrown while filing is shown instead of being unhandled', async () => {
  const dropdown = makeDropdown({
    fileBug: jest.fn().mockRejectedValue(new Error('network down')),
  });
  const { table, updateViewState } = setup({ dropdown });

  await table.confirmCulprit(111, true);

  expect(updateViewState).toHaveBeenCalledWith({
    errorMessages: ['Failed to file the regression bug: network down'],
  });
  expect(table.getCulpritBugId()).toBeNull();
});

test('a second confirmation is ignored while the first is running', async () => {
  let finish;
  const dropdown = makeDropdown({
    fileBug: jest.fn(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ failureStatus: null });
        }),
    ),
  });
  const { table } = setup({ dropdown });

  const first = table.confirmCulprit(111, true);
  await table.confirmCulprit(222, true);
  expect(dropdown.fileBug).toHaveBeenCalledTimes(1);

  finish();
  await first;

  // and it can run again once the first one is done
  const second = table.confirmCulprit(222, true);
  finish();
  await second;
  expect(dropdown.fileBug).toHaveBeenCalledTimes(2);
});

test('nothing happens when the status dropdown is not available', async () => {
  const { table, updateViewState } = setup();

  await table.confirmCulprit(111, true);

  expect(updateViewState).not.toHaveBeenCalled();
  expect(table.getCulpritBugId()).toBeNull();
});

test('the confirmed culprit only applies to the revision it was confirmed on', async () => {
  const { table } = setup({ dropdown: makeDropdown() });
  await table.confirmCulprit(111, true);
  expect(table.getCulpritBugId()).toBe(111);

  table.state.alertSummary = { revision: 'another-revision' };

  expect(table.getCulpritBugId()).toBeNull();
});
