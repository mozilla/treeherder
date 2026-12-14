import { extractBugIds } from '../../../ui/perfherder/perf-helpers/helpers';

describe('extractBugIds', () => {
  test('returns unique bug ids in order of appearance', () => {
    expect(
      extractBugIds([
        'Bug 123 - Fix a thing r=foo',
        'Backed out changeset abc (bug 456) for perf regression',
        'Bug 123 - Follow-up',
        'no bug here',
      ]),
    ).toEqual([123, 456]);
  });

  test('ignores bug references in the commit message body', () => {
    expect(
      extractBugIds([
        'Bug 2099213 - Keep -lm\n\nBug 2057660 moves -lm between the libs',
      ]),
    ).toEqual([2099213]);
  });

  test('returns an empty list when no bug is referenced', () => {
    expect(extractBugIds(['Merge autoland', null])).toEqual([]);
    expect(extractBugIds()).toEqual([]);
  });
});
