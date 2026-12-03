// Constants for the job-view details panel
/* eslint-disable import/prefer-default-export */

// Height of the pinboard component in pixels
export const PINBOARD_HEIGHT = 100;

// Session cache of the details panel (see jobDetailsCache): how many jobs it
// holds, and how long an entry is served before the job is loaded again.
export const MAX_JOB_DETAILS_CACHE_ENTRIES = 50;
export const JOB_DETAILS_CACHE_TTL_MS = 15 * 60 * 1000;
