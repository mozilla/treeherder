import PropTypes from 'prop-types';
import { Button } from 'react-bootstrap';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faAngleDown, faAngleUp } from '@fortawesome/free-solid-svg-icons';

// The failure lines of a test or of a harness error that are not shown at
// first (see groupFailureLines), under the row that shows and hides them: a
// test with many failing subtests, or a traceback with all its frames, would
// otherwise bury the failures after it.
const FoldedLines = ({ id, label, open, onToggle, children }) => (
  <li>
    <Button
      variant="link"
      className="summary-fold-toggle"
      onClick={onToggle}
      aria-expanded={open}
      aria-controls={id}
    >
      <FontAwesomeIcon
        icon={open ? faAngleUp : faAngleDown}
        className="me-1"
      />
      {label}
    </Button>
    <ul id={id} className="list-unstyled mb-0" hidden={!open}>
      {open && children}
    </ul>
  </li>
);

FoldedLines.propTypes = {
  id: PropTypes.string.isRequired,
  label: PropTypes.string.isRequired,
  open: PropTypes.bool.isRequired,
  onToggle: PropTypes.func.isRequired,
  children: PropTypes.node.isRequired,
};

export default FoldedLines;
