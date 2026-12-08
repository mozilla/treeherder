/**
 * Holds the place of a value that is still loading, in a row whose label is
 * already known. Styled with the details panel (treeherder-details-panel.css).
 */
const PendingValue = () => (
  <span className="details-placeholder-inline" aria-hidden="true">
    <span className="details-placeholder-line" />
  </span>
);

export default PendingValue;
