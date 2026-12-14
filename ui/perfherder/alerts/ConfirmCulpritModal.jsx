import { useEffect, useState } from 'react';
import PropTypes from 'prop-types';
import { Button, Form, Modal } from 'react-bootstrap';

const ConfirmCulpritModal = ({
  showModal,
  toggle,
  bugIds,
  isRegression,
  onConfirm,
}) => {
  const [selectedBugId, setSelectedBugId] = useState(null);

  // preselect the first bug each time the modal is opened
  useEffect(() => {
    if (showModal) setSelectedBugId(bugIds[0] ?? null);
  }, [showModal, bugIds]);

  const handleSubmit = (event) => {
    event.preventDefault();
    onConfirm(selectedBugId);
  };

  const action = isRegression
    ? 'file a regression bug'
    : 'add a comment to the bug';

  return (
    <Modal show={showModal} onHide={toggle}>
      <Modal.Header closeButton>
        <Modal.Title>Confirm culprit</Modal.Title>
      </Modal.Header>
      <Form onSubmit={handleSubmit}>
        <Modal.Body>
          {bugIds.length > 1 ? (
            <>
              <p>
                Multiple bugs are associated with this push. Select the bug that
                caused the {isRegression ? 'regression' : 'improvement'}:
              </p>
              {bugIds.map((bugId) => (
                <Form.Check
                  key={bugId}
                  type="radio"
                  id={`culprit-bug-${bugId}`}
                  name="culpritBug"
                  label={`Bug ${bugId}`}
                  checked={selectedBugId === bugId}
                  onChange={() => setSelectedBugId(bugId)}
                />
              ))}
            </>
          ) : (
            <p>
              Bug {bugIds[0]} is associated with this push and was identified as
              the culprit.
            </p>
          )}
          <p className="mt-3 mb-0">
            Do you want to {action}
            {selectedBugId !== null && ` for Bug ${selectedBugId}`}?
          </p>
        </Modal.Body>
        <Modal.Footer>
          <Button variant="secondary" onClick={toggle}>
            No
          </Button>
          <Button
            className="btn-outline-darker-info active"
            type="submit"
            disabled={selectedBugId === null}
          >
            Yes
          </Button>
        </Modal.Footer>
      </Form>
    </Modal>
  );
};

ConfirmCulpritModal.propTypes = {
  showModal: PropTypes.bool.isRequired,
  toggle: PropTypes.func.isRequired,
  bugIds: PropTypes.arrayOf(PropTypes.number).isRequired,
  isRegression: PropTypes.bool.isRequired,
  onConfirm: PropTypes.func.isRequired,
};

export default ConfirmCulpritModal;
