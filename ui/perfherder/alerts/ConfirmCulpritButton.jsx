import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import PropTypes from 'prop-types';
import { Button, Modal, Spinner, Badge } from 'react-bootstrap';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faSearch } from '@fortawesome/free-solid-svg-icons';

import { getApiUrl } from '../../helpers/url';
import { create, getData } from '../../helpers/http';

const POLL_INTERVAL_MS = 5000;
const ALERT_SUMMARY_ENDPOINT = '/api/performance/alertsummary/';

const verdictVariant = {
  match: 'success',
  mismatch: 'secondary',
  inconclusive: 'warning',
  skipped_confidential: 'dark',
};

function CulpritResultModal({ show, onHide, analysis }) {
  const result = analysis?.result || {};
  const verdicts = result.verdicts || [];

  return (
    <Modal show={show} onHide={onHide} size="lg" scrollable>
      <Modal.Header closeButton>
        <Modal.Title>Culprit Analysis</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        {result.culprit_changeset ? (
          <div className="alert alert-success" role="alert">
            <strong>Likely culprit:</strong>{' '}
            <code>{result.culprit_changeset.slice(0, 12)}</code>
            {result.culprit_bug_id && (
              <>
                {' — '}
                <a
                  href={`https://bugzilla.mozilla.org/show_bug.cgi?id=${result.culprit_bug_id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Bug {result.culprit_bug_id}
                </a>
              </>
            )}
          </div>
        ) : (
          <div className="alert alert-warning" role="alert">
            No culprit commit identified.
          </div>
        )}
        {result.overall_conclusion && <p>{result.overall_conclusion}</p>}
        {verdicts.length > 0 && (
          <>
            <h6>Per-revision verdicts</h6>
            {verdicts.map((v) => (
              <div key={v.changeset} className="border rounded p-2 mb-2">
                <div className="d-flex align-items-center gap-2 mb-1">
                  <code>{v.changeset.slice(0, 12)}</code>
                  {v.bug_id && (
                    <a
                      href={`https://bugzilla.mozilla.org/show_bug.cgi?id=${v.bug_id}`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Bug {v.bug_id}
                    </a>
                  )}
                  <Badge bg={verdictVariant[v.verdict] || 'light'}>
                    {v.verdict}
                  </Badge>
                </div>
                <small className="text-muted">{v.reasoning}</small>
              </div>
            ))}
          </>
        )}
      </Modal.Body>
      <Modal.Footer>
        <Button variant="secondary" onClick={onHide}>
          Close
        </Button>
      </Modal.Footer>
    </Modal>
  );
}

CulpritResultModal.propTypes = {
  show: PropTypes.bool.isRequired,
  onHide: PropTypes.func.isRequired,
  analysis: PropTypes.shape({}),
};

CulpritResultModal.defaultProps = {
  analysis: null,
};

export default function ConfirmCulpritButton({ alertSummary, user }) {
  const [analysis, setAnalysis] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const [errorMessage, setErrorMessage] = useState(null);
  const pollRef = useRef(null);

  const analysisUrl = useMemo(
    () => getApiUrl(`${ALERT_SUMMARY_ENDPOINT}${alertSummary.id}/confirm_culprit/`),
    [alertSummary.id],
  );

  const stopPolling = useCallback(() => clearInterval(pollRef.current), []);

  const startPolling = useCallback(() => {
    stopPolling();
    pollRef.current = setInterval(async () => {
      try {
        const { data, failureStatus } = await getData(analysisUrl);
        if (!failureStatus) {
          setAnalysis(data);
          if (!['pending', 'running'].includes(data.status)) {
            stopPolling();
          }
        }
      } catch {
        // ignore transient polling errors (e.g. non-JSON response on session expiry)
      }
    }, POLL_INTERVAL_MS);
  }, [analysisUrl, stopPolling]);

  useEffect(() => {
    if (!user.isStaff) return stopPolling;
    getData(analysisUrl)
      .then(({ data, failureStatus }) => {
        if (!failureStatus && data.status !== 'not_started') {
          setAnalysis(data);
          if (['pending', 'running'].includes(data.status)) {
            startPolling();
          }
        }
      })
      .catch(() => {});
    return stopPolling;
  }, [alertSummary.id, analysisUrl, startPolling, stopPolling, user.isStaff]);

  if (!user.isStaff) return null;

  const isPending =
    analysis && ['pending', 'running'].includes(analysis.status);
  const isCompleted = analysis?.status === 'completed';
  const isFailed = analysis?.status === 'failed';

  const handleClick = async () => {
    if (isCompleted) {
      setShowModal(true);
      return;
    }
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const { data, failureStatus } = await create(analysisUrl, {});
      if (failureStatus) {
        setErrorMessage(`Failed to start analysis (${failureStatus})`);
      } else {
        setAnalysis(data);
        startPolling();
      }
    } catch {
      setErrorMessage('Failed to start analysis');
    } finally {
      setIsLoading(false);
    }
  };

  const culpritFound = isCompleted && analysis?.result?.culprit_changeset;

  let buttonLabel = 'Confirm Culprit';
  let buttonVariant = 'outline-info';
  if (isPending || isLoading) {
    buttonLabel = 'Analyzing…';
    buttonVariant = 'info';
  } else if (isCompleted) {
    buttonLabel = culpritFound ? 'Culprit Found' : 'View Analysis';
    buttonVariant = culpritFound ? 'success' : 'outline-success';
  } else if (isFailed) {
    buttonLabel = 'Analysis Failed';
    buttonVariant = 'outline-warning';
  }

  return (
    <>
      <Button
        size="sm"
        variant={buttonVariant}
        onClick={handleClick}
        disabled={isPending || isLoading}
        title={
          isCompleted
            ? 'View culprit analysis'
            : 'Identify which commit caused this regression'
        }
        className="confirm-culprit-btn"
      >
        {(isPending || isLoading) && (
          <Spinner
            as="span"
            animation="border"
            size="sm"
            role="status"
            className="me-1"
          />
        )}
        <FontAwesomeIcon icon={faSearch} className="me-1" />
        {buttonLabel}
      </Button>

      {errorMessage && (
        <span className="text-danger small ms-2">{errorMessage}</span>
      )}

      {isCompleted && (
        <CulpritResultModal
          show={showModal}
          onHide={() => setShowModal(false)}
          analysis={analysis}
        />
      )}
    </>
  );
}

ConfirmCulpritButton.propTypes = {
  alertSummary: PropTypes.shape({
    id: PropTypes.number.isRequired,
  }).isRequired,
  user: PropTypes.shape({
    isStaff: PropTypes.bool,
  }).isRequired,
};
