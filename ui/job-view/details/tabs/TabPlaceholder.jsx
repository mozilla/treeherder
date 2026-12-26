import PropTypes from 'prop-types';

// Uneven, so the block reads as lines of text about to arrive.
const LINE_WIDTHS = ['38%', '72%', '64%', '51%'];

/**
 * Stands for the content of a tab while the data it shows is loading, so the
 * tab keeps its place rather than showing part of its content, or nothing.
 */
const TabPlaceholder = ({ label = 'Loading' }) => (
  <div
    className="tab-placeholder"
    role="status"
    aria-label={label}
    aria-busy="true"
  >
    {LINE_WIDTHS.map((width) => (
      <span
        key={width}
        className="details-placeholder-line"
        style={{ width }}
      />
    ))}
  </div>
);

TabPlaceholder.propTypes = {
  label: PropTypes.string,
};

export default TabPlaceholder;
