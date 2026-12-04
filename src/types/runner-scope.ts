const OWNER_REPO_PATTERN = /^[^/\s]+\/[^/\s]+$/;

/** Throw unless `repos` is a non-empty list of `owner/repo` names. */
function validateRepos(factory: string, repos: string[]): void {
  if (repos.length === 0) {
    throw new Error(`${factory} requires at least one repository.`);
  }
  for (const repo of repos) {
    if (!OWNER_REPO_PATTERN.test(repo)) {
      throw new Error(
        `Invalid repository "${repo}": expected the "owner/repo" format.`,
      );
    }
  }
}

/** Options for `RunnerScope.orgs()`. */
export interface RunnerScopeOrgsOptions {
  /**
   * Repositories, as `owner/repo`, served in addition to every repository in
   * the listed organizations. A job from one of these registers its runner on
   * the repository itself, so its owner can be a personal account, which has
   * no organization-level runners.
   *
   * Install the runner set's GitHub App on each repository, and give the App
   * repository `Administration: write` as well as organization
   * `Self-hosted runners: write`.
   *
   * @default - only the repositories in the listed organizations
   */
  readonly repos?: string[];
}

/** Which GitHub scope a `RunnerScope` represents. */
export enum RunnerScopeKind {
  /** Runners are registered at the organization level. */
  ORG = 'org',
  /** Runners are registered against an explicit list of repositories. */
  REPOS = 'repos',
  /** Runners are registered at the organization level, in each of several organizations, and on each listed repository outside them. */
  ORGS = 'orgs',
}

/**
 * Which GitHub scope registered runners are visible to: an entire
 * organization, several organizations (optionally with extra `owner/repo`
 * repositories), or an explicit list of `owner/repo` repositories.
 *
 * Build one with the static factories below; the constructor is private.
 *
 * @example
 * const orgScope = RunnerScope.org('my-org');
 */
export class RunnerScope {
  /**
   * Runners are registered at the organization level.
   *
   * @example
   * const orgScope = RunnerScope.org('my-org');
   */
  public static org(org: string): RunnerScope {
    return new RunnerScope(RunnerScopeKind.ORG, org, undefined, undefined);
  }

  /**
   * Runners are registered at the organization level in each listed
   * organization: one runner set serving several organizations. A job's
   * runner registers in the organization that owns the job's repository.
   *
   * Install the runner set's GitHub App on every listed organization.
   *
   * Pass `repos` to serve individual repositories outside those
   * organizations as well, such as one on a personal account. A job from one
   * of them registers its runner on that repository.
   *
   * @example
   * const multiOrgScope = RunnerScope.orgs(['my-org', 'my-other-org']);
   * const mixedScope = RunnerScope.orgs(['my-org'], {
   *   repos: ['my-user/my-user-repo'],
   * });
   */
  public static orgs(
    orgs: string[],
    options: RunnerScopeOrgsOptions = {},
  ): RunnerScope {
    if (orgs.length === 0) {
      throw new Error('RunnerScope.orgs() requires at least one organization.');
    }
    for (const org of orgs) {
      if (org.length === 0 || /[/\s]/.test(org)) {
        throw new Error(
          `Invalid organization "${org}": expected an organization login, with no "/" or whitespace.`,
        );
      }
    }
    if (options.repos !== undefined) {
      validateRepos('RunnerScope.orgs() with repos', options.repos);
    }
    return new RunnerScope(
      RunnerScopeKind.ORGS,
      undefined,
      options.repos === undefined ? undefined : [...options.repos],
      [...orgs],
    );
  }

  /**
   * Runners are registered against an explicit list of `owner/repo` repos.
   *
   * @example
   * const repoScope = RunnerScope.repos(['my-org/api', 'my-org/web']);
   */
  public static repos(repos: string[]): RunnerScope {
    validateRepos('RunnerScope.repos()', repos);
    return new RunnerScope(
      RunnerScopeKind.REPOS,
      undefined,
      [...repos],
      undefined,
    );
  }

  // The instance properties cannot share a name with the static factories
  // above: jsii rejects the assembly with JSII5013. The factories are the
  // documented API and keep their names; these carry the longer form. The
  // wire format below is unaffected.
  private constructor(
    /** Whether this scope is an organization, several organizations, or a list of repositories. */
    public readonly kind: RunnerScopeKind,
    /** The organization, for a scope built with `RunnerScope.org()`. */
    public readonly organization?: string,
    /** The `owner/repo` list, for a scope built with `RunnerScope.repos()`, or `RunnerScope.orgs()` with `repos`. */
    public readonly repositories?: string[],
    /** The organizations, for a scope built with `RunnerScope.orgs()`. */
    public readonly organizations?: string[],
  ) {}

  /**
   * Serialize this scope to the JSON form the runner set's handlers read at
   * runtime.
   */
  public toJson(): string {
    return JSON.stringify({
      kind: this.kind,
      org: this.organization,
      repos: this.repositories,
      orgs: this.organizations,
    });
  }
}
