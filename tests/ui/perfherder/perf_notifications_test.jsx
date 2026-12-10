import { act, cleanup, fireEvent, render } from '@testing-library/react';

import PerfNotifications from '../../../ui/perfherder/shared/PerfNotifications';
import { useNotificationStore } from '../../../ui/shared/stores/notificationStore';

const addNotifications = (count, options = {}) => {
  // Offset the timestamps so keys and ordering stay deterministic.
  const baseTime = Date.now();
  const notifications = Array.from({ length: count }, (_, idx) => ({
    message: `message ${count - idx}`,
    severity: 'darker-info',
    created: baseTime + count - idx,
    ...options,
  }));

  act(() => {
    useNotificationStore.setState({ notifications });
  });
};

describe('PerfNotifications', () => {
  afterEach(() => {
    cleanup();
    act(() => {
      useNotificationStore.setState({ notifications: [] });
    });
  });

  test('shows every notification without a toggle when there are 2 or fewer', () => {
    addNotifications(2);
    const { getAllByText, queryByText } = render(<PerfNotifications />);

    expect(getAllByText('x')).toHaveLength(2);
    expect(queryByText(/Show all/)).toBeNull();
    expect(queryByText('Show less')).toBeNull();
  });

  test('collapses to the newest with a Show all button', () => {
    addNotifications(5);
    const { getAllByText, getByText, queryByText } = render(
      <PerfNotifications />,
    );

    expect(getAllByText('x')).toHaveLength(2);
    expect(getByText('message 5')).toBeInTheDocument();
    expect(getByText('message 4')).toBeInTheDocument();
    expect(queryByText('message 3')).toBeNull();
    expect(getByText('Show all (5)')).toBeInTheDocument();
  });

  test('Show all expands the list and Show less collapses it again', () => {
    addNotifications(5);
    const { getAllByText, getByText } = render(<PerfNotifications />);

    fireEvent.click(getByText('Show all (5)'));
    expect(getAllByText('x')).toHaveLength(5);

    fireEvent.click(getByText('Show less'));
    expect(getAllByText('x')).toHaveLength(2);
    expect(getByText('Show all (5)')).toBeInTheDocument();
  });

  test('the whole row toggles, including via the keyboard', () => {
    addNotifications(5);
    const { getAllByText, getByRole } = render(<PerfNotifications />);

    fireEvent.click(getByRole('button', { name: /Show all/ }));
    expect(getAllByText('x')).toHaveLength(5);

    fireEvent.keyDown(getByRole('button', { name: /Show less/ }), {
      key: 'Enter',
    });
    expect(getAllByText('x')).toHaveLength(2);
  });

  test('dismissing a visible notification removes that one', () => {
    addNotifications(5);
    const { getAllByText, queryByText } = render(<PerfNotifications />);

    fireEvent.click(getAllByText('x')[1]);

    expect(queryByText('message 4')).toBeNull();
    expect(getAllByText('x')).toHaveLength(2);
  });

  test('collapses again after dropping to 2 and growing past it', () => {
    addNotifications(5);
    const { getAllByText, getByText } = render(<PerfNotifications />);

    fireEvent.click(getByText('Show all (5)'));
    addNotifications(2);
    addNotifications(6);

    expect(getAllByText('x')).toHaveLength(2);
    expect(getByText('Show all (6)')).toBeInTheDocument();
  });

  test('uses the secondary close button for sticky notifications', () => {
    addNotifications(1, { sticky: true });
    const { getByText } = render(<PerfNotifications />);

    expect(getByText('x')).toHaveClass('btn-outline-secondary');
  });
});
