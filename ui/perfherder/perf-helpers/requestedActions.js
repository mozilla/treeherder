import { useCallback, useMemo, useState } from 'react';

// Remembers backfill/retrigger requests sent from the graphs view, so the
// tooltip can say "already requested" until the queued jobs show up in the
// data (the backfill action task can take several minutes to schedule them).

const STORAGE_KEY = 'perfherder-graphs-requested-actions';
export const REQUESTED_ACTION_TTL = 2 * 60 * 60 * 1000; // 2 hours

const actionKey = (action, repositoryName, jobId) =>
  `${action}:${repositoryName}:${jobId}`;

const readAll = (now = Date.now()) => {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
    return Object.fromEntries(
      Object.entries(stored).filter(
        ([, timestamp]) => now - timestamp < REQUESTED_ACTION_TTL,
      ),
    );
  } catch {
    return {};
  }
};

export const markActionRequested = (action, repositoryName, jobId) => {
  const now = Date.now();
  const entries = readAll(now);
  entries[actionKey(action, repositoryName, jobId)] = now;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Storage full or unavailable: the note just won't survive a reload.
  }
  return now;
};

// Returns the request time (ms) or null when not requested recently.
export const getActionRequestedAt = (action, repositoryName, jobId) => {
  if (!jobId || !repositoryName) return null;
  return readAll()[actionKey(action, repositoryName, jobId)] ?? null;
};

const readRequested = (repositoryName, jobId) => ({
  backfill: getActionRequestedAt('backfill', repositoryName, jobId),
  retrigger: getActionRequestedAt('retrigger', repositoryName, jobId),
});

// Tooltip hook for the job the tooltip shows now.
// - `requested`: { backfill, retrigger } request times, derived from storage
//   (never the state of a previously shown job);
// - `markRequested(action, jobId)`: record a request confirmed by Taskcluster
//   for the job that was clicked (which may no longer be the one shown);
// - `pending` / `setPending`: the request in flight, so its button is
//   disabled from the click until the request ends (no double submissions).
export const useRequestedActions = (repositoryName, jobId) => {
  const [version, setVersion] = useState(0);
  const [pending, setPending] = useState(null); // { action, jobId }

  const requested = useMemo(
    () => readRequested(repositoryName, jobId),
    // `version` re-reads storage after a new request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [repositoryName, jobId, version],
  );

  const markRequested = useCallback(
    (action, clickedJobId) => {
      markActionRequested(action, repositoryName, clickedJobId);
      setVersion((value) => value + 1);
    },
    [repositoryName],
  );

  const isPending = (action) =>
    Boolean(pending && pending.action === action && pending.jobId === jobId);

  return { requested, markRequested, isPending, setPending };
};

const formatTime = (ms) =>
  new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// `sharedBackfill`: an active backfill of this job/push reported by the server
// (possibly requested by another sheriff).
export const formatRequestedNote = (requested, sharedBackfill = null) => {
  const parts = [];
  if (requested.backfill) {
    parts.push(`Backfill requested at ${formatTime(requested.backfill)}`);
  } else if (sharedBackfill) {
    parts.push(
      `Backfill running (requested at ${formatTime(
        new Date(`${sharedBackfill.requested_at}Z`).getTime(),
      )})`,
    );
  }
  if (requested.retrigger) {
    parts.push(`Retrigger requested at ${formatTime(requested.retrigger)}`);
  }
  if (!parts.length) return null;
  return `${parts.join('; ')} — queued jobs can take a few minutes to show on the graph.`;
};
