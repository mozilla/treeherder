import {
  JOB_DETAILS_CACHE_TTL_MS,
  MAX_JOB_DETAILS_CACHE_ENTRIES,
} from '../../../../ui/job-view/details/constants';
import {
  clearJobDetailsCache,
  getCachedJobDetails,
  jobDetailsCacheKey,
  peekCachedJobDetails,
  setCachedJobDetails,
  updateCachedJobDetails,
} from '../../../../ui/job-view/details/jobDetailsCache';

const entry = (overrides = {}) => ({
  panel: { job: { id: 1 }, classifications: [], bugs: [] },
  bugSuggestions: [],
  failureClassificationId: 1,
  frameworks: [],
  ...overrides,
});

describe('jobDetailsCache', () => {
  beforeEach(() => {
    clearJobDetailsCache();
  });

  it('keys an entry by repository and job', () => {
    expect(jobDetailsCacheKey('autoland', 12)).toBe('autoland:12');
  });

  it('returns what was stored, and null for a job never stored', () => {
    const stored = entry();
    setCachedJobDetails('autoland:1', stored, 1000);

    expect(getCachedJobDetails('autoland:1', 1000)).toMatchObject(stored);
    expect(peekCachedJobDetails('autoland:1', 1000)).toMatchObject(stored);
    expect(getCachedJobDetails('autoland:2', 1000)).toBeNull();
    expect(peekCachedJobDetails('autoland:2', 1000)).toBeNull();
    expect(peekCachedJobDetails(null, 1000)).toBeNull();
  });

  it('stops serving an entry once it is older than its lifetime', () => {
    setCachedJobDetails('autoland:1', entry(), 1000);

    expect(
      peekCachedJobDetails('autoland:1', 1000 + JOB_DETAILS_CACHE_TTL_MS),
    ).not.toBeNull();
    expect(
      peekCachedJobDetails('autoland:1', 1001 + JOB_DETAILS_CACHE_TTL_MS),
    ).toBeNull();
    expect(
      getCachedJobDetails('autoland:1', 1001 + JOB_DETAILS_CACHE_TTL_MS),
    ).toBeNull();
  });

  it('evicts the least recently used entry when full', () => {
    for (let id = 0; id < MAX_JOB_DETAILS_CACHE_ENTRIES; id++) {
      setCachedJobDetails(`autoland:${id}`, entry(), 1000);
    }
    // Reading job 0 makes job 1 the least recently used.
    getCachedJobDetails('autoland:0', 1000);
    setCachedJobDetails('autoland:new', entry(), 1000);

    expect(peekCachedJobDetails('autoland:0', 1000)).not.toBeNull();
    expect(peekCachedJobDetails('autoland:1', 1000)).toBeNull();
    expect(peekCachedJobDetails('autoland:new', 1000)).not.toBeNull();
  });

  it('does not reorder entries on a peek', () => {
    for (let id = 0; id < MAX_JOB_DETAILS_CACHE_ENTRIES; id++) {
      setCachedJobDetails(`autoland:${id}`, entry(), 1000);
    }
    peekCachedJobDetails('autoland:0', 1000);
    setCachedJobDetails('autoland:new', entry(), 1000);

    expect(peekCachedJobDetails('autoland:0', 1000)).toBeNull();
  });

  it('updates a stored entry in place, keeping its age', () => {
    setCachedJobDetails('autoland:1', entry(), 1000);

    updateCachedJobDetails('autoland:1', (stored) => ({
      ...stored,
      failureClassificationId: 4,
    }));

    expect(
      peekCachedJobDetails('autoland:1', 1000).failureClassificationId,
    ).toBe(4);
    expect(
      peekCachedJobDetails('autoland:1', 1001 + JOB_DETAILS_CACHE_TTL_MS),
    ).toBeNull();
  });

  it('ignores an update for a job that is not stored', () => {
    const update = jest.fn();

    updateCachedJobDetails('autoland:1', update);

    expect(update).not.toHaveBeenCalled();
    expect(peekCachedJobDetails('autoland:1', 1000)).toBeNull();
  });
});
