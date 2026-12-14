// Backfill boxes for the graphs view.
//
// The server (GET /performance/backfills/) follows the exact Taskcluster chain
// of every backfill requested on a repository in the last 24 hours and reports
// its status ("active" / "done"), the backfilled job and the backfilled push
// range, for every sheriff. Given the displayed signatures it also says which
// of them each backfill applies to (every subtest of the backfilled test).
//
// Right after a sheriff clicks "backfill", the server does not know the action
// yet, so a local record (localStorage, keyed by the action task id) draws a
// provisional box until the server lists that action, or for 24 hours.

import { getData } from '../../helpers/http';
import { getProjectUrl } from '../../helpers/location';
import { createApiUrl, createQueryParams } from '../../helpers/url';

import { endpoints } from './constants';

const STORAGE_KEY = 'perfherder-graphs-backfills-v2';
export const BACKFILL_MAX_AGE = 24 * 60 * 60 * 1000;
export const BACKFILL_REQUESTED_EVENT = 'perfherder:backfill-requested';

const readAll = (now = Date.now()) => {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
    return Object.fromEntries(
      Object.entries(stored).filter(
        ([, record]) => now - record.requestedAt < BACKFILL_MAX_AGE,
      ),
    );
  } catch {
    return {};
  }
};

const writeAll = (records) => {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
  } catch {
    // Storage full or unavailable: the provisional box won't survive a reload.
  }
};

// Called after Taskcluster accepted the backfill action.
// x / prevX: push times (ms) of the backfilled point and of the closest
// earlier push with a point (the provisional box spans prevX..x).
export const trackBackfill = ({
  repositoryName,
  signatureId,
  jobId,
  actionTaskId,
  x,
  prevX,
}) => {
  const records = readAll();
  records[actionTaskId] = {
    repositoryName,
    signatureId,
    jobId,
    actionTaskId,
    x,
    prevX: prevX ?? x,
    requestedAt: Date.now(),
  };
  writeAll(records);
  window.dispatchEvent(new CustomEvent(BACKFILL_REQUESTED_EVENT));
};

export const getTrackedBackfills = () => Object.values(readAll());

export const untrackBackfills = (actionTaskIds) => {
  if (!actionTaskIds.length) return;
  const records = readAll();
  actionTaskIds.forEach((actionTaskId) => delete records[actionTaskId]);
  writeAll(records);
};

export const fetchSharedBackfills = async (repositoryName, signatureIds) => {
  // Repeated `signature` parameters (URLSearchParams would join an array).
  const params = new URLSearchParams({ repository: repositoryName });
  signatureIds.forEach((signatureId) => params.append('signature', signatureId));
  const { data, failureStatus } = await getData(
    createApiUrl(endpoints.backfills, params),
  );
  if (failureStatus) throw new Error(`Backfill query failed (${failureStatus})`);
  return data;
};

const utcTime = (timestamp) =>
  timestamp ? new Date(`${timestamp}Z`).getTime() : null;

// Push time (ms) of the closest earlier push that has a point in `points`.
export const previousPushTime = (points, x) => {
  const target = x instanceof Date ? x.getTime() : x;
  return points.reduce((best, point) => {
    const time = point.x.getTime();
    return time < target && (best === null || time > best) ? time : best;
  }, null);
};

// Boxes to draw: [{ key, x0: Date, x1: Date }], one per active backfill that
// applies to a displayed series. `sharedByRepo`: last good server answer per
// repository. Also returns the local records the server already knows.
export const buildBackfillBoxes = ({
  testData,
  sharedByRepo,
  localRecords,
  now = Date.now(),
}) => {
  const boxes = new Map();
  const known = new Set();

  testData.forEach((series) => {
    const shared = sharedByRepo[series.repository_name] || [];
    shared.forEach((backfill) => {
      known.add(backfill.action_task_id);
      if (
        backfill.status !== 'active' ||
        now - utcTime(backfill.requested_at) >= BACKFILL_MAX_AGE ||
        !(backfill.signature_ids || []).includes(series.signature_id)
      ) {
        return;
      }
      const x1 = utcTime(backfill.push_timestamp);
      // Until the action's log is read, the range starts at the previous point.
      const points = [...series.data, ...(series.missingData || [])];
      const x0 =
        utcTime(backfill.earliest_push_timestamp) ??
        previousPushTime(points, x1) ??
        x1;
      boxes.set(backfill.action_task_id, {
        key: backfill.action_task_id,
        x0: new Date(Math.min(x0, x1)),
        x1: new Date(x1),
      });
    });
  });

  localRecords.forEach((record) => {
    if (known.has(record.actionTaskId) || boxes.has(record.actionTaskId)) return;
    const applies = testData.some(
      (series) =>
        series.repository_name === record.repositoryName &&
        (series.signature_id === record.signatureId ||
          [...series.data, ...(series.missingData || [])].some(
            (point) => point.jobId === record.jobId,
          )),
    );
    if (applies && now - record.requestedAt < BACKFILL_MAX_AGE) {
      boxes.set(record.actionTaskId, {
        key: record.actionTaskId,
        x0: new Date(record.prevX),
        x1: new Date(record.x),
      });
    }
  });

  return {
    boxes: [...boxes.values()].sort((a, b) => a.key.localeCompare(b.key)),
    knownLocal: localRecords
      .filter((record) => known.has(record.actionTaskId))
      .map((record) => record.actionTaskId),
  };
};

// True when two box lists draw the same thing.
export const sameBoxes = (a, b) =>
  a.length === b.length &&
  a.every(
    (box, i) =>
      box.key === b[i].key &&
      box.x0.getTime() === b[i].x0.getTime() &&
      box.x1.getTime() === b[i].x1.getTime(),
  );

// The active backfill (if any) that covers this job or push, from the server
// answer (for every sheriff) — used to disable "backfill" in the tooltips.
export const findActiveBackfill = (
  sharedBackfills,
  { jobId, signatureId, pushId },
) =>
  (sharedBackfills || []).find(
    (backfill) =>
      backfill.status === 'active' &&
      ((jobId && backfill.job_ids.includes(jobId)) ||
        (backfill.push_id === pushId &&
          (backfill.signature_ids || []).includes(signatureId))),
  ) || null;

// A job that never started this long after it was submitted never will.
const UNSCHEDULED_EXPIRY_SECONDS = 72 * 60 * 60;

// Before backfilling/retriggering a failed missing point (its status may be
// minutes old): another run of the same job on that push that is queued or
// running, or null. Errors return null (the action goes ahead as before).
export const findQueuedJob = async (repositoryName, job) => {
  const { data, failureStatus } = await getData(
    `${getProjectUrl('/jobs/', repositoryName)}${createQueryParams({
      push_id: job.push_id,
      job_type_name: job.job_type_name,
      platform: job.platform,
      count: 100,
    })}`,
  );
  if (failureStatus || !Array.isArray(data?.results)) return null;
  const cutoff = Date.now() / 1000 - UNSCHEDULED_EXPIRY_SECONDS;
  return (
    data.results.find(
      (other) =>
        other.id !== job.id &&
        other.option_collection_hash === job.option_collection_hash &&
        (other.state === 'pending' ||
          other.state === 'running' ||
          (other.state === 'unscheduled' && other.submit_timestamp > cutoff)),
    ) || null
  );
};
