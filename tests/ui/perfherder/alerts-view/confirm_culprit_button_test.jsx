import { render, fireEvent, waitFor, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';

import AlertHeader from '../../../../ui/perfherder/alerts/AlertHeader';
import PushModel from '../../../../ui/models/push';
import RepositoryModel from '../../../../ui/models/repository';
import testAlertSummaries from '../../mock/alert_summaries';
import repos from '../../mock/repositories';

const repoModel = new RepositoryModel(repos[2]);
const staffUser = { username: 'sheriff', isLoggedIn: true, isStaff: true };
const regressionSummary = {
  ...testAlertSummaries[0],
  bug_number: null,
  alerts: [{ ...testAlertSummaries[0].alerts[0], is_regression: true }],
};
const improvementSummary = {
  ...regressionSummary,
  alerts: [{ ...regressionSummary.alerts[0], is_regression: false }],
};

const pushWith = (...comments) => ({
  data: { results: [{ revisions: comments.map((c) => ({ comments: c })) }] },
  failureStatus: null,
});

const renderHeader = ({
  alertSummary = regressionSummary,
  user = staffUser,
  culpritBugId = null,
  updateViewState = jest.fn(),
  onConfirmCulprit = jest.fn(),
} = {}) => {
  render(
    <MemoryRouter>
      <AlertHeader
        frameworks={[{ id: alertSummary.framework, name: 'talos' }]}
        alertSummary={alertSummary}
        repoModel={repoModel}
        user={user}
        issueTrackers={[
          {
            id: 1,
            issue_tracker_url: 'https://bugzilla.mozilla.org/show_bug.cgi?id=',
          },
        ]}
        updateAssignee={jest.fn()}
        changeRevision={jest.fn()}
        updateViewState={updateViewState}
        culpritBugId={culpritBugId}
        onConfirmCulprit={onConfirmCulprit}
      />
    </MemoryRouter>,
  );
  return { updateViewState, onConfirmCulprit };
};

let getListSpy;
beforeEach(() => {
  getListSpy = jest.spyOn(PushModel, 'getList');
});
afterEach(() => {
  getListSpy.mockRestore();
});

test('the button names the bug when the push references a single bug', async () => {
  getListSpy.mockResolvedValue(pushWith('Bug 111 - Fix a thing r=foo'));
  renderHeader();

  expect(
    await screen.findByText('Confirm culprit: Bug 111'),
  ).toBeInTheDocument();
  expect(getListSpy).toHaveBeenCalledWith({
    repo: regressionSummary.repository,
    revision: regressionSummary.revision,
  });
});

test('the button shows the number of bugs when the push references several', async () => {
  getListSpy.mockResolvedValue(
    pushWith('Bug 111 - One', 'Bug 222 - Two\n\nBug 999 is only in the body'),
  );
  renderHeader();

  expect(
    await screen.findByText('Confirm culprit (2 bugs)'),
  ).toBeInTheDocument();
});

test('the button is disabled until the push lookup has finished', async () => {
  let resolveLookup;
  getListSpy.mockReturnValue(
    new Promise((resolve) => {
      resolveLookup = resolve;
    }),
  );
  renderHeader();

  expect(screen.getByText('Confirm culprit')).toBeDisabled();

  resolveLookup(pushWith('Bug 111 - Fix'));

  const button = await screen.findByText('Confirm culprit: Bug 111');
  expect(button).toBeEnabled();
});

test('the button is enabled again when the push lookup fails', async () => {
  getListSpy.mockResolvedValue({ data: {}, failureStatus: 500 });
  renderHeader();

  await waitFor(() =>
    expect(screen.getByText('Confirm culprit')).toBeEnabled(),
  );
});

test('clicking without a bug in the push shows an error and no modal', async () => {
  getListSpy.mockResolvedValue(pushWith('Merge autoland to mozilla-central'));
  const { updateViewState } = renderHeader();

  const button = screen.getByText('Confirm culprit');
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);

  expect(updateViewState).toHaveBeenCalledWith({
    errorMessages: ['No bug found in the culprit push commit messages.'],
  });
  expect(screen.queryByText('No')).not.toBeInTheDocument();
});

test('Yes on a regression confirms the bug as a regression', async () => {
  getListSpy.mockResolvedValue(pushWith('Bug 111 - Fix a thing'));
  const { onConfirmCulprit } = renderHeader();

  fireEvent.click(await screen.findByText('Confirm culprit: Bug 111'));
  expect(
    await screen.findByText(
      'Do you want to file a regression bug for Bug 111?',
    ),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByText('Yes'));

  expect(onConfirmCulprit).toHaveBeenCalledWith(111, true);
  await waitFor(() =>
    expect(screen.queryByText('Yes')).not.toBeInTheDocument(),
  );
});

test('Yes on an improvement confirms the bug as an improvement', async () => {
  getListSpy.mockResolvedValue(pushWith('Bug 111 - One', 'Bug 222 - Two'));
  const { onConfirmCulprit } = renderHeader({
    alertSummary: improvementSummary,
  });

  fireEvent.click(await screen.findByText('Confirm culprit (2 bugs)'));
  expect(
    await screen.findByText(
      'Do you want to add a comment to the bug for Bug 111?',
    ),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('Bug 222'));
  fireEvent.click(screen.getByText('Yes'));

  expect(onConfirmCulprit).toHaveBeenCalledWith(222, false);
});

test('No closes the modal without confirming', async () => {
  getListSpy.mockResolvedValue(pushWith('Bug 111 - Fix a thing'));
  const { onConfirmCulprit } = renderHeader();

  fireEvent.click(await screen.findByText('Confirm culprit: Bug 111'));
  fireEvent.click(await screen.findByText('No'));

  expect(onConfirmCulprit).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByText('No')).not.toBeInTheDocument());
});

test('the button shows the confirmed culprit', async () => {
  getListSpy.mockResolvedValue(pushWith('Bug 111 - Fix a thing'));
  renderHeader({ culpritBugId: 111 });

  expect(await screen.findByText('Culprit: Bug 111')).toBeInTheDocument();
});

test('the button is not shown, and the push is not fetched, for non staff users', async () => {
  renderHeader({ user: { ...staffUser, isStaff: false } });

  await screen.findByText(/Alert #/);
  expect(screen.queryByText(/Confirm culprit/)).not.toBeInTheDocument();
  expect(getListSpy).not.toHaveBeenCalled();
});

test('the button is not shown, and the push is not fetched, once the summary has a bug', async () => {
  renderHeader({
    alertSummary: {
      ...regressionSummary,
      bug_number: 12345,
      issue_tracker: 1,
    },
  });

  await screen.findByText(/Alert #/);
  expect(screen.queryByText(/Confirm culprit/)).not.toBeInTheDocument();
  expect(getListSpy).not.toHaveBeenCalled();
});
