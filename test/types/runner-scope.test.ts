import { RunnerScope } from '../../src/types/runner-scope.js';

describe('RunnerScope', () => {
  it('org() sets kind org and the org name', () => {
    const scope = RunnerScope.org('my-org');
    expect(scope.kind).toBe('org');
    expect(scope.organization).toBe('my-org');
    expect(scope.repositories).toBeUndefined();
  });

  it('repos() sets kind repos and the repo list', () => {
    const scope = RunnerScope.repos(['owner/repo-a', 'owner/repo-b']);
    expect(scope.kind).toBe('repos');
    expect(scope.repositories).toEqual(['owner/repo-a', 'owner/repo-b']);
    expect(scope.organization).toBeUndefined();
  });

  it('repos() rejects entries that are not owner/repo', () => {
    expect(() => RunnerScope.repos(['bad'])).toThrow(/owner\/repo/);
  });

  it('repos() rejects entries with more than one slash', () => {
    expect(() => RunnerScope.repos(['owner/repo/extra'])).toThrow(
      /owner\/repo/,
    );
  });

  it('repos() rejects entries with an empty owner or repo segment', () => {
    expect(() => RunnerScope.repos(['/repo'])).toThrow(/owner\/repo/);
    expect(() => RunnerScope.repos(['owner/'])).toThrow(/owner\/repo/);
  });

  it('repos() rejects an empty array', () => {
    expect(() => RunnerScope.repos([])).toThrow(/at least one/);
  });

  it('toJson() serializes org scope without repos', () => {
    expect(RunnerScope.org('my-org').toJson()).toBe(
      JSON.stringify({ kind: 'org', org: 'my-org' }),
    );
  });

  it('toJson() serializes repos scope without org', () => {
    expect(RunnerScope.repos(['owner/repo']).toJson()).toBe(
      JSON.stringify({ kind: 'repos', repos: ['owner/repo'] }),
    );
  });

  it('orgs() sets kind orgs and the org list', () => {
    const scope = RunnerScope.orgs(['org-a', 'org-b']);
    expect(scope.kind).toBe('orgs');
    expect(scope.organizations).toEqual(['org-a', 'org-b']);
    expect(scope.organization).toBeUndefined();
    expect(scope.repositories).toBeUndefined();
  });

  it('orgs() rejects an empty array', () => {
    expect(() => RunnerScope.orgs([])).toThrow(/at least one/);
  });

  it('orgs() rejects an entry that is empty or contains a slash', () => {
    expect(() => RunnerScope.orgs([''])).toThrow(/organization/);
    expect(() => RunnerScope.orgs(['owner/repo'])).toThrow(/organization/);
  });

  it('toJson() serializes orgs scope as { kind: orgs, orgs }', () => {
    expect(RunnerScope.orgs(['org-a', 'org-b']).toJson()).toBe(
      JSON.stringify({ kind: 'orgs', orgs: ['org-a', 'org-b'] }),
    );
  });

  it('orgs() with repos keeps kind orgs and carries both lists', () => {
    const scope = RunnerScope.orgs(['org-a'], { repos: ['my-user/repo-a'] });
    expect(scope.kind).toBe('orgs');
    expect(scope.organizations).toEqual(['org-a']);
    expect(scope.repositories).toEqual(['my-user/repo-a']);
  });

  it('orgs() rejects an empty repos list', () => {
    expect(() => RunnerScope.orgs(['org-a'], { repos: [] })).toThrow(
      /at least one repository/,
    );
  });

  it('orgs() rejects a repos entry that is not owner/repo', () => {
    expect(() => RunnerScope.orgs(['org-a'], { repos: ['bad'] })).toThrow(
      /owner\/repo/,
    );
    expect(() =>
      RunnerScope.orgs(['org-a'], { repos: ['owner/repo/extra'] }),
    ).toThrow(/owner\/repo/);
  });

  it('toJson() serializes orgs scope with repos as { kind: orgs, orgs, repos }', () => {
    expect(
      RunnerScope.orgs(['org-a'], { repos: ['my-user/repo-a'] }).toJson(),
    ).toBe(
      JSON.stringify({
        kind: 'orgs',
        repos: ['my-user/repo-a'],
        orgs: ['org-a'],
      }),
    );
  });
});
