import { render, screen, fireEvent, waitFor } from '@testing-library/react';

import AnnotationsTab from '../../../../../ui/job-view/details/tabs/AnnotationsTab';
import { thEvents } from '../../../../../ui/helpers/constants';

jest.mock('../../../../../ui/shared/stores/notificationStore', () => ({
  notify: jest.fn(),
}));
jest.mock('../../../../../ui/shared/stores/pushesStore', () => ({
  recalculateUnclassifiedCounts: jest.fn(),
}));

describe('AnnotationsTab', () => {
  const classificationMap = { 4: { id: 4, name: 'intermittent' } };

  const renderTab = (selectedJobFull, classification) =>
    render(
      <AnnotationsTab
        classifications={[classification]}
        classificationMap={classificationMap}
        bugs={[]}
        selectedJobFull={selectedJobFull}
      />,
    );

  // The jobs handed to the push list by the next applyNewJobs event.
  const listenForAppliedJobs = () => {
    const applied = [];
    const onApplyNewJobs = (event) => applied.push(event.detail.jobs);
    window.addEventListener(thEvents.applyNewJobs, onApplyNewJobs);
    return {
      applied,
      stop: () =>
        window.removeEventListener(thEvents.applyNewJobs, onApplyNewJobs),
    };
  };

  it('hands the push list an unclassified copy of the job when its classification is deleted', async () => {
    // The details panel keeps this object in its cache: it is not the tab's
    // to change.
    const selectedJobFull = Object.freeze({
      id: 1,
      push_id: 10,
      failure_classification_id: 4,
    });
    const classification = {
      id: 7,
      created: '2026-12-01T10:00:00',
      who: 'sheriff@mozilla.com',
      text: 'known intermittent',
      failure_classification_id: 4,
      destroy: jest.fn().mockResolvedValue({ failureStatus: null }),
    };
    const { applied, stop } = listenForAppliedJobs();
    renderTab(selectedJobFull, classification);

    fireEvent.click(screen.getByTitle('Delete this classification'));

    await waitFor(() => expect(applied).toHaveLength(1));
    stop();
    expect(applied[0]).toEqual({
      10: [{ id: 1, push_id: 10, failure_classification_id: 1 }],
    });
    expect(selectedJobFull.failure_classification_id).toBe(4);
  });
});
