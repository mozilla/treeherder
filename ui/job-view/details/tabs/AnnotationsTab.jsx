import { useEffect, useCallback } from 'react';
import PropTypes from 'prop-types';
import { Button } from 'react-bootstrap';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faStar as faStarRegular } from '@fortawesome/free-regular-svg-icons';
import {
  faStar as faStarSolid,
  faTimesCircle,
} from '@fortawesome/free-solid-svg-icons';

import { thEvents } from '../../../helpers/constants';
import { getBugUrl } from '../../../helpers/url';
import { longDateFormat } from '../../../helpers/display';
import { notify } from '../../../shared/stores/notificationStore';
import { recalculateUnclassifiedCounts } from '../../../shared/stores/pushesStore';

function RelatedBugSaved(props) {
  const { deleteBug, bug } = props;

  return (
    <span className="pinboard-related-bugs-btn">
      {!bug.bug_id && (
        <span className="btn btn-xs">
          <em>i{bug.bug_internal_id}</em>
        </span>
      )}
      {bug.bug_id && (
        <a
          className="btn btn-xs annotations-bug "
          href={getBugUrl(bug.bug_id)}
          target="_blank"
          rel="noopener noreferrer"
          title={`View bug ${bug.bug_id}`}
        >
          <em>{bug.bug_id}</em>
        </a>
      )}
      <Button
        variant="link"
        size="xs"
        className="classification-delete-icon hover-warning pinned-job-close-btn annotations-bug border-0"
        onClick={() => deleteBug(bug)}
        title={`Delete relation to bug ${bug.bug_internal_id ?? bug.bug_id}`}
      >
        <FontAwesomeIcon icon={faTimesCircle} title="Delete" />
      </Button>
    </span>
  );
}

RelatedBugSaved.propTypes = {
  deleteBug: PropTypes.func.isRequired,
  bug: PropTypes.shape({}).isRequired,
};

function RelatedBug(props) {
  const { bugs, deleteBug } = props;

  return (
    <span>
      <p className="annotations-bug-header font-weight-bold">Bugs</p>
      <ul className="annotations-bug-list">
        {bugs.map((bug) => (
          <li key={bug.internal_id}>
            <RelatedBugSaved bug={bug} deleteBug={() => deleteBug(bug)} />
          </li>
        ))}
      </ul>
    </span>
  );
}

RelatedBug.propTypes = {
  deleteBug: PropTypes.func.isRequired,
  bugs: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
};

function TableRow(props) {
  const { deleteClassification, classification, classificationMap } = props;
  const { created, who, name, text } = classification;
  const deleteEvent = () => {
    deleteClassification(classification);
  };
  const failureId = classification.failure_classification_id;
  const icon = failureId === 7 ? faStarRegular : faStarSolid;
  const classificationName = classificationMap[failureId];

  return (
    <tr>
      <td>{new Date(created).toLocaleString('en-US', longDateFormat)}</td>
      <td>{who}</td>
      <td>
        {/* TODO: the classification label & star has been used in the job_details_pane.jxs
            so it should probably be made its own component when we start using import */}
        <span title={name}>
          <FontAwesomeIcon
            icon={icon}
            title={failureId === 7 ? 'Auto classified' : 'Classified'}
          />
          <span className="ms-1">{classificationName.name}</span>
        </span>
      </td>
      <td>{text}</td>
      <td>
        <Button
          variant="link"
          onClick={deleteEvent}
          className="classification-delete-icon hover-warning pointable"
          title="Delete this classification"
        >
          <FontAwesomeIcon icon={faTimesCircle} title="Delete classification" />
        </Button>
      </td>
    </tr>
  );
}

TableRow.propTypes = {
  deleteClassification: PropTypes.func.isRequired,
  classification: PropTypes.shape({}).isRequired,
  classificationMap: PropTypes.shape({}).isRequired,
};

