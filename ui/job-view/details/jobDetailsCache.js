// Details panel data of the jobs opened in this session, keyed by repository
// and job id (see jobDetailsCacheKey). A retrigger or a retry is another job
// id, so it never reads the previous run's entry.
//
// Only finished jobs go in, and only once their logs are parsed and every
// request of the load succeeded (useJobDetails decides): a running task is
// still producing artifacts, logs and perf data. What a finished job shows can
// still change slowly (a bug filed for one of its failure lines, a
// classification by someone else), which is why an entry has a lifetime rather
// than living for the whole triage session.
//
// At module scope like the summary cache of useJobSummary: the data has to
// outlive the selection of another job.
const jobDetailsCache = new Map();

export const MAX_JOB_DETAILS_CACHE_ENTRIES = 50;
export const JOB_DETAILS_CACHE_TTL_MS = 15 * 60 * 1000;

export const jobDetailsCacheKey = (repoName, jobId) => `${repoName}:${jobId}`;

const isFresh = (entry, now) =>
  now - entry.storedAt <= JOB_DETAILS_CACHE_TTL_MS;

/**
 * Entry of a job when it holds one that is still fresh, or null. Leaves the
 * cache untouched, so it is safe to call while rendering.
 *
 * @param {?string} key
 * @param {number} [now]
 * @returns {?Object}
 */
export const peekCachedJobDetails = (key, now = Date.now()) => {
  const entry = key ? jobDetailsCache.get(key) : null;
  return entry && isFresh(entry, now) ? entry : null;
};

/**
 * Same as peekCachedJobDetails, and marks the entry as the most recently
 * used. An entry past its lifetime is dropped.
 *
 * @param {?string} key
 * @param {number} [now]
 * @returns {?Object}
 */
export const getCachedJobDetails = (key, now = Date.now()) => {
  const entry = key ? jobDetailsCache.get(key) : null;
  if (!entry) return null;

  jobDetailsCache.delete(key);
  if (!isFresh(entry, now)) return null;
  // Map iterates in insertion order: re-inserting keeps the least recently
  // used entry first, the one evicted when the cache is full.
  jobDetailsCache.set(key, entry);
  return entry;
};

export const setCachedJobDetails = (key, entry, now = Date.now()) => {
  jobDetailsCache.delete(key);
  jobDetailsCache.set(key, { ...entry, storedAt: now });
  while (jobDetailsCache.size > MAX_JOB_DETAILS_CACHE_ENTRIES) {
    jobDetailsCache.delete(jobDetailsCache.keys().next().value);
  }
};

/**
 * Replace the stored entry of a job with `update(entry)`. Its age and its
 * place in the eviction order are kept: correcting an entry does not make the
 * rest of it any newer.
 *
 * @param {string} key
 * @param {function(Object): Object} update
 */
export const updateCachedJobDetails = (key, update) => {
  const entry = jobDetailsCache.get(key);
  if (!entry) return;
  jobDetailsCache.set(key, { ...update(entry), storedAt: entry.storedAt });
};

/** Test-only: drop everything the cache holds. */
export const clearJobDetailsCache = () => jobDetailsCache.clear();
