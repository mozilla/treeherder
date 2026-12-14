import { render, fireEvent, screen } from '@testing-library/react';

import ConfirmCulpritModal from '../../../../ui/perfherder/alerts/ConfirmCulpritModal';

const renderModal = ({
  bugIds = [111],
  isRegression = true,
  showModal = true,
  toggle = jest.fn(),
  onConfirm = jest.fn(),
} = {}) => {
  const view = render(
    <ConfirmCulpritModal
      showModal={showModal}
      toggle={toggle}
      bugIds={bugIds}
      isRegression={isRegression}
      onConfirm={onConfirm}
    />,
  );
  return { ...view, toggle, onConfirm };
};

test('a single bug is named without a radio list', () => {
  renderModal({ bugIds: [111] });

  expect(
    screen.getByText(/Bug 111 is associated with this push/),
  ).toBeInTheDocument();
  expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  expect(
    screen.getByText('Do you want to file a regression bug for Bug 111?'),
  ).toBeInTheDocument();
});

test('an improvement asks to add a comment to the bug', () => {
  renderModal({ bugIds: [111], isRegression: false });

  expect(
    screen.getByText('Do you want to add a comment to the bug for Bug 111?'),
  ).toBeInTheDocument();
});

test('several bugs are listed with the first one preselected', () => {
  renderModal({ bugIds: [111, 222, 333] });

  expect(
    screen.getByText(/Select the bug that caused the regression/),
  ).toBeInTheDocument();
  expect(screen.getAllByRole('radio')).toHaveLength(3);
  expect(screen.getByLabelText('Bug 111')).toBeChecked();
  expect(screen.getByLabelText('Bug 222')).not.toBeChecked();
});

test('the list of bugs for an improvement mentions the improvement', () => {
  renderModal({ bugIds: [111, 222], isRegression: false });

  expect(
    screen.getByText(/Select the bug that caused the improvement/),
  ).toBeInTheDocument();
});

test('selecting another bug updates the question and what Yes confirms', () => {
  const { onConfirm } = renderModal({ bugIds: [111, 222, 333] });

  fireEvent.click(screen.getByLabelText('Bug 222'));

  expect(screen.getByLabelText('Bug 222')).toBeChecked();
  expect(
    screen.getByText('Do you want to file a regression bug for Bug 222?'),
  ).toBeInTheDocument();

  fireEvent.click(screen.getByText('Yes'));
  expect(onConfirm).toHaveBeenCalledTimes(1);
  expect(onConfirm).toHaveBeenCalledWith(222);
});

test('Yes confirms the preselected bug', () => {
  const { onConfirm } = renderModal({ bugIds: [111, 222] });

  fireEvent.click(screen.getByText('Yes'));

  expect(onConfirm).toHaveBeenCalledWith(111);
});

test('No closes the modal without confirming', () => {
  const { toggle, onConfirm } = renderModal({ bugIds: [111] });

  fireEvent.click(screen.getByText('No'));

  expect(toggle).toHaveBeenCalledTimes(1);
  expect(onConfirm).not.toHaveBeenCalled();
});

test('Yes is disabled while there is no bug to confirm', () => {
  renderModal({ bugIds: [] });

  expect(screen.getByText('Yes')).toBeDisabled();
});

test('the first bug is preselected again when the modal is reopened', () => {
  const props = {
    toggle: jest.fn(),
    bugIds: [111, 222],
    isRegression: true,
    onConfirm: jest.fn(),
  };
  const { rerender } = render(<ConfirmCulpritModal showModal {...props} />);
  fireEvent.click(screen.getByLabelText('Bug 222'));

  rerender(<ConfirmCulpritModal showModal={false} {...props} />);
  rerender(<ConfirmCulpritModal showModal {...props} />);

  expect(screen.getByLabelText('Bug 111')).toBeChecked();
});
