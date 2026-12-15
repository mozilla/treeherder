import { Fragment, useMemo, useState, memo } from 'react';
import PropTypes from 'prop-types';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faMitten, faStar } from '@fortawesome/free-solid-svg-icons';

import {
  buildHeatmapRows,
  getCellDisplay,
  getFailureChips,
  heatmapColumns,
} from '../../helpers/heatmap';
import {
  selectJobViaUrl,
  useSelectedJobStore,
} from '../../shared/stores/selectedJobStore';

import { getPlatformIntermittents } from './JobsAndGroups';

// The same star the job buttons use for classified failures.
const classifiedStar = (
  <FontAwesomeIcon
    icon={faStar}
    className="classified-icon"
    title="classified"
  />
);

const rowLabel = (row) => `${row.name} ${row.option}`;

function HeatmapRow({ row, selected = null, onSelect }) {
  const label = rowLabel(row);

  return (
    <tr className={selected ? 'heatmap-row-selected' : undefined}>
      <th scope="row" className="heatmap-platform" title={label}>
        {label}
      </th>
      {heatmapColumns.map(({ key }) => {
        const counts = row.cells[key];
        const {
          kind,
          label: cellLabel,
          alsoClassified,
          dots,
          description,
        } = getCellDisplay(counts);
        const text = `${label}, ${key}: ${description}`;
        const isSelected = selected === key;
        const content = (
          <>
            <span
              className={
                alsoClassified ? `heatmap-beside-dots-${dots.length}` : undefined
              }
            >
              {cellLabel}
              {kind === 'classified' && classifiedStar}
              {alsoClassified > 0 && (
                <span className="heatmap-also-classified">
                  +{alsoClassified}
                  {classifiedStar}
                </span>
              )}
            </span>
            {dots.map((dot) => (
              <span
                key={dot}
                className={`heatmap-dot heatmap-dot-${dot}`}
                aria-hidden="true"
              />
            ))}
          </>
        );

        return (
          <td key={key}>
            {counts?.failedJobs.length ? (
              <button
                type="button"
                className={`heatmap-cell heatmap-cell-${kind}${
                  isSelected ? ' selected' : ''
                }`}
                title={text}
                aria-label={text}
                aria-pressed={isSelected}
                onClick={() => onSelect(isSelected ? null : key)}
              >
                {content}
              </button>
            ) : (
              <span
                className={`heatmap-cell heatmap-cell-${kind}`}
                title={text}
                aria-label={text}
                role="img"
              >
                {content}
              </span>
            )}
          </td>
        );
      })}
    </tr>
  );
}

HeatmapRow.propTypes = {
  row: PropTypes.shape({
    name: PropTypes.string,
    option: PropTypes.string,
    cells: PropTypes.shape({}),
  }).isRequired,
  selected: PropTypes.string,
  onSelect: PropTypes.func.isRequired,
};

function HeatmapDetail({ row, column, onClose }) {
  const selectedJobId = useSelectedJobStore((state) => state.selectedJob?.id);
  const counts = row.cells[column];
  const chips = getFailureChips(counts.failedJobs);
  const { intermittentJobTypeNames } = useMemo(
    () => getPlatformIntermittents(row.groups),
    [row.groups],
  );
  const summary = [
    counts.unclassified && `${counts.unclassified} unclassified`,
    counts.classified && `${counts.classified} classified`,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <section
      className="heatmap-detail"
      aria-label={`Failures in ${rowLabel(row)}, ${column}`}
    >
      <div className="heatmap-detail-header">
        <span className="heatmap-detail-title">
          {rowLabel(row)} · {column}
        </span>
        <span
          className={`heatmap-detail-summary${
            counts.unclassified ? ' has-unclassified' : ''
          }`}
        >
          {summary}
        </span>
        <button
          type="button"
          className="btn btn-sm btn-link heatmap-detail-close"
          aria-label="Close"
          title="Close"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <ul className="heatmap-chips list-unstyled">
        {chips.map(({ job, symbol, unclassified }) => {
          const isSelected = job.id === selectedJobId;

          return (
            <li key={job.id}>
              <button
                type="button"
                className={`heatmap-chip${
                  unclassified ? ' heatmap-chip-unclassified' : ''
                }${isSelected ? ' selected' : ''}`}
                title={`${job.job_type_name} (${job.resultStatus})`}
                aria-pressed={isSelected}
                onClick={() => selectJobViaUrl(job)}
              >
                {symbol}
                {!unclassified && classifiedStar}
                {job.result === 'testfailed' &&
                  intermittentJobTypeNames.has(job.job_type_name) && (
                    <FontAwesomeIcon
                      icon={faMitten}
                      className="intermittent-icon"
                      title="Intermittent failure - There is a successful run of this task for the same push."
                    />
                  )}
                {job.resultStatus === 'exception' && (
                  <span
                    className="heatmap-dot heatmap-dot-exception"
                    aria-hidden="true"
                  />
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

HeatmapDetail.propTypes = {
  row: PropTypes.shape({
    groups: PropTypes.arrayOf(PropTypes.shape({})),
    cells: PropTypes.shape({}),
  }).isRequired,
  column: PropTypes.string.isRequired,
  onClose: PropTypes.func.isRequired,
};

function PushHeatmap({ platforms, filterModel = null }) {
  const [selected, setSelected] = useState(null);
  const [showPassed, setShowPassed] = useState(false);

  const rows = useMemo(
    () => buildHeatmapRows(platforms, filterModel),
    [platforms, filterModel],
  );
  const attentionRows = rows.filter((row) => !row.allPassed);
  const passedRows = rows.filter((row) => row.allPassed);
  const shownRows = showPassed ? rows : attentionRows;
  const passedLabel = `${passedRows.length} ${
    passedRows.length === 1 ? 'platform' : 'platforms'
  } where every job passed`;

  if (!rows.length) {
    return <div className="push-heatmap text-muted">No jobs to show.</div>;
  }

  return (
    <div className="push-heatmap" data-testid="push-heatmap">
      <div className="heatmap-scroll">
        <table className="heatmap-table">
          <thead>
            <tr>
              <td />
              {heatmapColumns.map(({ key, title }) => (
                <th key={key} scope="col" title={title}>
                  {key}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shownRows.map((row) => {
              const label = rowLabel(row);
              const column = selected?.row === label ? selected.column : null;

              return (
                <Fragment key={label}>
                  <HeatmapRow
                    row={row}
                    selected={column}
                    onSelect={(key) =>
                      setSelected(key ? { row: label, column: key } : null)
                    }
                  />
                  {row.cells[column]?.failedJobs.length > 0 && (
                    <tr>
                      <td colSpan={heatmapColumns.length + 1}>
                        <HeatmapDetail
                          row={row}
                          column={column}
                          onClose={() => setSelected(null)}
                        />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {passedRows.length > 0 && (
        <button
          type="button"
          className="btn btn-sm heatmap-fold"
          aria-expanded={showPassed}
          onClick={() => setShowPassed((prev) => !prev)}
        >
          {showPassed ? `Hide ${passedLabel} ▾` : `Show ${passedLabel} ▸`}
        </button>
      )}
    </div>
  );
}

PushHeatmap.propTypes = {
  platforms: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  filterModel: PropTypes.shape({}),
};

export default memo(PushHeatmap);