function AnnotationsTable(props) {
  const { classifications, deleteClassification, classificationMap } = props;

  return (
    <table className="table-super-condensed table-hover">
      <thead>
        <tr>
          <th>Classified</th>
          <th>Author</th>
          <th>Classification</th>
          <th>Comment</th>
        </tr>
      </thead>
      <tbody>
        {classifications.map((classification) => (
          <TableRow
            key={classification.id}
            classification={classification}
            deleteClassification={deleteClassification}
            classificationMap={classificationMap}
          />
        ))}
      </tbody>
    </table>
  );
}

AnnotationsTable.propTypes = {
  deleteClassification: PropTypes.func.isRequired,
  classifications: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  classificationMap: PropTypes.shape({}).isRequired,
};

function AnnotationsTab({
  classifications,
  classificationMap,
  bugs,
  selectedJobFull,
}) {
  const deleteClassification = useCallback(
    async (classification) => {
      recalculateUnclassifiedCounts();

      const { failureStatus } = await classification.destroy();

      if (!failureStatus) {
        notify('Classification successfully deleted', 'success');
        // Dispatch applyNewJobs so Push components re-render the JobButton.
        // A copy goes out: the job of the panel is kept in the details cache,
        // which brings it in line once the push list says it is unclassified.
        const unclassifiedJob = {
          ...selectedJobFull,
          failure_classification_id: 1,
        };
        const jobsByPush = { [selectedJobFull.push_id]: [unclassifiedJob] };
        window.dispatchEvent(
          new CustomEvent(thEvents.applyNewJobs, {
            detail: { jobs: jobsByPush },
          }),
        );
        window.dispatchEvent(new CustomEvent(thEvents.classificationChanged));
      } else {
        notify('Classification deletion failed', 'danger', { sticky: true });
      }
    },
    [selectedJobFull],
  );

  const deleteBug = useCallback(async (bug) => {
    const { failureStatus } = await bug.destroy();

    if (!failureStatus) {
      notify(
        `Association to bug ${
          bug.bug_id ?? bug.bug_internal_id
        } successfully deleted`,
        'success',
      );
      window.dispatchEvent(new CustomEvent(thEvents.classificationChanged));
    } else {
      notify(
        `Association to bug ${
          bug.bug_id ?? bug.bug_internal_id
        } deletion failed`,
        'danger',
        {
          sticky: true,
        },
      );
    }
  }, []);

  const onDeleteClassification = useCallback(() => {
    if (classifications.length) {
      deleteClassification(classifications[0]);
      bugs.forEach((bug) => {
        deleteBug(bug);
      });
    } else {
      notify('No classification on this job to delete', 'warning');
    }
  }, [classifications, bugs, deleteClassification, deleteBug]);

  useEffect(() => {
    window.addEventListener(
      thEvents.deleteClassification,
      onDeleteClassification,
    );
    return () => {
      window.removeEventListener(
        thEvents.deleteClassification,
        onDeleteClassification,
      );
    };
  }, [onDeleteClassification]);

  return (
    <div className="container-fluid" role="region" aria-label="Annotations">
      <div className="row h-100">
        <div className="col-sm-10 classifications-pane">
          {classifications.length ? (
            <AnnotationsTable
              classifications={classifications}
              deleteClassification={deleteClassification}
              classificationMap={classificationMap}
            />
          ) : (
            <p>This job has not been classified</p>
          )}
        </div>

        {!!classifications.length && !!bugs.length && (
          <div className="col-sm-2 bug-list-pane">
            <RelatedBug bugs={bugs} deleteBug={deleteBug} />
          </div>
        )}
      </div>
    </div>
  );
}

AnnotationsTab.propTypes = {
  classificationMap: PropTypes.shape({}).isRequired,
  bugs: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  classifications: PropTypes.arrayOf(PropTypes.shape({})).isRequired,
  selectedJobFull: PropTypes.shape({}).isRequired,
};

export default AnnotationsTab;
