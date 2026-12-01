import PropTypes from 'prop-types';
import { Button } from 'react-bootstrap';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faAngleDown, faAngleUp } from '@fortawesome/free-solid-svg-icons';

// The failure lines of a test past its first few (see groupFailureLines),
// under the row that shows and hides them: a test with many failing subtests
// would otherwise bury the tests after it.
const FoldedLines = ({ id, count, open, onToggle, children }) => (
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
      {`${count} more lines for this test`}
    </Button>
    <ul id={id} className="list-unstyled mb-0" hidden={!open}>
      {open && children}
    </ul>
  </li>
);

FoldedLines.propTypes = {
  id: PropTypes.string.isRequired,
  count: PropTypes.number.isRequired,
  open: PropTypes.bool.isRequired,
  onToggle: PropTypes.func.isRequired,
  children: PropTypes.node.isRequired,
};

export default FoldedLines;
