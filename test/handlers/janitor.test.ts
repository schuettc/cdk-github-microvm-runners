import {
  DeleteItemCommand,
  DynamoDBClient,
  PutItemCommand,
  ScanCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import {
  DeleteMicrovmImageVersionCommand,
  GetMicrovmCommand,
  LambdaMicrovmsClient,
  ListMicrovmImageVersionsCommand,
  ListMicrovmsCommand,
  TerminateMicrovmCommand,
} from '@aws-sdk/client-lambda-microvms';
import {
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { marshall } from '@aws-sdk/util-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';

jest.mock('../../src/handlers/shared/github-client.js', () => ({
  listRunners: jest.fn(),
  getRunner: jest.fn(),
  deleteRunner: jest.fn(),
  getWorkflowJob: jest.fn(),
  listInstallationRepos: jest.fn(),
  listWorkflowRuns: jest.fn(),
  listWorkflowRunJobs: jest.fn(),
}));

import {
  _resetCachesForTesting,
  handler,
  planImagePrune,
} from '../../src/handlers/janitor.js';
import {
  deleteRunner,
  getRunner,
  getWorkflowJob,
  listInstallationRepos,
  listRunners,
  listWorkflowRuns,
  listWorkflowRunJobs,
} from '../../src/handlers/shared/github-client.js';

const mvmMock = mockClient(LambdaMicrovmsClient);
const ddbMock = mockClient(DynamoDBClient);
const sqsMock = mockClient(SQSClient);
const listRunnersMock = jest.mocked(listRunners);
const getRunnerMock = jest.mocked(getRunner);
const deleteRunnerMock = jest.mocked(deleteRunner);
const getWorkflowJobMock = jest.mocked(getWorkflowJob);
const listInstallationReposMock = jest.mocked(listInstallationRepos);
const listWorkflowRunsMock = jest.mocked(listWorkflowRuns);
const listWorkflowRunJobsMock = jest.mocked(listWorkflowRunJobs);

const JOB_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/1/runners-jobq';
const DLQ_URL = 'https://sqs.us-east-1.amazonaws.com/1/runners-dlq';

const ORIGINAL_ENV = { ...process.env };
const NOW_MS = Date.parse('2026-07-18T12:00:00.000Z');
const NOW_ISO = new Date(NOW_MS).toISOString();

const IMAGE_ARN_DEFAULT =
  'arn:aws:lambda:us-east-1:1:microvm-image:default-image';
const RUNNER_TABLE = 'microvm-runner-x-runners';
const RUNNER_SET_ID = 'x';

// GRACE_SECONDS=600, JANITOR_INTERVAL_SECONDS=300, MAX_JOB_DURATION_SECONDS=3600
// -> lifetimeCapSeconds = 3600 + 300 + 300 = 4200s.
const GRACE_SECONDS = 600;
const INTERVAL_SECONDS = 300;
const MAX_JOB_DURATION_SECONDS = 3600;
const LIFETIME_CAP_SECONDS = MAX_JOB_DURATION_SECONDS + 300 + INTERVAL_SECONDS;

function resetEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (
      [
        'RUNNER_SET_ID',
        'SCOPE_JSON',
        'GH_AUTH_KIND',
        'SIZE_CLASSES_JSON',
        'IMAGE_ARN',
        'RUNNER_TABLE',
        'GRACE_SECONDS',
        'JANITOR_INTERVAL_SECONDS',
        'MAX_JOB_DURATION_SECONDS',
        'KEEP_IMAGE_VERSIONS',
        'RECOVER_STUCK_LAUNCHES',
        'JOB_QUEUE_URL',
        'DEAD_LETTER_QUEUE_URL',
      ].includes(key)
    ) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, ORIGINAL_ENV);
}

function setEnv(overrides: Record<string, string> = {}): void {
  process.env.RUNNER_SET_ID = RUNNER_SET_ID;
  process.env.SCOPE_JSON = JSON.stringify({ kind: 'org', org: 'acme' });
  process.env.SIZE_CLASSES_JSON = JSON.stringify({
    microvm: { imageArn: IMAGE_ARN_DEFAULT },
  });
  process.env.IMAGE_ARN = IMAGE_ARN_DEFAULT;
  process.env.RUNNER_TABLE = RUNNER_TABLE;
  process.env.GRACE_SECONDS = String(GRACE_SECONDS);
  process.env.JANITOR_INTERVAL_SECONDS = String(INTERVAL_SECONDS);
  process.env.MAX_JOB_DURATION_SECONDS = String(MAX_JOB_DURATION_SECONDS);
  // Metric emission is opt-in (`GithubMicrovmRunnersProps.emitMetrics` ->
  // `EMIT_METRICS`, gated in `shared/emf.ts`'s `emitEmf`). The EMF assertions
  // below exercise the enabled path, so turn it on here; a dedicated test
  // covers the default-off no-op.
  process.env.EMIT_METRICS = 'true';
  Object.assign(process.env, overrides);
}

function isoMinusSeconds(seconds: number): string {
  return new Date(NOW_MS - seconds * 1000).toISOString();
}

interface RowFixture {
  runnerName: string;
  microvmId: string;
  repo?: string;
  jobId?: number;
  launchedAt?: string;
  expiresAt?: number;
  suspectSince?: string;
  orphanSince?: string;
  runnerId?: number;
  relaunchAttempts?: number;
  settledAt?: string;
}

function normalRow(overrides: Partial<RowFixture> = {}): RowFixture {
  return {
    runnerName: 'microvm-runner-x-abc12345',
    microvmId: 'mvm-1',
    repo: 'acme/widgets',
    jobId: 1001,
    launchedAt: isoMinusSeconds(3600),
    expiresAt: Math.floor(NOW_MS / 1000) + 999_999,
    ...overrides,
  };
}

function orphanRow(microvmId: string, orphanSince?: string): RowFixture {
  return {
    runnerName: `orphan-vm-${microvmId}`,
    microvmId,
    ...(orphanSince ? { orphanSince } : {}),
  };
}

function setTableRows(rows: RowFixture[]): void {
  ddbMock.on(ScanCommand).resolves({
    Items: rows.map((r) => marshall(r, { removeUndefinedValues: true })),
  });
}

interface VmFixture {
  microvmId: string;
  state?: string;
  imageArn?: string;
  ageSeconds?: number;
}

function setRunnerSetVms(vms: VmFixture[]): void {
  mvmMock.on(ListMicrovmsCommand).resolves({
    items: vms.map((v) => ({
      microvmId: v.microvmId,
      state: (v.state ?? 'RUNNING') as never,
      imageArn: v.imageArn ?? IMAGE_ARN_DEFAULT,
      imageVersion: '1',
      startedAt: new Date(NOW_MS - (v.ageSeconds ?? 60) * 1000),
    })),
  });
}

function githubRunner(overrides: {
  id: number;
  name: string;
  busy?: boolean;
  status?: string;
}) {
  return {
    id: overrides.id,
    name: overrides.name,
    busy: overrides.busy ?? false,
    status: overrides.status ?? 'online',
  };
}

beforeEach(() => {
  resetEnv();
  setEnv();
  _resetCachesForTesting();
  mvmMock.reset();
  ddbMock.reset();
  sqsMock.reset();
  listRunnersMock.mockReset();
  getRunnerMock.mockReset();
  deleteRunnerMock.mockReset();
  getWorkflowJobMock.mockReset();
  listInstallationReposMock.mockReset();
  listWorkflowRunsMock.mockReset();
  listWorkflowRunJobsMock.mockReset();
  listRunnersMock.mockResolvedValue([]);
  getRunnerMock.mockResolvedValue(undefined);
  deleteRunnerMock.mockResolvedValue(undefined);
  // Default: the queued-job scan finds no repos / no runs, so it emits
  // all-zero class metrics and touches nothing. Individual tests override.
  listInstallationReposMock.mockResolvedValue([]);
  listWorkflowRunsMock.mockResolvedValue({ runs: [], hasNextPage: false });
  listWorkflowRunJobsMock.mockResolvedValue({ jobs: [], hasNextPage: false });
  // Default: DLQ is empty (ReceiveMessage returns no messages).
  sqsMock.on(ReceiveMessageCommand).resolves({ Messages: [] });
  sqsMock.on(SendMessageCommand).resolves({});
  sqsMock.on(DeleteMessageCommand).resolves({});

  mvmMock.on(ListMicrovmsCommand).resolves({ items: [] });
  mvmMock.on(GetMicrovmCommand).rejects(
    Object.assign(new Error('no such microvm'), {
      name: 'ResourceNotFoundException',
    }),
  );
  mvmMock.on(TerminateMicrovmCommand).resolves({});
  mvmMock.on(ListMicrovmImageVersionsCommand).resolves({ items: [] });
  mvmMock.on(DeleteMicrovmImageVersionCommand).resolves({
    imageIdentifier: IMAGE_ARN_DEFAULT,
    imageVersion: '1',
    state: 'DELETING',
  });

  ddbMock.on(ScanCommand).resolves({ Items: [] });
  ddbMock.on(PutItemCommand).resolves({});
  ddbMock.on(DeleteItemCommand).resolves({});
  ddbMock.on(UpdateItemCommand).resolves({});

  jest.useFakeTimers();
  jest.setSystemTime(NOW_MS);
});

describe('zombie rows (TTL-resurrection) and update conditioning', () => {
  it('LIVE-HIT REGRESSION (bench 2026-07-22): a {runnerName, suspectSince}-only row — no microvmId, no expiresAt — must NOT abort the sweep; it is deleted (self-heal) and GetMicrovm is never called with undefined', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([
      // The zombie: what an unconditional SET suspectSince racing DynamoDB's
      // TTL delete leaves behind. Exactly the row observed live.
      {
        runnerName: 'microvm-runner-23b84a55-0112f361',
        suspectSince: isoMinusSeconds(3600),
      } as RowFixture,
      normalRow(),
    ]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 42, name: 'microvm-runner-x-abc12345', busy: true }),
    ]);

    await handler(); // must complete — before the fix this threw

    // Never dereferenced the missing id.
    for (const c of mvmMock.commandCalls(GetMicrovmCommand)) {
      expect(c.args[0].input.microvmIdentifier).toBeDefined();
    }
    // Self-heal: the zombie is deleted; the healthy row is not.
    const deleted = ddbMock
      .commandCalls(DeleteItemCommand)
      .map((c) => c.args[0].input.Key?.runnerName?.S);
    expect(deleted).toContain('microvm-runner-23b84a55-0112f361');
    expect(deleted).not.toContain(normalRow().runnerName);
  });

  it('every janitor UpdateItem is conditioned on attribute_exists(runnerName) — the TTL-race resurrection path is closed', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([normalRow()]);
    // Absent from GitHub -> first observation triggers setSuspect (an update).
    listRunnersMock.mockResolvedValue([]);

    await handler();

    const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
    expect(updateCalls.length).toBeGreaterThan(0);
    for (const c of updateCalls) {
      expect(c.args[0].input.ConditionExpression).toBe(
        'attribute_exists(runnerName)',
      );
    }
  });

  it('a ConditionalCheckFailedException on setSuspect (row TTLd mid-sweep) is a silent no-op — the sweep completes', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([normalRow()]);
    listRunnersMock.mockResolvedValue([]);
    const err = Object.assign(new Error('conditional check failed'), {
      name: 'ConditionalCheckFailedException',
    });
    ddbMock.on(UpdateItemCommand).rejects(err);

    await expect(handler()).resolves.not.toThrow();
  });
});

describe('sweep robustness: phase isolation + guaranteed metric emission (H1)', () => {
  // Parse the EMF metrics line emitted by emitMetrics from a console.log spy.
  function emittedMetrics(
    logSpy: ReturnType<typeof jest.spyOn>,
  ): Record<string, number> {
    const line = logSpy.mock.calls
      .map((c: unknown[]) => c[0] as string)
      .reverse()
      .find(
        (l: string) =>
          typeof l === 'string' &&
          l.includes('"_aws"') &&
          l.includes('"errors"'),
      );
    expect(line).toBeDefined();
    return JSON.parse(line as string) as Record<string, number>;
  }

  it('a transient throw in the reconcile PHASE (listRunnerSetVms 5xx) does NOT abort the sweep AND still emits metrics with errors>=1', async () => {
    // Non-throttle error → listRunnerSetVms rethrows immediately (no retry
    // sleep) → reconcileTable throws → phase guard catches.
    mvmMock
      .on(ListMicrovmsCommand)
      .rejects(Object.assign(new Error('internal error'), { name: 'Error' }));
    setTableRows([normalRow()]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(handler()).resolves.not.toThrow();

    // The whole point: emitMetrics ran despite the phase fault, and the
    // errors signal reached CloudWatch instead of going dark.
    const m = emittedMetrics(logSpy);
    expect(m.errors).toBeGreaterThanOrEqual(1);
    jest.restoreAllMocks();
  });

  it('a per-VM getMicrovm transient throw in buildVmMap leaves that row ALONE (no terminate) and counts an error, sweep completes', async () => {
    setRunnerSetVms([]); // image-scoped list empty → buildVmMap resolves rows via getMicrovm
    setTableRows([normalRow()]); // microvmId 'mvm-1'
    // Non-RNF, non-throttle error for the row's VM → buildVmMap catches →
    // id ABSENT from map (distinct from present-undefined "gone") → the
    // consumer skips the row entirely rather than treating it as gone.
    mvmMock
      .on(GetMicrovmCommand)
      .rejects(Object.assign(new Error('5xx'), { name: 'Error' }));
    listRunnersMock.mockResolvedValue([]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(handler()).resolves.not.toThrow();

    // Unknown state ⇒ no destructive action against the row.
    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    expect(mvmMock.commandCalls(GetMicrovmCommand).length).toBeGreaterThan(0);
    const m = emittedMetrics(logSpy);
    expect(m.errors).toBeGreaterThanOrEqual(1);
    jest.restoreAllMocks();
  });
});

describe('rule 1: absent from GitHub listRunners', () => {
  it('the sweep scan sends NO ConsistentRead and NO ExclusiveStartKey key at all (omit-when-unset — keys must be genuinely absent, not present-with-undefined)', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([normalRow()]);
    listRunnersMock.mockResolvedValue([]);

    await handler();

    // The regular sweep scan is eventually-consistent (no ConsistentRead)
    // and single-page here (no ExclusiveStartKey). Assert key ABSENCE:
    // `input.ConsistentRead === undefined` would also pass for an explicit
    // `ConsistentRead: undefined`, which is a different wire shape — the
    // idlePolicy incident (required-keyed member serialized undefined as
    // JSON null → ValidationException) is why the convention is pinned.
    const sweepScan = ddbMock.commandCalls(ScanCommand)[0].args[0].input;
    expect(sweepScan).not.toHaveProperty('ConsistentRead');
    expect(sweepScan).not.toHaveProperty('ExclusiveStartKey');
  });

  it('first observation sets suspectSince without deregistering or terminating', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([normalRow()]);
    // Both the per-invocation cached list and the fresh re-list come back
    // without this runner.
    listRunnersMock.mockResolvedValue([]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    expect(deleteRunnerMock).not.toHaveBeenCalled();
    const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].args[0].input.UpdateExpression).toBe(
      'SET suspectSince = :s',
    );
    expect(
      updateCalls[0].args[0].input.ExpressionAttributeValues?.[':s'].S,
    ).toBe(NOW_ISO);
  });

  it('second strike lands on the next sweep even when the scheduler fires it fractionally early', async () => {
    // EventBridge does not fire a 5-minute rule at exactly 300000 ms. Measured
    // over 26 consecutive sweeps on the bench account, 17 gaps came in SHORT
    // by 60-110 ms. Comparing elapsed time against the exact interval
    // therefore failed on the very next sweep about two times in three, and
    // the strike waited another whole interval — silently adding 300s to
    // every idle reap. The question being asked is "was this written on an
    // earlier sweep?", so a sweep that arrives 100 ms early still counts.
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([
      normalRow({
        suspectSince: isoMinusSeconds(INTERVAL_SECONDS - 0.1),
        runnerId: 555,
      }),
    ]);
    listRunnersMock.mockResolvedValue([]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(1);
    expect(deleteRunnerMock).toHaveBeenCalled();
  });

  it('a strike written during THIS sweep is not acted on', async () => {
    // The tolerance must not be so wide that a suspect set moments ago is
    // treated as a previous sweep's — that would collapse the two-strike
    // rule into one and reap on a single bad reading.
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([
      normalRow({ suspectSince: isoMinusSeconds(1), runnerId: 555 }),
    ]);
    listRunnersMock.mockResolvedValue([]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    expect(deleteRunnerMock).not.toHaveBeenCalled();
  });

  it('second strike (suspectSince older than one interval, still absent) deregisters, terminates, and deletes the row', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([
      normalRow({
        suspectSince: isoMinusSeconds(INTERVAL_SECONDS + 1),
        runnerId: 555,
      }),
    ]);
    listRunnersMock.mockResolvedValue([]);
    getRunnerMock.mockResolvedValue(undefined);

    await handler();

    expect(deleteRunnerMock).toHaveBeenCalledWith({ org: 'acme' }, 555);
    const termCalls = mvmMock.commandCalls(TerminateMicrovmCommand);
    expect(termCalls).toHaveLength(1);
    expect(termCalls[0].args[0].input.microvmIdentifier).toBe('mvm-1');
    const delCalls = ddbMock.commandCalls(DeleteItemCommand);
    expect(delCalls).toHaveLength(1);
    expect(delCalls[0].args[0].input.Key?.runnerName?.S).toBe(
      'microvm-runner-x-abc12345',
    );
  });

  it('second strike with no cached runnerId still terminates (nothing to deregister by id)', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([
      normalRow({ suspectSince: isoMinusSeconds(INTERVAL_SECONDS + 1) }),
    ]);
    listRunnersMock.mockResolvedValue([]);

    await handler();

    expect(deleteRunnerMock).not.toHaveBeenCalled();
    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(1);
  });

  it('suspectSince younger than one interval takes no action (waiting for next sweep)', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([
      normalRow({ suspectSince: isoMinusSeconds(INTERVAL_SECONDS - 30) }),
    ]);
    listRunnersMock.mockResolvedValue([]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(DeleteItemCommand)).toHaveLength(0);
  });
});

describe('rule 3: the stale-list race (the #4391 case)', () => {
  it('busy runner absent from the cached list but present (busy) on a fresh getRunner-by-name re-list is cleared, never touched', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([normalRow({ suspectSince: isoMinusSeconds(10) })]);
    // Cached per-invocation list: absent. Fresh re-list: present + busy.
    listRunnersMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        githubRunner({ id: 42, name: 'microvm-runner-x-abc12345', busy: true }),
      ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    expect(deleteRunnerMock).not.toHaveBeenCalled();
    const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
    const removeCall = updateCalls.find(
      (c) => c.args[0].input.UpdateExpression === 'REMOVE suspectSince',
    );
    expect(removeCall).toBeDefined();
  });

  it('runner present and busy=true on the cached list is always cleared and never touched, regardless of suspectSince', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([normalRow({ suspectSince: isoMinusSeconds(10) })]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 42, name: 'microvm-runner-x-abc12345', busy: true }),
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
    const removeCall = updateCalls.find(
      (c) => c.args[0].input.UpdateExpression === 'REMOVE suspectSince',
    );
    expect(removeCall).toBeDefined();
  });

  it('busy runner with no suspectSince takes no suspect-clearing action (nothing to clear)', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([normalRow()]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 42, name: 'microvm-runner-x-abc12345', busy: true }),
    ]);

    await handler();

    const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
    const removeCall = updateCalls.find(
      (c) => c.args[0].input.UpdateExpression === 'REMOVE suspectSince',
    );
    expect(removeCall).toBeUndefined();
    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
  });

  it('rule 2 second-strike kill aborts and clears when the immediate fresh read shows busy=true', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1', ageSeconds: GRACE_SECONDS + 100 }]);
    setTableRows([
      normalRow({
        suspectSince: isoMinusSeconds(INTERVAL_SECONDS + 1),
        runnerId: 42,
      }),
    ]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 42, name: 'microvm-runner-x-abc12345', busy: false }),
    ]);
    // Fresh getRunner-by-id right before the kill decision: now busy.
    getRunnerMock.mockResolvedValue(
      githubRunner({ id: 42, name: 'microvm-runner-x-abc12345', busy: true }),
    );

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    expect(deleteRunnerMock).not.toHaveBeenCalled();
    const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
    const removeCall = updateCalls.find(
      (c) => c.args[0].input.UpdateExpression === 'REMOVE suspectSince',
    );
    expect(removeCall).toBeDefined();
  });

  it('cached runnerId 404s on getRunner, but a fresh name-based re-list shows the runner busy: cleared, not killed', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1', ageSeconds: GRACE_SECONDS + 1000 }]);
    setTableRows([
      normalRow({
        suspectSince: isoMinusSeconds(INTERVAL_SECONDS + 1),
        runnerId: 42,
      }),
    ]);
    listRunnersMock
      .mockResolvedValueOnce([
        githubRunner({
          id: 42,
          name: 'microvm-runner-x-abc12345',
          busy: false,
        }),
      ]) // per-invocation cached list
      .mockResolvedValueOnce([
        githubRunner({ id: 99, name: 'microvm-runner-x-abc12345', busy: true }),
      ]); // fresh name-based re-list fallback after the cached id 404s
    getRunnerMock.mockResolvedValue(undefined); // cached id 404s

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    expect(deleteRunnerMock).not.toHaveBeenCalled();
    const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
    const removeCall = updateCalls.find(
      (c) => c.args[0].input.UpdateExpression === 'REMOVE suspectSince',
    );
    expect(removeCall).toBeDefined();
    expect(listRunnersMock).toHaveBeenCalledTimes(2);
  });
});

describe('rule 2: registered, online, idle past grace — two-strike stuck-runner reap', () => {
  it('first observation (VM age > GRACE_SECONDS, online, idle) sets suspectSince', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1', ageSeconds: GRACE_SECONDS + 1 }]);
    setTableRows([normalRow()]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 42, name: 'microvm-runner-x-abc12345', busy: false }),
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
    const setCall = updateCalls.find(
      (c) => c.args[0].input.UpdateExpression === 'SET suspectSince = :s',
    );
    expect(setCall).toBeDefined();
  });

  it('VM age within grace takes no rule-2 action even when online and idle', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1', ageSeconds: GRACE_SECONDS - 100 }]);
    setTableRows([normalRow()]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 42, name: 'microvm-runner-x-abc12345', busy: false }),
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    // Opportunistic runnerId caching may still fire an UpdateItem, but never
    // a suspectSince strike.
    const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
    const setSuspectCall = updateCalls.find(
      (c) => c.args[0].input.UpdateExpression === 'SET suspectSince = :s',
    );
    expect(setSuspectCall).toBeUndefined();
  });

  it('second strike (suspectSince older than one interval, still online+idle on fresh read) deletes the runner, terminates, and deletes the row', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1', ageSeconds: GRACE_SECONDS + 1000 }]);
    setTableRows([
      normalRow({
        suspectSince: isoMinusSeconds(INTERVAL_SECONDS + 1),
        runnerId: 42,
      }),
    ]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 42, name: 'microvm-runner-x-abc12345', busy: false }),
    ]);
    getRunnerMock.mockResolvedValue(
      githubRunner({ id: 42, name: 'microvm-runner-x-abc12345', busy: false }),
    );

    await handler();

    expect(deleteRunnerMock).toHaveBeenCalledWith({ org: 'acme' }, 42);
    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(DeleteItemCommand)).toHaveLength(1);
  });

  it('OFFLINE zombie (crash-after-register: runner offline, VM still RUNNING) is reaped on the second strike', async () => {
    // A runner that registered then had its process die shows status
    // 'offline' while the VM keeps running (agent alive). Before the fix this
    // matched no reap rule and held a quota slot indefinitely.
    setRunnerSetVms([{ microvmId: 'mvm-1', ageSeconds: GRACE_SECONDS + 1000 }]);
    setTableRows([
      normalRow({
        suspectSince: isoMinusSeconds(INTERVAL_SECONDS + 1),
        runnerId: 42,
      }),
    ]);
    listRunnersMock.mockResolvedValue([
      githubRunner({
        id: 42,
        name: 'microvm-runner-x-abc12345',
        busy: false,
        status: 'offline',
      }),
    ]);
    getRunnerMock.mockResolvedValue(
      githubRunner({
        id: 42,
        name: 'microvm-runner-x-abc12345',
        busy: false,
        status: 'offline',
      }),
    );

    await handler();

    expect(deleteRunnerMock).toHaveBeenCalledWith({ org: 'acme' }, 42);
    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(DeleteItemCommand)).toHaveLength(1);
  });

  it('OFFLINE runner on FIRST observation only sets suspectSince (two-strike protects a transient reconnect)', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1', ageSeconds: GRACE_SECONDS + 1000 }]);
    setTableRows([normalRow({ runnerId: 42 })]); // no suspectSince yet
    listRunnersMock.mockResolvedValue([
      githubRunner({
        id: 42,
        name: 'microvm-runner-x-abc12345',
        busy: false,
        status: 'offline',
      }),
    ]);

    await handler();

    // First strike: suspect set, nothing killed.
    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    expect(deleteRunnerMock).not.toHaveBeenCalled();
    const updates = ddbMock.commandCalls(UpdateItemCommand);
    const setSuspect = updates.find((c) =>
      c.args[0].input.UpdateExpression?.includes('SET suspectSince'),
    );
    expect(setSuspect).toBeDefined();
  });
});

describe('rule 4: VM lifetime backstop', () => {
  it('terminates a VM past the lifetime cap without any GitHub call, and logs a structured lifetimeKill', async () => {
    setRunnerSetVms([
      { microvmId: 'mvm-1', ageSeconds: LIFETIME_CAP_SECONDS + 1 },
    ]);
    setTableRows([
      normalRow({ launchedAt: isoMinusSeconds(LIFETIME_CAP_SECONDS + 1) }),
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(1);
    expect(listRunnersMock).not.toHaveBeenCalled();
    expect(getRunnerMock).not.toHaveBeenCalled();
    expect(deleteRunnerMock).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(DeleteItemCommand)).toHaveLength(1);

    const lifetimeLog = logSpy.mock.calls
      .map((c) => c[0] as string)
      .find((line) => line.includes('lifetimeKill'));
    expect(lifetimeLog).toBeDefined();
    const parsed = JSON.parse(lifetimeLog as string) as Record<string, unknown>;
    expect(parsed.msg).toBe('janitor: lifetimeKill');
    expect(parsed.microvmId).toBe('mvm-1');
    logSpy.mockRestore();
  });

  it('does not fire below the lifetime cap', async () => {
    setRunnerSetVms([
      { microvmId: 'mvm-1', ageSeconds: LIFETIME_CAP_SECONDS - 1 },
    ]);
    setTableRows([normalRow()]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 1, name: 'microvm-runner-x-abc12345', busy: true }),
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
  });

  it('measures a warm VM from when it was claimed for its job, not from when the pool launched it', async () => {
    // Seen live 2026-10-28 (#84): a warm VM launched into the pool two hours
    // earlier was killed 90 s into its job, because its age counted pool time.
    setRunnerSetVms([
      { microvmId: 'mvm-1', ageSeconds: LIFETIME_CAP_SECONDS * 2 },
    ]);
    setTableRows([normalRow({ launchedAt: isoMinusSeconds(90) })]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 1, name: 'microvm-runner-x-abc12345', busy: true }),
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
  });

  it('measures a just-claimed warm VM from its warm claim before the mapping row is written', async () => {
    // Between resume and commitLaunch a claimed warm VM is RUNNING with only
    // its warmvm# claim row; measuring from pool launch killed it (#84).
    setRunnerSetVms([
      { microvmId: 'mvm-warm', ageSeconds: LIFETIME_CAP_SECONDS * 2 },
    ]);
    setTableRows([
      {
        runnerName: 'warmvm#mvm-warm',
        claimedAt: isoMinusSeconds(30),
        expiresAt: Math.floor(NOW_MS / 1000) + 300,
      } as unknown as RowFixture,
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
  });

  it('measures a claimed warm VM from its claim even while a leftover orphan row is reconciled', async () => {
    setRunnerSetVms([
      { microvmId: 'mvm-1', ageSeconds: LIFETIME_CAP_SECONDS * 2 },
    ]);
    setTableRows([
      normalRow({ launchedAt: isoMinusSeconds(300) }),
      orphanRow('mvm-1', isoMinusSeconds(INTERVAL_SECONDS + 30)),
    ]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 1, name: 'microvm-runner-x-abc12345', busy: true }),
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
  });

  it('still kills a warm VM whose job has run past the cap since it was claimed', async () => {
    setRunnerSetVms([
      { microvmId: 'mvm-1', ageSeconds: LIFETIME_CAP_SECONDS * 2 },
    ]);
    setTableRows([
      normalRow({ launchedAt: isoMinusSeconds(LIFETIME_CAP_SECONDS + 1) }),
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(1);
  });
});

describe('rule 5: stale table row hygiene', () => {
  it('deletes a row whose VM is confirmed gone (GetMicrovm NotFound) once its own expiresAt has passed', async () => {
    setRunnerSetVms([]); // not discoverable via image ARNs
    setTableRows([
      normalRow({
        microvmId: 'mvm-gone',
        expiresAt: Math.floor(NOW_MS / 1000) - 10,
      }),
    ]);
    // default GetMicrovmCommand mock rejects NotFound

    await handler();

    expect(ddbMock.commandCalls(DeleteItemCommand)).toHaveLength(1);
    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
  });

  it('leaves a row whose VM is confirmed gone alone until its own expiresAt passes', async () => {
    setRunnerSetVms([]);
    setTableRows([
      normalRow({
        microvmId: 'mvm-gone',
        expiresAt: Math.floor(NOW_MS / 1000) + 999_999,
      }),
    ]);

    await handler();

    expect(ddbMock.commandCalls(DeleteItemCommand)).toHaveLength(0);
  });

  it('closes the image-rotation gap: a row-referenced VM not in the current image-ARN sweep is still discovered via GetMicrovm and reconciled normally', async () => {
    setRunnerSetVms([]); // rotated-out image ARN, invisible to listRunnerSetVms(currentArns)
    setTableRows([normalRow({ microvmId: 'mvm-old-image' })]);
    mvmMock.on(GetMicrovmCommand).resolves({
      microvmId: 'mvm-old-image',
      state: 'RUNNING',
      endpoint: 'https://example.invalid',
      imageArn: 'arn:aws:lambda:us-east-1:1:microvm-image:old-rotated-out',
      imageVersion: '1',
      maximumDurationInSeconds: 3900,
      startedAt: new Date(NOW_MS - 60_000),
    });
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 9, name: 'microvm-runner-x-abc12345', busy: true }),
    ]);

    await handler();

    // Reconciled as a normal busy runner: never touched.
    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
  });
});

describe('rule 6: orphan VM (no table row) lifecycle', () => {
  it('first observation synthesizes an orphan row and takes no kill action', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-orphan' }]);
    setTableRows([]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    const putCalls = ddbMock.commandCalls(PutItemCommand);
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0].args[0].input.Item?.runnerName?.S).toBe(
      'orphan-vm-mvm-orphan',
    );
    expect(putCalls[0].args[0].input.Item?.orphanSince?.S).toBe(NOW_ISO);
  });

  it('second observation within one interval takes no action', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-orphan' }]);
    setTableRows([
      orphanRow('mvm-orphan', isoMinusSeconds(INTERVAL_SECONDS - 30)),
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(DeleteItemCommand)).toHaveLength(0);
  });

  it('second observation past one interval terminates the VM and deletes the orphan row, without any GitHub call', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-orphan' }]);
    setTableRows([
      orphanRow('mvm-orphan', isoMinusSeconds(INTERVAL_SECONDS + 1)),
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(1);
    expect(listRunnersMock).not.toHaveBeenCalled();
    expect(getRunnerMock).not.toHaveBeenCalled();
    const delCalls = ddbMock.commandCalls(DeleteItemCommand);
    expect(delCalls).toHaveLength(1);
    expect(delCalls[0].args[0].input.Key?.runnerName?.S).toBe(
      'orphan-vm-mvm-orphan',
    );
  });

  it('logs every VM it reaps', async () => {
    // Three of the janitor's four terminate paths logged NOTHING, recording a
    // kill only in an EMF counter that reports nothing unless `emitMetrics` is
    // on. On a plane with metrics off that makes a reap completely invisible:
    // in the 2026-08-01 incident (muster thread 146) the janitor produced not
    // one log line across 90 minutes while VMs came and went underneath it.
    // Terminating a VM is the most consequential thing this handler does; it
    // must always say so.
    setRunnerSetVms([{ microvmId: 'mvm-orphan' }]);
    setTableRows([
      orphanRow('mvm-orphan', isoMinusSeconds(INTERVAL_SECONDS + 1)),
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    const line = logSpy.mock.calls
      .map(([first]) => (typeof first === 'string' ? first : ''))
      .find((l) => l.includes('janitor: reaped'));
    expect(line).toBeDefined();
    const parsed = JSON.parse(line as string);
    expect(parsed.microvmId).toBe('mvm-orphan');
    expect(parsed.rule).toBe('orphan');
    logSpy.mockRestore();
  });

  it('pre-kill freshness: an interval-old orphan row whose sweep-start scan snapshot showed no competing row, but a FRESH pre-kill consistent scan now reveals a legit row for the same microvmId — no terminate, orphan row deleted', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-shared' }]);
    // Sweep-start scan snapshot: only the interval-old orphan row (no legit
    // row yet) — hasCompetingLegitRow is false from THIS scan's point of
    // view. A second, later ScanCommand call (the pre-kill fresh read) sees
    // a legit row that "landed" in between.
    ddbMock
      .on(ScanCommand)
      .resolvesOnce({
        Items: [
          marshall(
            orphanRow('mvm-shared', isoMinusSeconds(INTERVAL_SECONDS + 1)),
          ),
        ],
      })
      .resolves({
        Items: [
          marshall(
            orphanRow('mvm-shared', isoMinusSeconds(INTERVAL_SECONDS + 1)),
          ),
          marshall(
            normalRow({
              runnerName: 'microvm-runner-x-legit002',
              microvmId: 'mvm-shared',
            }),
          ),
        ],
      });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    const delCalls = ddbMock.commandCalls(DeleteItemCommand);
    const deletedNames = delCalls.map(
      (c) => c.args[0].input.Key?.runnerName?.S,
    );
    expect(deletedNames).toContain('orphan-vm-mvm-shared');

    // The pre-kill scan used ConsistentRead: true.
    const scanCalls = ddbMock.commandCalls(ScanCommand);
    expect(scanCalls.some((c) => c.args[0].input.ConsistentRead === true)).toBe(
      true,
    );

    const abortLog = logSpy.mock.calls
      .map((c) => c[0] as string)
      .find((line) => line.includes('orphan kill aborted'));
    expect(abortLog).toBeDefined();
    logSpy.mockRestore();
  });

  it('orphan race: an interval-old orphan row and a later-landed legit row for the SAME microvmId — no terminate, orphan row deleted as hygiene, legit row reconciled normally', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-shared' }]);
    setTableRows([
      orphanRow('mvm-shared', isoMinusSeconds(INTERVAL_SECONDS + 1)),
      normalRow({
        runnerName: 'microvm-runner-x-legit001',
        microvmId: 'mvm-shared',
      }),
    ]);
    // Legit row's runner is busy — normal reconciliation must never touch it.
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 7, name: 'microvm-runner-x-legit001', busy: true }),
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);

    const delCalls = ddbMock.commandCalls(DeleteItemCommand);
    const deletedNames = delCalls.map(
      (c) => c.args[0].input.Key?.runnerName?.S,
    );
    expect(deletedNames).toContain('orphan-vm-mvm-shared');
    expect(deletedNames).not.toContain('microvm-runner-x-legit001');

    // Legit row's own reconciliation ran (busy -> opportunistic runnerId
    // caching), proving rule 6's race guard deferred to it rather than
    // short-circuiting on stale orphan strike memory.
    const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
    const cacheIdCall = updateCalls.find(
      (c) =>
        c.args[0].input.UpdateExpression === 'SET runnerId = :id' &&
        c.args[0].input.Key?.runnerName?.S === 'microvm-runner-x-legit001',
    );
    expect(cacheIdCall).toBeDefined();
    expect(listRunnersMock).toHaveBeenCalled();
  });
});

describe('warm pool: SUSPENDED VM with no table row is never reaped (invariant)', () => {
  it('a SUSPENDED pool VM with no runner-table row is left completely alone', async () => {
    // A pre-warmed pool VM: SUSPENDED, no launcher-created row, no orphan
    // row — it is not a registered runner yet and must never be reaped by
    // the janitor (that would destroy the pool). Rule 6's "first
    // observation" path only fires for `state === 'RUNNING'`, so a
    // SUSPENDED VM with no row should receive no action whatsoever: no
    // terminate, no orphan-row synthesis, no table writes, no GitHub call.
    setRunnerSetVms([{ microvmId: 'mvm-pool', state: 'SUSPENDED' }]);
    setTableRows([]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(DeleteItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(listRunnersMock).not.toHaveBeenCalled();
    expect(getRunnerMock).not.toHaveBeenCalled();
  });
});

describe('job-claim rows (job#<repo>#<jobId>) are excluded from reconciliation', () => {
  function claimRow(
    overrides: {
      microvmId?: string;
      expiresAt?: number;
    } = {},
  ): RowFixture {
    return {
      runnerName: 'job#acme/widgets#1001',
      microvmId: overrides.microvmId ?? 'pending',
      repo: 'acme/widgets',
      jobId: 1001,
      launchedAt: isoMinusSeconds(60),
      expiresAt: overrides.expiresAt ?? Math.floor(NOW_MS / 1000) + 999_999,
    };
  }

  it('a live (non-expired) claim row is left completely untouched by a sweep', async () => {
    setRunnerSetVms([]);
    setTableRows([claimRow()]);

    await handler();

    expect(ddbMock.commandCalls(DeleteItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    expect(listRunnersMock).not.toHaveBeenCalled();
    expect(getRunnerMock).not.toHaveBeenCalled();
  });

  it('an expired claim row (microvmId still "pending") is deleted as hygiene, never reconciled as an orphan or runner', async () => {
    setRunnerSetVms([]);
    setTableRows([claimRow({ expiresAt: Math.floor(NOW_MS / 1000) - 10 })]);

    await handler();

    const delCalls = ddbMock.commandCalls(DeleteItemCommand);
    expect(delCalls).toHaveLength(1);
    expect(delCalls[0].args[0].input.Key?.runnerName?.S).toBe(
      'job#acme/widgets#1001',
    );
    // Never treated as an orphan VM (no GitHub call, no PutItem synthesizing
    // an orphan row for 'pending') or a normal runner mapping row.
    expect(listRunnersMock).not.toHaveBeenCalled();
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
  });

  it("a claim row sharing a sweep with a normal running-VM row does not interfere with that row's own reconciliation", async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([claimRow(), normalRow()]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 1, name: 'microvm-runner-x-abc12345', busy: true }),
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    expect(listRunnersMock).toHaveBeenCalled();
  });
});

describe('warm-pool claim rows (warmvm#<microvmId>) are excluded from reconciliation', () => {
  // A warm-VM claim row (see `warm-claim.ts`'s `claimWarmVm`) has NO
  // `microvmId` attribute at all — the id lives only inside the
  // `runnerName` string (`warmvm#<microvmId>`). Built without going through
  // `RowFixture`'s (required) `microvmId` field, matching the real shape
  // `marshall` would produce for this row in production.
  function warmClaimRow(
    microvmId: string,
    overrides: { expiresAt?: number } = {},
  ): RowFixture {
    return {
      runnerName: `warmvm#${microvmId}`,
      expiresAt: overrides.expiresAt ?? Math.floor(NOW_MS / 1000) + 999_999,
    } as unknown as RowFixture;
  }

  it('a warmvm# row sharing a sweep with a normal running-VM row does not abort the sweep, and getMicrovm is never called with an undefined id', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([warmClaimRow('mvm-warm-1'), normalRow()]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 1, name: 'microvm-runner-x-abc12345', busy: true }),
    ]);
    // Mirror the real AWS SDK: a `GetMicrovm` call missing its required
    // `microvmIdentifier` throws a client-side validation error (NOT
    // `ResourceNotFoundException`) — `getMicrovm` only swallows the latter,
    // so `getMicrovm(undefined)` propagates and (pre-fix) aborts the whole
    // sweep via `buildVmMap`'s unguarded `await`.
    mvmMock.on(GetMicrovmCommand).callsFake((input) => {
      if (input.microvmIdentifier === undefined) {
        throw new Error("Missing required key 'microvmIdentifier' in params");
      }
      throw Object.assign(new Error('no such microvm'), {
        name: 'ResourceNotFoundException',
      });
    });

    // Must complete without throwing — pre-fix this rejects because the
    // warmvm# row flows into buildVmMap as getMicrovm(undefined).
    await handler();

    const getCalls = mvmMock.commandCalls(GetMicrovmCommand);
    expect(
      getCalls.some((c) => c.args[0].input.microvmIdentifier === undefined),
    ).toBe(false);

    // The warmvm# row itself is left completely untouched: not terminated,
    // not treated as a runner or orphan, no table writes referencing it.
    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutItemCommand)).toHaveLength(0);
    const deleteCalls = ddbMock.commandCalls(DeleteItemCommand);
    expect(
      deleteCalls.some(
        (c) => c.args[0].input.Key?.runnerName?.S === 'warmvm#mvm-warm-1',
      ),
    ).toBe(false);

    // The normal row's own reconciliation still ran undisturbed.
    expect(listRunnersMock).toHaveBeenCalled();
  });

  it('an expired warmvm# row is left for its own TTL — no active hygiene delete', async () => {
    setRunnerSetVms([]);
    setTableRows([
      warmClaimRow('mvm-warm-2', {
        expiresAt: Math.floor(NOW_MS / 1000) - 10,
      }),
    ]);

    await handler();

    expect(ddbMock.commandCalls(DeleteItemCommand)).toHaveLength(0);
    expect(mvmMock.commandCalls(GetMicrovmCommand)).toHaveLength(0);
  });
});

describe('kill-ordering: no TerminateMicrovm without a preceding same-invocation fresh getRunner (except rules 4 and 6)', () => {
  it('rule 1 second-strike kill: the fresh re-list happens before TerminateMicrovm', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([
      normalRow({ suspectSince: isoMinusSeconds(INTERVAL_SECONDS + 1) }),
    ]);
    const callLog: string[] = [];
    listRunnersMock.mockImplementation(async () => {
      callLog.push('listRunners');
      return [];
    });
    mvmMock.on(TerminateMicrovmCommand).callsFake(() => {
      callLog.push('terminateMicrovm');
      return {};
    });

    await handler();

    expect(callLog.indexOf('terminateMicrovm')).toBeGreaterThan(-1);
    expect(callLog.indexOf('listRunners')).toBeGreaterThan(-1);
    expect(callLog.indexOf('listRunners')).toBeLessThan(
      callLog.indexOf('terminateMicrovm'),
    );
  });

  it('rule 2 second-strike kill: the fresh getRunner-by-id happens before TerminateMicrovm', async () => {
    setRunnerSetVms([{ microvmId: 'mvm-1', ageSeconds: GRACE_SECONDS + 1000 }]);
    setTableRows([
      normalRow({
        suspectSince: isoMinusSeconds(INTERVAL_SECONDS + 1),
        runnerId: 42,
      }),
    ]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 42, name: 'microvm-runner-x-abc12345', busy: false }),
    ]);
    const callLog: string[] = [];
    getRunnerMock.mockImplementation(async () => {
      callLog.push('getRunner');
      return githubRunner({
        id: 42,
        name: 'microvm-runner-x-abc12345',
        busy: false,
      });
    });
    mvmMock.on(TerminateMicrovmCommand).callsFake(() => {
      callLog.push('terminateMicrovm');
      return {};
    });

    await handler();

    expect(callLog).toEqual(['getRunner', 'terminateMicrovm']);
  });

  it('rule 4 (lifetime) and rule 6 (orphan) terminate without any getRunner/listRunners call, gated purely by their age thresholds', async () => {
    setRunnerSetVms([
      { microvmId: 'mvm-lifetime', ageSeconds: LIFETIME_CAP_SECONDS + 1 },
      { microvmId: 'mvm-orphan' },
    ]);
    setTableRows([
      normalRow({
        microvmId: 'mvm-lifetime',
        launchedAt: isoMinusSeconds(LIFETIME_CAP_SECONDS + 1),
      }),
      orphanRow('mvm-orphan', isoMinusSeconds(INTERVAL_SECONDS + 1)),
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(2);
    expect(listRunnersMock).not.toHaveBeenCalled();
    expect(getRunnerMock).not.toHaveBeenCalled();

    // Below their thresholds, neither fires.
    ddbMock.reset();
    mvmMock.reset();
    mvmMock.on(ListMicrovmsCommand).resolves({
      items: [
        {
          microvmId: 'mvm-lifetime',
          state: 'RUNNING',
          imageArn: IMAGE_ARN_DEFAULT,
          imageVersion: '1',
          startedAt: new Date(NOW_MS - (LIFETIME_CAP_SECONDS - 1) * 1000),
        },
        {
          microvmId: 'mvm-orphan',
          state: 'RUNNING',
          imageArn: IMAGE_ARN_DEFAULT,
          imageVersion: '1',
          startedAt: new Date(NOW_MS - 60_000),
        },
      ],
    });
    mvmMock.on(TerminateMicrovmCommand).resolves({});
    mvmMock
      .on(GetMicrovmCommand)
      .rejects(
        Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' }),
      );
    mvmMock.on(ListMicrovmImageVersionsCommand).resolves({ items: [] });
    ddbMock.on(ScanCommand).resolves({
      Items: [
        marshall(
          normalRow({
            microvmId: 'mvm-lifetime',
            launchedAt: isoMinusSeconds(LIFETIME_CAP_SECONDS + 1),
          }),
        ),
        marshall(
          orphanRow('mvm-orphan', isoMinusSeconds(INTERVAL_SECONDS - 30)),
        ),
      ],
    });
    ddbMock.on(PutItemCommand).resolves({});
    ddbMock.on(DeleteItemCommand).resolves({});
    ddbMock.on(UpdateItemCommand).resolves({});
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 1, name: 'microvm-runner-x-abc12345', busy: true }),
    ]);

    await handler();

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
  });
});

describe('repos scope fan-out', () => {
  it('resolves the GitHub target from the row.repo, not a fixed scope-level target', async () => {
    setEnv({
      SCOPE_JSON: JSON.stringify({
        kind: 'repos',
        repos: ['acme/widgets', 'acme/other'],
      }),
    });
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([normalRow({ repo: 'acme/other' })]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 1, name: 'microvm-runner-x-abc12345', busy: true }),
    ]);

    await handler();

    expect(listRunnersMock).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'other',
    });
  });
});

describe('orgs scope fan-out', () => {
  it('reconciles runners in every listed org, each against its own org target', async () => {
    setEnv({
      SCOPE_JSON: JSON.stringify({ kind: 'orgs', orgs: ['acme', 'Globex'] }),
    });
    setRunnerSetVms([{ microvmId: 'mvm-1' }, { microvmId: 'mvm-2' }]);
    setTableRows([
      normalRow({
        runnerName: 'microvm-runner-x-aaaa1111',
        microvmId: 'mvm-1',
        repo: 'acme/widgets',
      }),
      normalRow({
        runnerName: 'microvm-runner-x-bbbb2222',
        microvmId: 'mvm-2',
        repo: 'globex/gadgets',
      }),
    ]);
    listRunnersMock.mockImplementation(async (target) =>
      'org' in target && target.org === 'acme'
        ? [
            githubRunner({
              id: 1,
              name: 'microvm-runner-x-aaaa1111',
              busy: true,
            }),
          ]
        : [
            githubRunner({
              id: 2,
              name: 'microvm-runner-x-bbbb2222',
              busy: true,
            }),
          ],
    );

    await handler();

    expect(listRunnersMock).toHaveBeenCalledWith({ org: 'acme' });
    expect(listRunnersMock).toHaveBeenCalledWith({ org: 'Globex' });
    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
  });
});

describe('orgs scope with repos fan-out', () => {
  it('reconciles an org runner against its org and a listed-repo runner against its repo', async () => {
    setEnv({
      SCOPE_JSON: JSON.stringify({
        kind: 'orgs',
        orgs: ['acme'],
        repos: ['my-user/my-user-repo'],
      }),
    });
    setRunnerSetVms([{ microvmId: 'mvm-1' }, { microvmId: 'mvm-2' }]);
    setTableRows([
      normalRow({
        runnerName: 'microvm-runner-x-aaaa1111',
        microvmId: 'mvm-1',
        repo: 'acme/widgets',
      }),
      normalRow({
        runnerName: 'microvm-runner-x-bbbb2222',
        microvmId: 'mvm-2',
        repo: 'my-user/my-user-repo',
      }),
    ]);
    listRunnersMock.mockImplementation(async (target) =>
      'org' in target
        ? [
            githubRunner({
              id: 1,
              name: 'microvm-runner-x-aaaa1111',
              busy: true,
            }),
          ]
        : [
            githubRunner({
              id: 2,
              name: 'microvm-runner-x-bbbb2222',
              busy: true,
            }),
          ],
    );

    await handler();

    expect(listRunnersMock).toHaveBeenCalledWith({ org: 'acme' });
    expect(listRunnersMock).toHaveBeenCalledWith({
      owner: 'my-user',
      repo: 'my-user-repo',
    });
    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
  });
});

describe('image version pruning', () => {
  const IMAGE_ARN_LARGE =
    'arn:aws:lambda:us-east-1:1:microvm-image:large-image';

  /** An `ACTIVE` version, `n` seconds old: every real MicroVM image version is `ACTIVE`. */
  function activeVersion(
    imageVersion: string,
    ageSeconds: number,
    imageArn = IMAGE_ARN_DEFAULT,
  ) {
    return {
      baseImageArn: 'arn:aws:lambda:us-east-1:1:microvm-image:base',
      buildRoleArn: 'arn:aws:iam::1:role/build',
      codeArtifact: { uri: 's3://bucket/key' },
      imageArn,
      imageVersion,
      state: 'SUCCESSFUL' as const,
      status: 'ACTIVE' as const,
      createdAt: new Date(NOW_MS - ageSeconds * 1000),
    };
  }

  /** `v1` (oldest) .. `v<n>` (newest), all `ACTIVE`. */
  function activeVersions(n: number, imageArn = IMAGE_ARN_DEFAULT) {
    return Array.from({ length: n }, (_, i) =>
      activeVersion(`v${i + 1}`, (n - i) * 100, imageArn),
    );
  }

  function setVersions(
    items: ReturnType<typeof activeVersion>[],
    imageArn = IMAGE_ARN_DEFAULT,
  ): void {
    mvmMock
      .on(ListMicrovmImageVersionsCommand, { imageIdentifier: imageArn })
      .resolves({ items });
  }

  /** The VMs `ListMicrovms` returns when filtered to `imageArn` (the account-wide listing stays empty). */
  function setImageVms(
    vms: { microvmId: string; state: string; imageVersion?: string }[],
    imageArn = IMAGE_ARN_DEFAULT,
  ): void {
    mvmMock.on(ListMicrovmsCommand, { imageIdentifier: imageArn }).resolves({
      items: vms.map((v) => ({
        microvmId: v.microvmId,
        state: v.state as never,
        imageArn,
        imageVersion: v.imageVersion,
        startedAt: new Date(NOW_MS - 60_000),
      })),
    });
  }

  function deletedVersions(): { image: string; version: string }[] {
    return mvmMock.commandCalls(DeleteMicrovmImageVersionCommand).map((c) => ({
      image: c.args[0].input.imageIdentifier ?? '',
      version: c.args[0].input.imageVersion ?? '',
    }));
  }

  describe('planImagePrune', () => {
    it('ignores status and returns, oldest first, every version not pinned, not among the newest keep and not on a live VM', () => {
      const versions = [
        { imageVersion: 'v6', createdAt: new Date(NOW_MS - 100_000) },
        { imageVersion: 'v1', createdAt: new Date(NOW_MS - 600_000) },
        { imageVersion: 'v4', createdAt: new Date(NOW_MS - 300_000) },
        { imageVersion: 'v3', createdAt: new Date(NOW_MS - 400_000) },
        { imageVersion: 'v5', createdAt: new Date(NOW_MS - 200_000) },
        { imageVersion: 'v2', createdAt: new Date(NOW_MS - 500_000) },
      ];
      const vms = [
        { state: 'SUSPENDED', imageVersion: 'v2' },
        { state: 'TERMINATED', imageVersion: 'v3' },
      ];

      expect(planImagePrune(versions, vms, ['v1'], 2)).toEqual(['v3', 'v4']);
    });

    it('keeps a version a RUNNING VM is on', () => {
      const versions = [
        { imageVersion: 'v1', createdAt: new Date(NOW_MS - 300_000) },
        { imageVersion: 'v2', createdAt: new Date(NOW_MS - 200_000) },
        { imageVersion: 'v3', createdAt: new Date(NOW_MS - 100_000) },
      ];

      expect(
        planImagePrune(
          versions,
          [{ state: 'RUNNING', imageVersion: 'v1' }],
          [],
          1,
        ),
      ).toEqual(['v2']);
    });
  });

  it('deletes the oldest ACTIVE version past the default of 2 kept, one per sweep', async () => {
    setVersions(activeVersions(4));

    await handler();

    expect(deletedVersions()).toEqual([
      { image: IMAGE_ARN_DEFAULT, version: 'v1' },
    ]);
  });

  it('keeps the pinned, newest and in-use ACTIVE versions, and deletes the oldest of the rest', async () => {
    setEnv({
      KEEP_IMAGE_VERSIONS: '2',
      SIZE_CLASSES_JSON: JSON.stringify({
        microvm: { imageArn: IMAGE_ARN_DEFAULT, imageVersion: 'v1' },
      }),
    });
    setVersions(activeVersions(6));
    setImageVms([
      { microvmId: 'mvm-warm', state: 'SUSPENDED', imageVersion: 'v2' },
      { microvmId: 'mvm-old', state: 'TERMINATED', imageVersion: 'v3' },
    ]);

    await handler();

    expect(deletedVersions()).toEqual([
      { image: IMAGE_ARN_DEFAULT, version: 'v3' },
    ]);
  });

  it('deletes at most one version per image per sweep, across every image', async () => {
    setEnv({
      SIZE_CLASSES_JSON: JSON.stringify({
        microvm: { imageArn: IMAGE_ARN_DEFAULT },
        large: { imageArn: IMAGE_ARN_LARGE },
      }),
    });
    setVersions(activeVersions(6));
    setVersions(activeVersions(5, IMAGE_ARN_LARGE), IMAGE_ARN_LARGE);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(deletedVersions()).toEqual(
      expect.arrayContaining([
        { image: IMAGE_ARN_DEFAULT, version: 'v1' },
        { image: IMAGE_ARN_LARGE, version: 'v1' },
      ]),
    );
    expect(deletedVersions()).toHaveLength(2);
    expect(sweepCounters(logSpy).imageVersionsPruned).toBe(2);

    logSpy.mockRestore();
  });

  it('logs a ConflictException as image-busy without counting it in errors, and still prunes the other image', async () => {
    setEnv({
      SIZE_CLASSES_JSON: JSON.stringify({
        microvm: { imageArn: IMAGE_ARN_DEFAULT },
        large: { imageArn: IMAGE_ARN_LARGE },
      }),
    });
    setVersions(activeVersions(3));
    setVersions(activeVersions(3, IMAGE_ARN_LARGE), IMAGE_ARN_LARGE);
    mvmMock.on(DeleteMicrovmImageVersionCommand).callsFake((input) => {
      if (input.imageIdentifier === IMAGE_ARN_DEFAULT) {
        throw Object.assign(
          new Error('MicroVM Image is already in state: UPDATING'),
          { name: 'ConflictException' },
        );
      }
      return {
        imageIdentifier: input.imageIdentifier,
        imageVersion: input.imageVersion,
        state: 'DELETING',
      };
    });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    const counters = sweepCounters(logSpy);
    expect(counters.errors).toBe(0);
    expect(counters.imageVersionsPruned).toBe(1);
    const busy = logSpy.mock.calls
      .map((c) => {
        try {
          return JSON.parse(String(c[0])) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      })
      .find((l) => l?.scope === 'prune' && l.action === 'image-busy');
    expect(busy).toMatchObject({ imageArn: IMAGE_ARN_DEFAULT, version: 'v1' });

    logSpy.mockRestore();
  });

  it('deletes nothing from an image whose VMs cannot be listed', async () => {
    setVersions(activeVersions(4));
    mvmMock
      .on(ListMicrovmsCommand, { imageIdentifier: IMAGE_ARN_DEFAULT })
      .rejects(new Error('boom: list failed'));
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(deletedVersions()).toEqual([]);
    expect(sweepCounters(logSpy).errors).toBeGreaterThanOrEqual(1);

    logSpy.mockRestore();
  });

  it('deletes nothing from an image with a live VM that reports no imageVersion', async () => {
    setVersions(activeVersions(4));
    setImageVms([{ microvmId: 'mvm-unknown', state: 'SUSPENDED' }]);

    await handler();

    expect(deletedVersions()).toEqual([]);
  });

  it('still prunes when only a TERMINATED VM lacks an imageVersion', async () => {
    setVersions(activeVersions(4));
    setImageVms([{ microvmId: 'mvm-gone', state: 'TERMINATED' }]);

    await handler();

    expect(deletedVersions()).toEqual([
      { image: IMAGE_ARN_DEFAULT, version: 'v1' },
    ]);
  });
});

describe('config validation: numeric env vars must be finite, not silently coerced to NaN', () => {
  it('MAX_JOB_DURATION_SECONDS="not-a-number" throws a clear config error before any reconciliation — no TerminateMicrovm calls are ever made', async () => {
    setEnv({ MAX_JOB_DURATION_SECONDS: 'not-a-number' });
    // If this weren't caught, `Number("not-a-number")` is NaN, and
    // `age <= lifetimeCapSeconds` (NaN comparisons are always false) would
    // make tryLifetimeKill terminate every RUNNING VM unconditionally.
    setRunnerSetVms([{ microvmId: 'mvm-1', ageSeconds: 60 }]);
    setTableRows([normalRow()]);

    await expect(handler()).rejects.toThrow(
      /invalid numeric env var MAX_JOB_DURATION_SECONDS/,
    );

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
    // buildContext throws before reconcileTable ever runs, so no table
    // scan or VM list is ever issued either.
    expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(0);
    expect(mvmMock.commandCalls(ListMicrovmsCommand)).toHaveLength(0);
  });

  it('MAX_JOB_DURATION_SECONDS unset throws a missing-required-env error (no default; it is required)', async () => {
    setEnv();
    delete process.env.MAX_JOB_DURATION_SECONDS;
    setRunnerSetVms([{ microvmId: 'mvm-1' }]);
    setTableRows([normalRow()]);

    await expect(handler()).rejects.toThrow(
      /missing required environment variable MAX_JOB_DURATION_SECONDS/,
    );

    expect(mvmMock.commandCalls(TerminateMicrovmCommand)).toHaveLength(0);
  });
});

describe('per-item error isolation', () => {
  it('one row throwing during reconciliation does not stop the sweep: the other row is still reconciled, and metrics are still emitted with errors>=1', async () => {
    setRunnerSetVms([
      { microvmId: 'mvm-a', ageSeconds: GRACE_SECONDS + 1000 },
      { microvmId: 'mvm-b', ageSeconds: GRACE_SECONDS + 1000 },
    ]);
    setTableRows([
      normalRow({
        runnerName: 'microvm-runner-x-aaaaaaaa',
        microvmId: 'mvm-a',
        suspectSince: isoMinusSeconds(INTERVAL_SECONDS + 1),
        runnerId: 1,
      }),
      normalRow({
        runnerName: 'microvm-runner-x-bbbbbbbb',
        microvmId: 'mvm-b',
        suspectSince: isoMinusSeconds(INTERVAL_SECONDS + 1),
        runnerId: 2,
      }),
    ]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 1, name: 'microvm-runner-x-aaaaaaaa', busy: false }),
      githubRunner({ id: 2, name: 'microvm-runner-x-bbbbbbbb', busy: false }),
    ]);
    getRunnerMock.mockImplementation(async (_target, id) =>
      githubRunner({
        id: id as number,
        name:
          id === 1 ? 'microvm-runner-x-aaaaaaaa' : 'microvm-runner-x-bbbbbbbb',
        busy: false,
      }),
    );
    // First row's terminate throws; second row's terminate must still run.
    mvmMock.on(TerminateMicrovmCommand).callsFake((input) => {
      if (input.microvmIdentifier === 'mvm-a') {
        throw new Error('boom: transient MicroVM API failure');
      }
      return {};
    });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    const termCalls = mvmMock.commandCalls(TerminateMicrovmCommand);
    expect(termCalls.map((c) => c.args[0].input.microvmIdentifier)).toEqual(
      expect.arrayContaining(['mvm-a', 'mvm-b']),
    );

    const delCalls = ddbMock.commandCalls(DeleteItemCommand);
    const deletedNames = delCalls.map(
      (c) => c.args[0].input.Key?.runnerName?.S,
    );
    // second row completed its full reconciliation (row deleted)...
    expect(deletedNames).toContain('microvm-runner-x-bbbbbbbb');
    // ...but the first row's terminate threw before its deleteRow ran.
    expect(deletedNames).not.toContain('microvm-runner-x-aaaaaaaa');

    const logLines = logSpy.mock.calls.map((c) => c[0] as string);
    const emfLine = logLines.find(
      (line) => line.includes('"_aws"') && line.includes('"errors"'),
    );
    expect(emfLine).toBeDefined();
    const parsed = JSON.parse(emfLine as string) as { errors: number };
    expect(parsed.errors).toBeGreaterThanOrEqual(1);

    const structuredErrorLine = logLines.find((line) => {
      try {
        const p = JSON.parse(line) as Record<string, unknown>;
        return p.scope === 'reconcile' && p.err !== undefined;
      } catch {
        return false;
      }
    });
    expect(structuredErrorLine).toBeDefined();

    logSpy.mockRestore();
  });

  it('an image-version delete throwing does not stop pruning the rest, and is counted in the errors metric', async () => {
    const imageArnLarge =
      'arn:aws:lambda:us-east-1:1:microvm-image:large-image';
    setEnv({
      KEEP_IMAGE_VERSIONS: '1',
      SIZE_CLASSES_JSON: JSON.stringify({
        microvm: { imageArn: IMAGE_ARN_DEFAULT },
        large: { imageArn: imageArnLarge },
      }),
    });
    for (const imageArn of [IMAGE_ARN_DEFAULT, imageArnLarge]) {
      mvmMock
        .on(ListMicrovmImageVersionsCommand, { imageIdentifier: imageArn })
        .resolves({
          items: ['v1', 'v2'].map((imageVersion, i) => ({
            baseImageArn: 'arn:aws:lambda:us-east-1:1:microvm-image:base',
            buildRoleArn: 'arn:aws:iam::1:role/build',
            codeArtifact: { uri: 's3://bucket/key' },
            imageArn,
            imageVersion,
            state: 'SUCCESSFUL' as const,
            status: 'ACTIVE' as const,
            createdAt: new Date(NOW_MS - (30_000 - i * 10_000)),
          })),
        });
    }
    mvmMock.on(DeleteMicrovmImageVersionCommand).callsFake((input) => {
      if (input.imageIdentifier === IMAGE_ARN_DEFAULT) {
        throw new Error('boom: delete failed');
      }
      return {
        imageIdentifier: input.imageIdentifier,
        imageVersion: input.imageVersion,
        state: 'DELETING',
      };
    });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    const delCalls = mvmMock.commandCalls(DeleteMicrovmImageVersionCommand);
    expect(delCalls.map((c) => c.args[0].input.imageIdentifier)).toEqual(
      expect.arrayContaining([IMAGE_ARN_DEFAULT, imageArnLarge]),
    );

    const parsed = sweepCounters(logSpy) as {
      errors: number;
      imageVersionsPruned: number;
    };
    expect(parsed.errors).toBeGreaterThanOrEqual(1);
    expect(parsed.imageVersionsPruned).toBe(1);

    logSpy.mockRestore();
  });
});

describe('EMF metrics output', () => {
  it('emits a CloudWatch EMF envelope with the expected shape and counters', async () => {
    setRunnerSetVms([
      { microvmId: 'mvm-busy' },
      { microvmId: 'mvm-lifetime', ageSeconds: LIFETIME_CAP_SECONDS + 1 },
    ]);
    setTableRows([
      normalRow({
        runnerName: 'microvm-runner-x-busy0001',
        microvmId: 'mvm-busy',
        suspectSince: isoMinusSeconds(10),
      }),
      normalRow({
        runnerName: 'microvm-runner-x-life0001',
        microvmId: 'mvm-lifetime',
        launchedAt: isoMinusSeconds(LIFETIME_CAP_SECONDS + 1),
      }),
    ]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 1, name: 'microvm-runner-x-busy0001', busy: true }),
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    const envelopes = runnerSetEnvelopes(logSpy);
    expect(envelopes).toHaveLength(1);
    const parsed = envelopes[0] as unknown as {
      _aws: {
        CloudWatchMetrics: {
          Namespace: string;
          Dimensions: string[][];
          Metrics: { Name: string; Unit: string }[];
        }[];
      };
      RunnerSetId: string;
      suspectsCleared: number;
      lifetimeKills: number;
    };

    expect(parsed._aws.CloudWatchMetrics[0].Namespace).toBe('MicrovmRunners');
    expect(parsed._aws.CloudWatchMetrics[0].Dimensions).toEqual([
      ['RunnerSetId'],
    ]);
    expect(
      parsed._aws.CloudWatchMetrics[0].Metrics.every((m) => m.Unit === 'Count'),
    ).toBe(true);
    expect(parsed.RunnerSetId).toBe('x');
    expect(parsed.suspectsCleared).toBe(1);
    expect(parsed.lifetimeKills).toBe(1);
    logSpy.mockRestore();
  });

  it('publishes only the counters that are nonzero', async () => {
    // CloudWatch bills a metric for every hour it has a data point, and the
    // counters are almost always 0. Every alarm on them treats missing data as
    // not breaching, so an absent 0 reads the same as a reported one.
    setRunnerSetVms([
      { microvmId: 'mvm-busy' },
      { microvmId: 'mvm-lifetime', ageSeconds: LIFETIME_CAP_SECONDS + 1 },
    ]);
    setTableRows([
      normalRow({
        runnerName: 'microvm-runner-x-busy0001',
        microvmId: 'mvm-busy',
        suspectSince: isoMinusSeconds(10),
      }),
      normalRow({
        runnerName: 'microvm-runner-x-life0001',
        microvmId: 'mvm-lifetime',
        launchedAt: isoMinusSeconds(LIFETIME_CAP_SECONDS + 1),
      }),
    ]);
    listRunnersMock.mockResolvedValue([
      githubRunner({ id: 1, name: 'microvm-runner-x-busy0001', busy: true }),
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    const counters = runnerSetEnvelopes(logSpy);
    expect(counters).toHaveLength(1);
    const names = (
      counters[0]._aws as {
        CloudWatchMetrics: { Metrics: { Name: string }[] }[];
      }
    ).CloudWatchMetrics[0].Metrics.map((m) => m.Name);
    // The counters alarms read are always present (see the next test).
    expect(names.sort()).toEqual([
      'errors',
      'lifetimeKills',
      'stuckLaunchesRecovered',
      'stuckRunnersReaped',
      'suspectsCleared',
    ]);
    expect(counters[0].orphansReaped).toBeUndefined();
    logSpy.mockRestore();
  });

  it('always publishes the counters alarms read, zeros included, and nothing else when all are zero', async () => {
    // With a period missing, CloudWatch reaches back for older real data
    // points and ignores treatMissingData: without the zeros a three-period
    // alarm could fire on errors separated by clean sweeps, and a one-period
    // alarm could stay in ALARM after its breach has passed.
    setRunnerSetVms([]);
    setTableRows([]);
    listRunnersMock.mockResolvedValue([]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    const counters = runnerSetEnvelopes(logSpy);
    expect(counters).toHaveLength(1);
    const names = (
      counters[0]._aws as {
        CloudWatchMetrics: { Metrics: { Name: string }[] }[];
      }
    ).CloudWatchMetrics[0].Metrics.map((m) => m.Name);
    expect(names.sort()).toEqual([
      'errors',
      'stuckLaunchesRecovered',
      'stuckRunnersReaped',
    ]);
    expect(counters[0].errors).toBe(0);
    expect(counters[0].stuckLaunchesRecovered).toBe(0);
    expect(counters[0].stuckRunnersReaped).toBe(0);
    logSpy.mockRestore();
  });
});

/**
 * The janitor's counters for one sweep, merged from its RunnerSetId-only
 * envelopes. A counter that was 0 is not published, so a missing counter
 * reads as 0 here, as it does to the alarms (missing data not breaching).
 */
function sweepCounters(
  logSpy: ReturnType<typeof jest.spyOn>,
): Record<string, number> {
  const merged: Record<string, number> = Object.assign(
    {},
    ...runnerSetEnvelopes(logSpy),
  );
  return new Proxy(merged, {
    get: (target, key) =>
      typeof key === 'string' ? (target[key] ?? 0) : undefined,
  });
}

/** EMF envelopes dimensioned by RunnerSetId alone: the janitor's counters and QueuedJobScanTruncated. */
function runnerSetEnvelopes(
  logSpy: ReturnType<typeof jest.spyOn>,
): Record<string, unknown>[] {
  return logSpy.mock.calls
    .map((c: unknown[]) => c[0] as string)
    .filter((l: string) => typeof l === 'string' && l.includes('"_aws"'))
    .map((l: string) => JSON.parse(l) as Record<string, unknown>)
    .filter((e) => {
      const dims = (
        e._aws as { CloudWatchMetrics: { Dimensions: string[][] }[] }
      ).CloudWatchMetrics[0].Dimensions;
      return JSON.stringify(dims) === JSON.stringify([['RunnerSetId']]);
    });
}

describe('recoverStuckLaunches: DLQ recovery on control-plane outage recovery', () => {
  function enableRecovery(): void {
    process.env.RECOVER_STUCK_LAUNCHES = 'true';
    process.env.JOB_QUEUE_URL = JOB_QUEUE_URL;
    process.env.DEAD_LETTER_QUEUE_URL = DLQ_URL;
  }

  function dlqMessage(
    overrides: {
      kind?: string;
      repo?: string;
      jobId?: number;
      receiptHandle?: string;
      messageId?: string;
    } = {},
  ) {
    return {
      MessageId: overrides.messageId ?? 'm1',
      ReceiptHandle: overrides.receiptHandle ?? 'rh1',
      Body: JSON.stringify({
        kind: overrides.kind ?? 'launch',
        repo: overrides.repo ?? 'acme/widgets',
        jobId: overrides.jobId ?? 1001,
        runId: 55,
        labels: ['self-hosted', 'microvm'],
      }),
    };
  }

  function setDlq(messages: ReturnType<typeof dlqMessage>[]): void {
    sqsMock
      .on(ReceiveMessageCommand)
      .resolvesOnce({ Messages: messages })
      .resolves({ Messages: [] });
  }

  it('does nothing when the feature is disabled (default) — never touches the DLQ', async () => {
    // Feature off: even with messages waiting, no ReceiveMessage is issued.
    setDlq([dlqMessage()]);
    getWorkflowJobMock.mockResolvedValue({ status: 'queued' } as {
      status: string;
      labels: string[];
      runId: number;
    });

    await handler();

    expect(sqsMock.commandCalls(ReceiveMessageCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(0);
    expect(getWorkflowJobMock).not.toHaveBeenCalled();
  });

  it('re-drives a still-queued launch onto the job queue and deletes it from the DLQ', async () => {
    enableRecovery();
    const body = JSON.stringify({
      kind: 'launch',
      repo: 'acme/widgets',
      jobId: 1001,
      runId: 55,
      labels: ['self-hosted', 'microvm'],
    });
    setDlq([dlqMessage()]);
    getWorkflowJobMock.mockResolvedValue({ status: 'queued' } as {
      status: string;
      labels: string[];
      runId: number;
    });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    // Send-then-delete, both against the right queues.
    const sends = sqsMock.commandCalls(SendMessageCommand);
    expect(sends).toHaveLength(1);
    expect(sends[0].args[0].input.QueueUrl).toBe(JOB_QUEUE_URL);
    expect(sends[0].args[0].input.MessageBody).toBe(body);
    const deletes = sqsMock.commandCalls(DeleteMessageCommand);
    expect(deletes).toHaveLength(1);
    expect(deletes[0].args[0].input.QueueUrl).toBe(DLQ_URL);
    expect(deletes[0].args[0].input.ReceiptHandle).toBe('rh1');

    // Freshness read addressed the job's repo, not the runner set org.
    expect(getWorkflowJobMock).toHaveBeenCalledWith(
      { org: 'acme' },
      'acme',
      'widgets',
      1001,
    );

    const parsed = sweepCounters(logSpy) as {
      stuckLaunchesRecovered: number;
      errors: number;
    };
    expect(parsed.stuckLaunchesRecovered).toBe(1);
    expect(parsed.errors).toBe(0);
    logSpy.mockRestore();
  });

  it('discards (deletes, does not re-drive) a launch whose job is no longer queued', async () => {
    enableRecovery();
    setDlq([dlqMessage()]);
    getWorkflowJobMock.mockResolvedValue({ status: 'in_progress' } as {
      status: string;
      labels: string[];
      runId: number;
    });

    await handler();

    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    const deletes = sqsMock.commandCalls(DeleteMessageCommand);
    expect(deletes).toHaveLength(1);
    expect(deletes[0].args[0].input.QueueUrl).toBe(DLQ_URL);
  });

  it('discards a launch whose job no longer exists (GitHub 404 -> undefined)', async () => {
    enableRecovery();
    setDlq([dlqMessage()]);
    getWorkflowJobMock.mockResolvedValue(undefined);

    await handler();

    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(1);
  });

  it('isolates a GitHub read error — leaves the message in the DLQ and still completes the sweep', async () => {
    enableRecovery();
    setDlq([dlqMessage()]);
    getWorkflowJobMock.mockRejectedValue(new Error('503 outage'));
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await expect(handler()).resolves.toBeUndefined();

    // Neither re-driven nor discarded — left for a later sweep.
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(0);
    const parsed = sweepCounters(logSpy) as {
      stuckLaunchesRecovered: number;
      errors: number;
    };
    expect(parsed.stuckLaunchesRecovered).toBe(0);
    expect(parsed.errors).toBe(1);
    logSpy.mockRestore();
  });

  it('leaves a non-launch (terminate) DLQ message untouched', async () => {
    enableRecovery();
    setDlq([dlqMessage({ kind: 'terminate' })]);

    await handler();

    expect(getWorkflowJobMock).not.toHaveBeenCalled();
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(0);
  });

  it('keeps pulling past a partial batch — drains across multiple receives until empty', async () => {
    enableRecovery();
    // A partial batch (<10) is NOT "drained": the sweep must keep receiving.
    sqsMock
      .on(ReceiveMessageCommand)
      .resolvesOnce({
        Messages: [dlqMessage({ jobId: 1, receiptHandle: 'rh-a' })],
      })
      .resolvesOnce({
        Messages: [dlqMessage({ jobId: 2, receiptHandle: 'rh-b' })],
      })
      .resolves({ Messages: [] });
    getWorkflowJobMock.mockResolvedValue({ status: 'queued' } as {
      status: string;
      labels: string[];
      runId: number;
    });

    await handler();

    // Both partial batches were processed, not just the first.
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(2);
    const deleted = sqsMock
      .commandCalls(DeleteMessageCommand)
      .map((c) => c.args[0].input.ReceiptHandle);
    expect(deleted).toEqual(expect.arrayContaining(['rh-a', 'rh-b']));
    // At least three receives: batch, batch, empty-terminator.
    expect(
      sqsMock.commandCalls(ReceiveMessageCommand).length,
    ).toBeGreaterThanOrEqual(3);
  });

  it('leaves a malformed (non-JSON) body without erroring — not counted as a sweep error', async () => {
    enableRecovery();
    sqsMock
      .on(ReceiveMessageCommand)
      .resolvesOnce({
        Messages: [{ MessageId: 'm1', ReceiptHandle: 'rh1', Body: 'not json' }],
      })
      .resolves({ Messages: [] });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(getWorkflowJobMock).not.toHaveBeenCalled();
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(0);
    const parsed = sweepCounters(logSpy) as { errors: number };
    expect(parsed.errors).toBe(0);
    logSpy.mockRestore();
  });

  it('leaves a message with no ReceiptHandle untouched (cannot delete or re-drive it)', async () => {
    enableRecovery();
    sqsMock
      .on(ReceiveMessageCommand)
      .resolvesOnce({
        Messages: [{ MessageId: 'm1', Body: dlqMessage().Body }],
      })
      .resolves({ Messages: [] });

    await handler();

    expect(getWorkflowJobMock).not.toHaveBeenCalled();
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(0);
  });
});

describe('recoverStuckLaunches: committed-but-unserved claim reconciliation', () => {
  function enableRecovery(): void {
    process.env.RECOVER_STUCK_LAUNCHES = 'true';
    process.env.JOB_QUEUE_URL = JOB_QUEUE_URL;
    process.env.DEAD_LETTER_QUEUE_URL = DLQ_URL;
  }

  // A committed claim row: microvmId is a real (non-'pending') id.
  function committedClaim(): RowFixture {
    return {
      runnerName: 'job#acme/widgets#1001',
      microvmId: 'mvm-committed',
      repo: 'acme/widgets',
      jobId: 1001,
      expiresAt: Math.floor(NOW_MS / 1000) + 999_999, // not expired
    };
  }

  it('re-launches a committed claim whose VM is gone and job is still queued', async () => {
    enableRecovery();
    setTableRows([committedClaim()]);
    // getMicrovm('mvm-committed') -> NotFound (default mock) -> VM dead.
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    // Claim deleted, launch re-sent, metric bumped.
    const deletes = ddbMock.commandCalls(DeleteItemCommand);
    expect(
      deletes.some(
        (c) => c.args[0].input.Key?.runnerName?.S === 'job#acme/widgets#1001',
      ),
    ).toBe(true);
    const sends = sqsMock.commandCalls(SendMessageCommand);
    expect(sends).toHaveLength(1);
    expect(sends[0].args[0].input.QueueUrl).toBe(JOB_QUEUE_URL);
    expect(JSON.parse(sends[0].args[0].input.MessageBody as string)).toEqual({
      kind: 'launch',
      repo: 'acme/widgets',
      jobId: 1001,
      runId: 42,
      labels: ['self-hosted', 'microvm'],
      // The ONE relaunch bound is shared with the unregistered path: a fresh
      // committed-claim relaunch carries relaunchAttempts=1 forward.
      relaunchAttempts: 1,
    });
    const parsed = sweepCounters(logSpy) as {
      stuckClaimsRelaunched: number;
    };
    expect(parsed.stuckClaimsRelaunched).toBe(1);
    logSpy.mockRestore();
  });

  it('honors the ONE shared relaunch cap: a committed claim already at MAX relaunchAttempts is RELEASED (deleted) and raised, NOT relaunched', async () => {
    enableRecovery();
    // The reviewer loop, isolated to this path: a claim that already reached
    // the cap via prior relaunches, whose VM is again gone and job still
    // queued. Without the cap here it would relaunch forever.
    setTableRows([{ ...committedClaim(), relaunchAttempts: 3 }]);
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);
    const errSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    await handler();

    // No relaunch — the loop bound trips.
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    // The claim is RELEASED (deleted) so nothing resurrects it next sweep.
    expect(
      ddbMock
        .commandCalls(DeleteItemCommand)
        .some(
          (c) => c.args[0].input.Key?.runnerName?.S === 'job#acme/widgets#1001',
        ),
    ).toBe(true);
    // Raised loudly: shared exhausted metric + structured error line.
    const raised = errSpy.mock.calls
      .map((c) => c[0] as string)
      .some(
        (l) =>
          typeof l === 'string' &&
          l.includes('janitor: relaunch attempts exhausted'),
      );
    expect(raised).toBe(true);
    const parsed = sweepCounters(logSpy) as {
      stuckClaimsRelaunched: number;
      unregisteredRelaunchExhausted: number;
    };
    expect(parsed.stuckClaimsRelaunched).toBe(0);
    expect(parsed.unregisteredRelaunchExhausted).toBe(1);
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it('threads the counter forward: a committed claim at relaunchAttempts=1 relaunches carrying relaunchAttempts=2', async () => {
    enableRecovery();
    setTableRows([{ ...committedClaim(), relaunchAttempts: 1 }]);
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });
    jest.spyOn(console, 'log').mockImplementation(() => undefined);

    await handler();

    const sends = sqsMock.commandCalls(SendMessageCommand);
    expect(sends).toHaveLength(1);
    expect(
      JSON.parse(sends[0].args[0].input.MessageBody as string).relaunchAttempts,
    ).toBe(2);
    jest.restoreAllMocks();
  });

  it('M1: if SendMessage fails AFTER the claim is deleted, the claim is RESTORED (no permanent strand) and the sweep survives', async () => {
    enableRecovery();
    setTableRows([committedClaim()]);
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });
    // The failure the fix targets: delete ok, send fails.
    sqsMock
      .on(SendMessageCommand)
      .rejects(Object.assign(new Error('sqs down'), { name: 'Error' }));
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    // Caller isolates the error → the whole sweep still completes.
    await expect(handler()).resolves.not.toThrow();

    // The claim was deleted (delete-before-send) …
    const deleted = ddbMock
      .commandCalls(DeleteItemCommand)
      .some(
        (c) => c.args[0].input.Key?.runnerName?.S === 'job#acme/widgets#1001',
      );
    expect(deleted).toBe(true);
    // … and then RESTORED via PutItem so the next sweep retries — without
    // this, the claim would be gone with no launch enqueued = permanent strand.
    const restored = ddbMock
      .commandCalls(PutItemCommand)
      .some(
        (c) => c.args[0].input.Item?.runnerName?.S === 'job#acme/widgets#1001',
      );
    expect(restored).toBe(true);
    jest.restoreAllMocks();
  });

  it('does not re-launch when the job is no longer queued', async () => {
    enableRecovery();
    setTableRows([committedClaim()]);
    getWorkflowJobMock.mockResolvedValue({
      status: 'in_progress',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });

    await handler();

    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    const deletes = ddbMock.commandCalls(DeleteItemCommand);
    expect(
      deletes.some(
        (c) => c.args[0].input.Key?.runnerName?.S === 'job#acme/widgets#1001',
      ),
    ).toBe(false);
  });

  it('does not re-launch when the committed VM is still RUNNING', async () => {
    enableRecovery();
    setTableRows([committedClaim()]);
    mvmMock
      .on(GetMicrovmCommand, { microvmIdentifier: 'mvm-committed' })
      .resolves({
        microvmId: 'mvm-committed',
        state: 'RUNNING' as never,
        imageArn: IMAGE_ARN_DEFAULT,
        imageVersion: '1',
        startedAt: new Date(NOW_MS - 60_000),
      });

    await handler();

    expect(getWorkflowJobMock).not.toHaveBeenCalled();
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it('ignores a pending (uncommitted) claim', async () => {
    enableRecovery();
    setTableRows([{ ...committedClaim(), microvmId: 'pending' }]);

    await handler();

    expect(getWorkflowJobMock).not.toHaveBeenCalled();
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it('does nothing when the feature is disabled', async () => {
    // No enableRecovery() -> RECOVER_STUCK_LAUNCHES unset.
    setTableRows([committedClaim()]);
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });

    await handler();

    expect(getWorkflowJobMock).not.toHaveBeenCalled();
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it('isolates a send failure: logs an error, bumps errors, sweep completes', async () => {
    enableRecovery();
    setTableRows([committedClaim()]);
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });
    sqsMock.on(SendMessageCommand).rejects(new Error('sqs down'));
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await expect(handler()).resolves.toBeUndefined();

    const parsed = sweepCounters(logSpy) as {
      errors: number;
      stuckClaimsRelaunched: number;
    };
    expect(parsed.errors).toBeGreaterThanOrEqual(1);
    expect(parsed.stuckClaimsRelaunched).toBe(0);
    logSpy.mockRestore();
  });

  it('caps committed-claim reconciliation (getWorkflowJob probes) at COMMITTED_CLAIM_RECONCILE_CAP per sweep', async () => {
    enableRecovery();
    // COMMITTED_CLAIM_RECONCILE_CAP in src/handlers/janitor.ts is 25; use
    // more than that many committed dead-VM claims, all with queued jobs, so
    // an uncapped sweep would probe GitHub for every one of them.
    const CAP = 25;
    const rows: RowFixture[] = Array.from({ length: CAP + 3 }, (_, i) => ({
      runnerName: `job#acme/widgets#${2000 + i}`,
      microvmId: `mvm-committed-${i}`,
      repo: 'acme/widgets',
      jobId: 2000 + i,
      expiresAt: Math.floor(NOW_MS / 1000) + 999_999, // not expired
    }));
    setTableRows(rows);
    // getMicrovm(...) -> NotFound (default mock) -> every VM reads dead.
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });

    await handler();

    expect(getWorkflowJobMock.mock.calls.length).toBeLessThanOrEqual(CAP);
  });

  // --- Settled claims: the cap counts GitHub reads, and a finished job is
  // stamped `settledAt` so it never takes a slot again. ---

  const CAP = 25;
  const FUTURE_EXPIRY = Math.floor(NOW_MS / 1000) + 999_999;

  function claimFor(
    jobId: number,
    extra: Partial<RowFixture> = {},
  ): RowFixture {
    return {
      runnerName: `job#acme/widgets#${jobId}`,
      microvmId: `mvm-${jobId}`,
      repo: 'acme/widgets',
      jobId,
      expiresAt: FUTURE_EXPIRY,
      ...extra,
    };
  }

  const STRANDED_JOB = 9999;

  /** Jobs below STRANDED_JOB are finished; the stranded one is still queued. */
  function finishedExceptStranded(): void {
    getWorkflowJobMock.mockImplementation(async (_t, _o, _n, jobId) => ({
      status: jobId === STRANDED_JOB ? 'queued' : 'completed',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    }));
  }

  function settleUpdates() {
    return ddbMock
      .commandCalls(UpdateItemCommand)
      .filter((c) =>
        (c.args[0].input.UpdateExpression ?? '').includes('settledAt'),
      );
  }

  function relaunchedJobIds(): number[] {
    return sqsMock.commandCalls(SendMessageCommand).map(
      (c) =>
        (
          JSON.parse(c.args[0].input.MessageBody as string) as {
            jobId: number;
          }
        ).jobId,
    );
  }

  function deferredLines(logSpy: ReturnType<typeof jest.spyOn>) {
    return logSpy.mock.calls
      .map((c: unknown[]) => c[0])
      .filter(
        (l: unknown): l is string =>
          typeof l === 'string' && l.includes('committed-claims-deferred'),
      )
      .map((l: string) => JSON.parse(l) as Record<string, unknown>);
  }

  it('settles finished claims so a stranded claim behind 30 of them is relaunched on the next sweep', async () => {
    enableRecovery();
    const finished = Array.from({ length: 30 }, (_, i) => claimFor(3000 + i));
    const stranded = claimFor(STRANDED_JOB);
    setTableRows([...finished, stranded]);
    finishedExceptStranded();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);

    // Sweep one: 25 GitHub reads, all finished -> 25 stamps; the stranded
    // claim is past the cap.
    await handler();

    expect(getWorkflowJobMock).toHaveBeenCalledTimes(CAP);
    const stamped = settleUpdates().map(
      (c) => c.args[0].input.Key?.runnerName?.S as string,
    );
    expect(stamped).toHaveLength(CAP);
    expect(stamped).not.toContain(stranded.runnerName);
    expect(relaunchedJobIds()).toEqual([]);

    // Sweep two: feed the stamped rows back as settled.
    const stampedSet = new Set(stamped);
    setTableRows([
      ...finished.map((r) =>
        stampedSet.has(r.runnerName) ? { ...r, settledAt: NOW_ISO } : r,
      ),
      stranded,
    ]);
    getWorkflowJobMock.mockClear();
    sqsMock.resetHistory();

    await handler();

    // 5 unsettled finished claims + the stranded one = 6 reads, well under cap.
    expect(getWorkflowJobMock).toHaveBeenCalledTimes(6);
    expect(relaunchedJobIds()).toEqual([STRANDED_JOB]);
    jest.restoreAllMocks();
  });

  it('a settled claim gets no GetMicrovm and no GitHub read', async () => {
    enableRecovery();
    setTableRows([claimFor(4000, { settledAt: isoMinusSeconds(600) })]);
    finishedExceptStranded();

    await handler();

    expect(
      mvmMock
        .commandCalls(GetMicrovmCommand)
        .filter((c) => c.args[0].input.microvmIdentifier === 'mvm-4000'),
    ).toHaveLength(0);
    expect(getWorkflowJobMock).not.toHaveBeenCalled();
    expect(settleUpdates()).toHaveLength(0);
  });

  it('a claim whose VM is still running takes no slot: a stranded claim behind 26 of them is relaunched in one sweep', async () => {
    enableRecovery();
    const alive = Array.from({ length: CAP + 1 }, (_, i) => claimFor(5000 + i));
    setTableRows([...alive, claimFor(STRANDED_JOB)]);
    for (const r of alive) {
      mvmMock
        .on(GetMicrovmCommand, { microvmIdentifier: r.microvmId })
        .resolves({
          microvmId: r.microvmId,
          state: 'RUNNING' as never,
          imageArn: IMAGE_ARN_DEFAULT,
          imageVersion: '1',
          startedAt: new Date(NOW_MS - 60_000),
        });
    }
    finishedExceptStranded();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);

    await handler();

    expect(getWorkflowJobMock).toHaveBeenCalledTimes(1);
    expect(relaunchedJobIds()).toEqual([STRANDED_JOB]);
    jest.restoreAllMocks();
  });

  it('stamps a finished claim with a conditional UpdateItem (attribute_exists), never an upsert', async () => {
    enableRecovery();
    setTableRows([claimFor(6000)]);
    getWorkflowJobMock.mockResolvedValue(undefined); // job gone

    await handler();

    const stamps = settleUpdates();
    expect(stamps).toHaveLength(1);
    const input = stamps[0].args[0].input;
    expect(input.Key?.runnerName?.S).toBe('job#acme/widgets#6000');
    expect(input.UpdateExpression).toBe('SET settledAt = :t');
    expect(input.ExpressionAttributeValues?.[':t']?.S).toBe(NOW_ISO);
    expect(input.ConditionExpression).toBe('attribute_exists(runnerName)');
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it('a failed stamp is counted in errors and does not abort the sweep', async () => {
    enableRecovery();
    setTableRows([claimFor(6100), claimFor(STRANDED_JOB)]);
    finishedExceptStranded();
    ddbMock.on(UpdateItemCommand).rejects(new Error('ddb down'));
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(handler()).resolves.toBeUndefined();

    expect(relaunchedJobIds()).toEqual([STRANDED_JOB]);
    expect(sweepCounters(logSpy).errors).toBeGreaterThanOrEqual(1);
    jest.restoreAllMocks();
  });

  it('logs how many unsettled claims the cap deferred', async () => {
    enableRecovery();
    // 31 dead-VM finished claims, 2 settled ones mixed in after the cap:
    // 25 are read, the 6 unsettled rest are deferred, settled ones are not.
    setTableRows([
      ...Array.from({ length: 31 }, (_, i) => claimFor(7000 + i)),
      claimFor(7100, { settledAt: NOW_ISO }),
      claimFor(7101, { settledAt: NOW_ISO }),
    ]);
    finishedExceptStranded();
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(deferredLines(logSpy)).toEqual([
      {
        scope: 'reconcile',
        action: 'committed-claims-deferred',
        deferred: 6,
        cap: CAP,
      },
    ]);
    jest.restoreAllMocks();
  });

  it('logs no deferred line when the cap deferred nothing', async () => {
    enableRecovery();
    setTableRows(Array.from({ length: CAP }, (_, i) => claimFor(8000 + i)));
    finishedExceptStranded();
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(getWorkflowJobMock).toHaveBeenCalledTimes(CAP);
    expect(deferredLines(logSpy)).toEqual([]);
    jest.restoreAllMocks();
  });
});

describe('recoverStuckLaunches: unregistered-reap relaunch (issue #48)', () => {
  function enableRecovery(): void {
    process.env.RECOVER_STUCK_LAUNCHES = 'true';
    process.env.JOB_QUEUE_URL = JOB_QUEUE_URL;
    process.env.DEAD_LETTER_QUEUE_URL = DLQ_URL;
  }

  // A mapping row that will reap under rule `unregistered` THIS sweep: absent
  // from GitHub, with a strike already older than one interval.
  function reapableMappingRow(overrides: Partial<RowFixture> = {}): RowFixture {
    return normalRow({
      suspectSince: isoMinusSeconds(INTERVAL_SECONDS + 1),
      runnerId: 555,
      ...overrides,
    });
  }

  // The committed claim for that mapping row's job, pointing at the SAME VM.
  function claimForMapping(overrides: Partial<RowFixture> = {}): RowFixture {
    return {
      runnerName: 'job#acme/widgets#1001',
      microvmId: 'mvm-1',
      repo: 'acme/widgets',
      jobId: 1001,
      expiresAt: Math.floor(NOW_MS / 1000) + 999_999,
      ...overrides,
    };
  }

  // The reaped VM is still RUNNING at sweep start (it launched but never
  // registered), so the committed-claim pass earlier in the sweep sees it
  // alive and skips — the reap below is what makes it gone. Mirror that in the
  // GetMicrovm mock the committed-claim pass reads.
  function vmRunningAtSweepStart(microvmId = 'mvm-1'): void {
    setRunnerSetVms([{ microvmId, ageSeconds: 700 }]);
    mvmMock.on(GetMicrovmCommand, { microvmIdentifier: microvmId }).resolves({
      microvmId,
      state: 'RUNNING' as never,
      imageArn: IMAGE_ARN_DEFAULT,
      imageVersion: '1',
      startedAt: new Date(NOW_MS - 700_000),
    });
  }

  function emitted(
    logSpy: ReturnType<typeof jest.spyOn>,
  ): Record<string, number> {
    return sweepCounters(logSpy);
  }

  it('relaunches the still-queued job the moment its runner is reaped as unregistered, bounded by an attempt counter', async () => {
    enableRecovery();
    vmRunningAtSweepStart();
    setTableRows([reapableMappingRow(), claimForMapping()]);
    listRunnersMock.mockResolvedValue([]); // absent -> unregistered reap
    getRunnerMock.mockResolvedValue(undefined);
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    // The VM is reaped …
    const term = mvmMock.commandCalls(TerminateMicrovmCommand);
    expect(
      term.some((c) => c.args[0].input.microvmIdentifier === 'mvm-1'),
    ).toBe(true);
    // … the mapping row AND the committed claim are deleted …
    const deleted = ddbMock
      .commandCalls(DeleteItemCommand)
      .map((c) => c.args[0].input.Key?.runnerName?.S);
    expect(deleted).toContain('microvm-runner-x-abc12345');
    expect(deleted).toContain('job#acme/widgets#1001');
    // … and a fresh launch is enqueued carrying relaunchAttempts=1.
    const sends = sqsMock.commandCalls(SendMessageCommand);
    expect(sends).toHaveLength(1);
    expect(sends[0].args[0].input.QueueUrl).toBe(JOB_QUEUE_URL);
    expect(JSON.parse(sends[0].args[0].input.MessageBody as string)).toEqual({
      kind: 'launch',
      repo: 'acme/widgets',
      jobId: 1001,
      runId: 42,
      labels: ['self-hosted', 'microvm'],
      relaunchAttempts: 1,
    });
    const m = emitted(logSpy);
    expect(m.unregisteredRelaunched).toBe(1);
    expect(m.stuckClaimsRelaunched).toBe(0);
    expect(m.unregisteredRelaunchExhausted).toBe(0);
    logSpy.mockRestore();
  });

  it.each(['in_progress', 'completed', 'cancelled'])(
    'does NOT relaunch when the job is %s (no send, claim kept)',
    async (status) => {
      enableRecovery();
      vmRunningAtSweepStart();
      setTableRows([reapableMappingRow(), claimForMapping()]);
      listRunnersMock.mockResolvedValue([]);
      getRunnerMock.mockResolvedValue(undefined);
      getWorkflowJobMock.mockResolvedValue({
        status,
        labels: ['self-hosted', 'microvm'],
        runId: 42,
      });

      await handler();

      // Still reaped, but nothing relaunched and the claim is left for hygiene.
      expect(
        mvmMock
          .commandCalls(TerminateMicrovmCommand)
          .some((c) => c.args[0].input.microvmIdentifier === 'mvm-1'),
      ).toBe(true);
      expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
      const deleted = ddbMock
        .commandCalls(DeleteItemCommand)
        .map((c) => c.args[0].input.Key?.runnerName?.S);
      expect(deleted).not.toContain('job#acme/widgets#1001');
    },
  );

  it('attempt cap: a claim already relaunched MAX times is NOT relaunched again — no send, error log + exhausted metric', async () => {
    enableRecovery();
    vmRunningAtSweepStart();
    // relaunchAttempts already at the cap (3).
    setTableRows([
      reapableMappingRow(),
      claimForMapping({ relaunchAttempts: 3 }),
    ]);
    listRunnersMock.mockResolvedValue([]);
    getRunnerMock.mockResolvedValue(undefined);
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);
    const errSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    await handler();

    // Reaped, but the loop bound trips: no relaunch, and the cap is checked
    // BEFORE probing GitHub (the claim already tells us the count).
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(getWorkflowJobMock).not.toHaveBeenCalled();
    const raised = errSpy.mock.calls
      .map((c) => c[0] as string)
      .some(
        (l) =>
          typeof l === 'string' &&
          l.includes('janitor: relaunch attempts exhausted'),
      );
    expect(raised).toBe(true);
    const m = emitted(logSpy);
    expect(m.unregisteredRelaunchExhausted).toBe(1);
    expect(m.unregisteredRelaunched).toBe(0);
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it('no double launch: a claim committed to a DIFFERENT VM (a newer launch, e.g. a webhook re-delivery) is left alone', async () => {
    enableRecovery();
    vmRunningAtSweepStart('mvm-1'); // the reaped VM
    // The claim now points at mvm-2 — a newer launch already owns this job.
    mvmMock.on(GetMicrovmCommand, { microvmIdentifier: 'mvm-2' }).resolves({
      microvmId: 'mvm-2',
      state: 'RUNNING' as never,
      imageArn: IMAGE_ARN_DEFAULT,
      imageVersion: '1',
      startedAt: new Date(NOW_MS - 30_000),
    });
    setTableRows([
      reapableMappingRow(),
      claimForMapping({ microvmId: 'mvm-2' }),
    ]);
    listRunnersMock.mockResolvedValue([]);
    getRunnerMock.mockResolvedValue(undefined);
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });

    await handler();

    // mvm-1 reaped, but NO relaunch (the job already has mvm-2) and the newer
    // claim is untouched.
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    const deleted = ddbMock
      .commandCalls(DeleteItemCommand)
      .map((c) => c.args[0].input.Key?.runnerName?.S);
    expect(deleted).not.toContain('job#acme/widgets#1001');
  });

  it('no double launch: no committed claim for the job (already served/gone) -> no relaunch', async () => {
    enableRecovery();
    vmRunningAtSweepStart();
    setTableRows([reapableMappingRow()]); // no claim row at all
    listRunnersMock.mockResolvedValue([]);
    getRunnerMock.mockResolvedValue(undefined);
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });

    await handler();

    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(getWorkflowJobMock).not.toHaveBeenCalled();
  });

  it('feature off: the unregistered reap terminates and deletes only — no GitHub probe, no relaunch (unchanged behaviour)', async () => {
    // No enableRecovery() -> RECOVER_STUCK_LAUNCHES unset.
    vmRunningAtSweepStart();
    setTableRows([reapableMappingRow(), claimForMapping()]);
    listRunnersMock.mockResolvedValue([]);
    getRunnerMock.mockResolvedValue(undefined);

    await handler();

    expect(
      mvmMock
        .commandCalls(TerminateMicrovmCommand)
        .some((c) => c.args[0].input.microvmIdentifier === 'mvm-1'),
    ).toBe(true);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(getWorkflowJobMock).not.toHaveBeenCalled();
  });

  it('send failure AFTER the claim is deleted RESTORES the claim (no permanent strand) and isolates the error', async () => {
    enableRecovery();
    vmRunningAtSweepStart();
    setTableRows([reapableMappingRow(), claimForMapping()]);
    listRunnersMock.mockResolvedValue([]);
    getRunnerMock.mockResolvedValue(undefined);
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });
    sqsMock
      .on(SendMessageCommand)
      .rejects(Object.assign(new Error('sqs down'), { name: 'Error' }));
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(handler()).resolves.not.toThrow();

    // claim deleted (delete-before-send) then RESTORED via PutItem.
    expect(
      ddbMock
        .commandCalls(DeleteItemCommand)
        .some(
          (c) => c.args[0].input.Key?.runnerName?.S === 'job#acme/widgets#1001',
        ),
    ).toBe(true);
    expect(
      ddbMock
        .commandCalls(PutItemCommand)
        .some(
          (c) =>
            c.args[0].input.Item?.runnerName?.S === 'job#acme/widgets#1001',
        ),
    ).toBe(true);
    const m = emitted(logSpy);
    expect(m.errors).toBeGreaterThanOrEqual(1);
    expect(m.unregisteredRelaunched).toBe(0);
    logSpy.mockRestore();
    jest.restoreAllMocks();
  });

  it('the unregistered reap log carries the VM last-known launch/boot status (issue #48 gap 2)', async () => {
    enableRecovery();
    vmRunningAtSweepStart();
    setTableRows([reapableMappingRow(), claimForMapping()]);
    listRunnersMock.mockResolvedValue([]);
    getRunnerMock.mockResolvedValue(undefined);
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    const reapLine = logSpy.mock.calls
      .map((c) => c[0] as string)
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      })
      .find((o) => o?.msg === 'janitor: reaped' && o?.rule === 'unregistered');
    expect(reapLine).toBeDefined();
    expect(reapLine?.vmState).toBe('RUNNING');
    expect(reapLine?.vmImageArn).toBe(IMAGE_ARN_DEFAULT);
    expect(typeof reapLine?.vmAgeSeconds).toBe('number');
    expect(reapLine?.vmStartedAt).toBeDefined();
    logSpy.mockRestore();
  });

  it('MULTI-SWEEP (reviewer regression): a job that never registers relaunches AT MOST the cap across BOTH paths, then is released — no infinite loop', async () => {
    enableRecovery();
    getWorkflowJobMock.mockResolvedValue({
      status: 'queued',
      labels: ['self-hosted', 'microvm'],
      runId: 42,
    });
    listRunnersMock.mockResolvedValue([]); // always absent -> unregistered reap
    getRunnerMock.mockResolvedValue(undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const CAP = 3;
    // Drive successive sweeps, threading relaunchAttempts forward exactly as
    // the launcher would when it re-stamps the fresh claim from the SQS
    // message. Each sweep the runner is reaped `unregistered` and the job is
    // still queued — the pre-fix loop would relaunch forever.
    let attempts = 0;
    for (let sweep = 0; sweep < CAP + 5; sweep++) {
      const vmId = `mvm-loop-${sweep}`;
      vmRunningAtSweepStart(vmId); // reaped VM is RUNNING at sweep start
      setTableRows([
        reapableMappingRow({ microvmId: vmId }),
        claimForMapping({ microvmId: vmId, relaunchAttempts: attempts }),
      ]);
      const before = sqsMock.commandCalls(SendMessageCommand).length;
      await handler();
      const sends = sqsMock.commandCalls(SendMessageCommand);
      if (sends.length === before) break; // bound tripped -> no relaunch
      const body = JSON.parse(
        sends[sends.length - 1].args[0].input.MessageBody as string,
      );
      expect(body.relaunchAttempts).toBe(attempts + 1);
      attempts = body.relaunchAttempts;
    }

    // Exactly CAP relaunches total across the whole run, then it STOPPED.
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(CAP);
    expect(attempts).toBe(CAP);

    // Reproduce the EXACT reviewer loop's tail: even if a committed claim at
    // the cap lingers with its VM gone, `reconcileCommittedClaim` on the NEXT
    // sweep must NOT resurrect it — the ONE bound is honored there too.
    const before = sqsMock.commandCalls(SendMessageCommand).length;
    setRunnerSetVms([]); // committed claim's VM reads dead
    setTableRows([
      claimForMapping({ microvmId: 'mvm-dead', relaunchAttempts: CAP }),
    ]);
    await handler();
    expect(sqsMock.commandCalls(SendMessageCommand).length).toBe(before);

    // And it raised loudly (exhausted error) rather than failing silently.
    const errRaised = (console.error as jest.Mock).mock.calls
      .map((c) => c[0])
      .some(
        (l: unknown) =>
          typeof l === 'string' &&
          l.includes('janitor: relaunch attempts exhausted'),
      );
    expect(errRaised).toBe(true);
    jest.restoreAllMocks();
  });
});

describe('queued-job-age measurement (queuedJobAgeAlarm backing)', () => {
  function emfLines(
    logSpy: ReturnType<typeof jest.spyOn>,
  ): Record<string, unknown>[] {
    return logSpy.mock.calls
      .map((c: unknown[]) => c[0] as string)
      .filter((l: string) => typeof l === 'string' && l.includes('"_aws"'))
      .map((l: string) => JSON.parse(l) as Record<string, unknown>);
  }

  function classEnvelope(
    logSpy: ReturnType<typeof jest.spyOn>,
    label: string,
  ): Record<string, unknown> | undefined {
    return emfLines(logSpy).find(
      (e) => e.SizeClass === label && e.OldestQueuedJobSeconds !== undefined,
    );
  }

  function truncatedEnvelope(
    logSpy: ReturnType<typeof jest.spyOn>,
  ): Record<string, unknown> | undefined {
    return emfLines(logSpy).find((e) => e.QueuedJobScanTruncated !== undefined);
  }

  /** Wire the org-scope installation repos + a per-status run listing. */
  function setRepos(repos: { owner: string; repo: string }[]): void {
    listInstallationReposMock.mockResolvedValue(repos);
  }

  /** One page of runs (no next page) for `queued`, empty for other statuses. */
  function queuedRunsPage(
    runs: { id: number; status: string; createdAt: string | undefined }[],
  ): void {
    listWorkflowRunsMock.mockImplementation(async (_t, _o, _r, status) =>
      status === 'queued'
        ? { runs, hasNextPage: false }
        : { runs: [], hasNextPage: false },
    );
  }

  /** One page of jobs (no next page) for every run. */
  function jobsPage(
    jobs: {
      id: number;
      status: string;
      labels: string[];
      startedAt: string | undefined;
      createdAt: string | undefined;
    }[],
  ): void {
    listWorkflowRunJobsMock.mockResolvedValue({ jobs, hasNextPage: false });
  }

  function twoClassEnv(): void {
    setEnv({
      SIZE_CLASSES_JSON: JSON.stringify({
        small: { imageArn: IMAGE_ARN_DEFAULT },
        large: { imageArn: IMAGE_ARN_DEFAULT },
      }),
    });
  }

  it('a queued job owned by a class sets OldestQueuedJobSeconds to its age and QueuedJobs to the count; other classes read 0', async () => {
    twoClassEnv();
    setRepos([{ owner: 'acme', repo: 'widgets' }]);
    queuedRunsPage([{ id: 11, status: 'queued', createdAt: undefined }]);
    jobsPage([
      {
        id: 101,
        status: 'queued',
        labels: ['self-hosted', 'small'],
        startedAt: undefined,
        createdAt: isoMinusSeconds(900),
      },
      {
        id: 102,
        status: 'queued',
        labels: ['self-hosted', 'small'],
        startedAt: undefined,
        createdAt: isoMinusSeconds(300),
      },
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    const small = classEnvelope(logSpy, 'small');
    expect(small?.OldestQueuedJobSeconds).toBe(900);
    expect(small?.QueuedJobs).toBe(2);
    const large = classEnvelope(logSpy, 'large');
    // OldestQueuedJobSeconds is published every sweep, 0 included: the
    // queued-age alarm treats its absence as the janitor having stopped.
    // QueuedJobs is published only when there is a queued job.
    expect(large?.OldestQueuedJobSeconds).toBe(0);
    expect(large?.QueuedJobs).toBeUndefined();
    // Per-class envelope carries RunnerSetId + SizeClass, like launcher metrics.
    expect(small?.RunnerSetId).toBe(RUNNER_SET_ID);
    const meta = (
      small?._aws as { CloudWatchMetrics: { Dimensions: string[][] }[] }
    ).CloudWatchMetrics[0];
    expect(meta.Dimensions).toEqual([['RunnerSetId', 'SizeClass']]);
    logSpy.mockRestore();
  });

  it('a job requesting a size-class label plus extra labels this set does not register still counts (the launcher registers a runner carrying the full label set, so GitHub routes it)', async () => {
    // Was previously asserted "owned by no class"; the launcher matches on the
    // PRESENCE of the class label, so this job IS served by 'small'.
    twoClassEnv();
    setRepos([{ owner: 'acme', repo: 'widgets' }]);
    queuedRunsPage([{ id: 11, status: 'queued', createdAt: undefined }]);
    jobsPage([
      {
        id: 101,
        status: 'queued',
        labels: ['self-hosted', 'small', 'gpu'],
        startedAt: undefined,
        createdAt: isoMinusSeconds(900),
      },
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(classEnvelope(logSpy, 'small')?.QueuedJobs).toBe(1);
    expect(classEnvelope(logSpy, 'small')?.OldestQueuedJobSeconds).toBe(900);
    logSpy.mockRestore();
  });

  it('a job with a size-class label and OS/arch labels (self-hosted, linux, ARM64, bh-small) counts for its class, like the launcher', async () => {
    setEnv({
      SIZE_CLASSES_JSON: JSON.stringify({
        'bh-small': { imageArn: IMAGE_ARN_DEFAULT },
      }),
    });
    setRepos([{ owner: 'acme', repo: 'widgets' }]);
    queuedRunsPage([{ id: 11, status: 'queued', createdAt: undefined }]);
    jobsPage([
      {
        id: 101,
        status: 'queued',
        labels: ['self-hosted', 'linux', 'ARM64', 'bh-small'],
        startedAt: undefined,
        createdAt: isoMinusSeconds(600),
      },
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(classEnvelope(logSpy, 'bh-small')?.QueuedJobs).toBe(1);
    expect(classEnvelope(logSpy, 'bh-small')?.OldestQueuedJobSeconds).toBe(600);
    logSpy.mockRestore();
  });

  it('a job requesting two size-class labels resolves to the same class the launcher would (last declared match wins)', async () => {
    twoClassEnv(); // declares { small, large } in that order
    setRepos([{ owner: 'acme', repo: 'widgets' }]);
    queuedRunsPage([{ id: 11, status: 'queued', createdAt: undefined }]);
    jobsPage([
      {
        id: 101,
        status: 'queued',
        labels: ['self-hosted', 'small', 'large'],
        startedAt: undefined,
        createdAt: isoMinusSeconds(720),
      },
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    // 'large' is declared after 'small', so last-match-wins picks 'large' \u2014
    // exactly resolveMatchedSizeClass in the launcher.
    expect(classEnvelope(logSpy, 'large')?.QueuedJobs).toBe(1);
    expect(classEnvelope(logSpy, 'large')?.OldestQueuedJobSeconds).toBe(720);
    expect(classEnvelope(logSpy, 'small')?.QueuedJobs).toBeUndefined();
    logSpy.mockRestore();
  });

  it('a job requesting no size-class label (only self-hosted) is not counted', async () => {
    twoClassEnv();
    setRepos([{ owner: 'acme', repo: 'widgets' }]);
    queuedRunsPage([{ id: 11, status: 'queued', createdAt: undefined }]);
    jobsPage([
      {
        id: 101,
        status: 'queued',
        labels: ['self-hosted'],
        startedAt: undefined,
        createdAt: isoMinusSeconds(900),
      },
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(classEnvelope(logSpy, 'small')?.QueuedJobs).toBeUndefined();
    expect(classEnvelope(logSpy, 'large')?.QueuedJobs).toBeUndefined();
    logSpy.mockRestore();
  });

  it('in_progress/completed jobs never count, but a still-queued job inside an in_progress run does', async () => {
    setEnv();
    setRepos([{ owner: 'acme', repo: 'widgets' }]);
    listWorkflowRunsMock.mockImplementation(async (_t, _o, _r, status) =>
      status === 'in_progress'
        ? {
            runs: [{ id: 22, status: 'in_progress', createdAt: undefined }],
            hasNextPage: false,
          }
        : { runs: [], hasNextPage: false },
    );
    listWorkflowRunJobsMock.mockResolvedValue({
      hasNextPage: false,
      jobs: [
        {
          id: 201,
          status: 'in_progress',
          labels: ['self-hosted', 'microvm'],
          startedAt: isoMinusSeconds(60),
          createdAt: isoMinusSeconds(1200),
        },
        {
          id: 202,
          status: 'completed',
          labels: ['self-hosted', 'microvm'],
          startedAt: isoMinusSeconds(600),
          createdAt: isoMinusSeconds(1200),
        },
        {
          // still queued even though its run is in_progress — counts.
          id: 203,
          status: 'queued',
          labels: ['self-hosted', 'microvm'],
          startedAt: undefined,
          createdAt: isoMinusSeconds(1500),
        },
      ],
    });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    const microvm = classEnvelope(logSpy, 'microvm');
    expect(microvm?.QueuedJobs).toBe(1);
    expect(microvm?.OldestQueuedJobSeconds).toBe(1500);
    logSpy.mockRestore();
  });

  it('repos scope scans the configured repos, not an installation listing', async () => {
    setEnv({
      SCOPE_JSON: JSON.stringify({
        kind: 'repos',
        repos: ['acme/widgets', 'acme/gadgets'],
      }),
    });
    queuedRunsPage([{ id: 11, status: 'queued', createdAt: undefined }]);
    jobsPage([
      {
        id: 101,
        status: 'queued',
        labels: ['self-hosted', 'microvm'],
        startedAt: undefined,
        createdAt: isoMinusSeconds(120),
      },
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(listInstallationReposMock).not.toHaveBeenCalled();
    const scannedRepos = listWorkflowRunsMock.mock.calls.map((c) => c[2]);
    expect(new Set(scannedRepos)).toEqual(new Set(['widgets', 'gadgets']));
    // Two repos each with one queued microvm job.
    expect(classEnvelope(logSpy, 'microvm')?.QueuedJobs).toBe(2);
    logSpy.mockRestore();
  });

  it('orgs scope scans the installation repos of every listed org', async () => {
    setEnv({
      SCOPE_JSON: JSON.stringify({ kind: 'orgs', orgs: ['acme', 'globex'] }),
    });
    listInstallationReposMock.mockImplementation(async (target) =>
      'org' in target && target.org === 'acme'
        ? [{ owner: 'acme', repo: 'widgets' }]
        : [{ owner: 'globex', repo: 'gadgets' }],
    );
    queuedRunsPage([{ id: 11, status: 'queued', createdAt: undefined }]);
    jobsPage([
      {
        id: 101,
        status: 'queued',
        labels: ['self-hosted', 'microvm'],
        startedAt: undefined,
        createdAt: isoMinusSeconds(120),
      },
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(listInstallationReposMock).toHaveBeenCalledWith({ org: 'acme' });
    expect(listInstallationReposMock).toHaveBeenCalledWith({ org: 'globex' });
    const scanned = listWorkflowRunsMock.mock.calls.map((c) => [c[0], c[2]]);
    expect(scanned).toEqual(
      expect.arrayContaining([
        [{ org: 'acme' }, 'widgets'],
        [{ org: 'globex' }, 'gadgets'],
      ]),
    );
    expect(classEnvelope(logSpy, 'microvm')?.QueuedJobs).toBe(2);
    logSpy.mockRestore();
  });

  it("orgs scope with repos scans the orgs' installation repos and each listed repo outside them", async () => {
    setEnv({
      SCOPE_JSON: JSON.stringify({
        kind: 'orgs',
        orgs: ['acme'],
        repos: ['my-user/my-user-repo', 'ACME/widgets'],
      }),
    });
    listInstallationReposMock.mockResolvedValue([
      { owner: 'acme', repo: 'widgets' },
    ]);
    queuedRunsPage([{ id: 11, status: 'queued', createdAt: undefined }]);
    jobsPage([
      {
        id: 101,
        status: 'queued',
        labels: ['self-hosted', 'microvm'],
        startedAt: undefined,
        createdAt: isoMinusSeconds(120),
      },
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(listInstallationReposMock).toHaveBeenCalledTimes(1);
    expect(listInstallationReposMock).toHaveBeenCalledWith({ org: 'acme' });
    const scanned = listWorkflowRunsMock.mock.calls.map((c) => [c[0], c[2]]);
    expect(scanned).toEqual(
      expect.arrayContaining([
        [{ org: 'acme' }, 'widgets'],
        [{ owner: 'my-user', repo: 'my-user-repo' }, 'my-user-repo'],
      ]),
    );
    // acme/widgets is scanned once, under its org, not again as a listed repo.
    expect(classEnvelope(logSpy, 'microvm')?.QueuedJobs).toBe(2);
    logSpy.mockRestore();
  });

  it('orgs scope: one org that cannot be read is counted and isolated; the other org is still scanned', async () => {
    setEnv({
      SCOPE_JSON: JSON.stringify({ kind: 'orgs', orgs: ['acme', 'globex'] }),
    });
    listInstallationReposMock.mockImplementation(async (target) => {
      if ('org' in target && target.org === 'globex') {
        throw new Error('no GitHub App installation found for globex');
      }
      return [{ owner: 'acme', repo: 'widgets' }];
    });
    queuedRunsPage([{ id: 11, status: 'queued', createdAt: undefined }]);
    jobsPage([
      {
        id: 101,
        status: 'queued',
        labels: ['self-hosted', 'microvm'],
        startedAt: undefined,
        createdAt: isoMinusSeconds(120),
      },
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);
    const errSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    await handler();

    const scanned = listWorkflowRunsMock.mock.calls.map((c) => [c[0], c[2]]);
    // Runs are listed once per status, so acme/widgets appears more than once.
    expect(scanned.length).toBeGreaterThan(0);
    expect(
      scanned.every(
        ([target, repo]) =>
          (target as { org: string }).org === 'acme' && repo === 'widgets',
      ),
    ).toBe(true);
    expect(classEnvelope(logSpy, 'microvm')?.QueuedJobs).toBe(1);
    const perSweep = emfLines(logSpy).find((e) => e.errors !== undefined) as {
      errors: number;
    };
    expect(perSweep.errors).toBe(1);
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it('one repo returning 403 is counted in errors and isolated; the other repos are still scanned and class metrics still emitted', async () => {
    setEnv({
      SCOPE_JSON: JSON.stringify({
        kind: 'repos',
        repos: ['acme/broken', 'acme/widgets'],
      }),
    });
    listWorkflowRunsMock.mockImplementation(async (_t, owner, repo, status) => {
      if (repo === 'broken') {
        throw new Error('github-client: GitHub API error 403');
      }
      return status === 'queued'
        ? {
            runs: [{ id: 11, status: 'queued', createdAt: undefined }],
            hasNextPage: false,
          }
        : { runs: [], hasNextPage: false };
    });
    jobsPage([
      {
        id: 101,
        status: 'queued',
        labels: ['self-hosted', 'microvm'],
        startedAt: undefined,
        createdAt: isoMinusSeconds(720),
      },
    ]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await handler();

    // The readable repo was still scanned and reported.
    expect(classEnvelope(logSpy, 'microvm')?.QueuedJobs).toBe(1);
    expect(classEnvelope(logSpy, 'microvm')?.OldestQueuedJobSeconds).toBe(720);
    // The unreadable repo bumped the sweep's errors counter.
    const perSweep = emfLines(logSpy).find((e) => e.errors !== undefined) as {
      errors: number;
    };
    expect(perSweep.errors).toBeGreaterThanOrEqual(1);
    jest.restoreAllMocks();
  });

  it('hitting the per-sweep run-listing cap sets QueuedJobScanTruncated to 1', async () => {
    // 60 repos x 2 status listings = 120 run listings > the 100 cap.
    setEnv({
      SCOPE_JSON: JSON.stringify({
        kind: 'repos',
        repos: Array.from({ length: 60 }, (_, i) => `acme/repo-${i}`),
      }),
    });
    listWorkflowRunsMock.mockResolvedValue({ runs: [], hasNextPage: false });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(truncatedEnvelope(logSpy)?.QueuedJobScanTruncated).toBe(1);
    logSpy.mockRestore();
  });

  it('paginates past 100 runs so the oldest queued jobs (on the last page) are still counted', async () => {
    setEnv();
    setRepos([{ owner: 'acme', repo: 'widgets' }]);
    // queued: page 1 is a full 100 runs (hasNextPage), page 2 is the single
    // oldest run \u2014 GitHub lists newest-first, so it is only reachable by paging.
    listWorkflowRunsMock.mockImplementation(
      async (_t, _o, _r, status, page) => {
        if (status !== 'queued') {
          return { runs: [], hasNextPage: false };
        }
        if (page === 1) {
          return {
            runs: Array.from({ length: 100 }, (_, i) => ({
              id: i + 1,
              status: 'queued',
              createdAt: undefined,
            })),
            hasNextPage: true,
          };
        }
        return {
          runs: [{ id: 999, status: 'queued', createdAt: undefined }],
          hasNextPage: false,
        };
      },
    );
    listWorkflowRunJobsMock.mockImplementation(async (_t, _o, _r, runId) => ({
      hasNextPage: false,
      jobs: [
        {
          id: runId + 100000,
          status: 'queued',
          labels: ['self-hosted', 'microvm'],
          startedAt: undefined,
          createdAt:
            runId === 999 ? isoMinusSeconds(3600) : isoMinusSeconds(60),
        },
      ],
    }));
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    const microvm = classEnvelope(logSpy, 'microvm');
    expect(microvm?.QueuedJobs).toBe(101);
    expect(microvm?.OldestQueuedJobSeconds).toBe(3600);
    expect(truncatedEnvelope(logSpy)).toBeUndefined();
    logSpy.mockRestore();
  });

  it('exhausting the job-listing budget mid-pagination sets QueuedJobScanTruncated to 1', async () => {
    setEnv();
    setRepos([{ owner: 'acme', repo: 'widgets' }]);
    queuedRunsPage([{ id: 11, status: 'queued', createdAt: undefined }]);
    // Every job page reports another page, so the run never finishes within the
    // per-sweep job budget \u2014 the scan must stop and flag truncation.
    listWorkflowRunJobsMock.mockResolvedValue({
      hasNextPage: true,
      jobs: [
        {
          id: 1,
          status: 'queued',
          labels: ['self-hosted', 'microvm'],
          startedAt: undefined,
          createdAt: isoMinusSeconds(300),
        },
      ],
    });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(truncatedEnvelope(logSpy)?.QueuedJobScanTruncated).toBe(1);
    logSpy.mockRestore();
  });

  it('an exact-fit scan that spends the budget precisely and finishes does not report truncation', async () => {
    // 50 repos x 2 status listings = exactly the 100 run-listing cap, all
    // empty and complete \u2014 the budget is spent to the unit with nothing left,
    // so truncated must be 0 (the fixed queueScanCapReached false-positive).
    setEnv({
      SCOPE_JSON: JSON.stringify({
        kind: 'repos',
        repos: Array.from({ length: 50 }, (_, i) => `acme/repo-${i}`),
      }),
    });
    listWorkflowRunsMock.mockResolvedValue({ runs: [], hasNextPage: false });
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(truncatedEnvelope(logSpy)).toBeUndefined();
    logSpy.mockRestore();
  });

  it('a clean sweep publishes no QueuedJobScanTruncated', async () => {
    setEnv();
    setRepos([{ owner: 'acme', repo: 'widgets' }]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(truncatedEnvelope(logSpy)).toBeUndefined();
    logSpy.mockRestore();
  });

  it('with metrics off, the scan makes no GitHub reads and emits nothing', async () => {
    setEnv({ EMIT_METRICS: 'false' });
    setRepos([{ owner: 'acme', repo: 'widgets' }]);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    expect(listInstallationReposMock).not.toHaveBeenCalled();
    expect(listWorkflowRunsMock).not.toHaveBeenCalled();
    expect(
      logSpy.mock.calls
        .map((c) => c[0] as string)
        .filter((l) => typeof l === 'string' && l.includes('"_aws"')),
    ).toHaveLength(0);
    logSpy.mockRestore();
  });

  it('under PAT auth with org scope the scan is skipped: no repo enumeration, no error counted, and no class metrics emitted (nothing pretends to be 0)', async () => {
    // listInstallationRepos 403s a PAT, so scanning would count a
    // sweepErrorsAlarm-tripping error every sweep. Skip it instead \u2014 and do
    // NOT emit OldestQueuedJobSeconds/QueuedJobs, so the missing-data-breaching
    // queuedJobAgeAlarm (which the construct refuses to synthesize here) is
    // never fed a fake healthy 0.
    twoClassEnv();
    setEnv({
      GH_AUTH_KIND: 'pat',
      SCOPE_JSON: JSON.stringify({ kind: 'org', org: 'acme' }),
      SIZE_CLASSES_JSON: JSON.stringify({
        small: { imageArn: IMAGE_ARN_DEFAULT },
        large: { imageArn: IMAGE_ARN_DEFAULT },
      }),
    });
    setRepos([{ owner: 'acme', repo: 'widgets' }]);
    const errorSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const logSpy = jest
      .spyOn(console, 'log')
      .mockImplementation(() => undefined);

    await handler();

    // Scan never started: no repo enumeration, no run reads.
    expect(listInstallationReposMock).not.toHaveBeenCalled();
    expect(listWorkflowRunsMock).not.toHaveBeenCalled();
    // No per-class queued-job envelopes emitted (nothing claims 0).
    expect(classEnvelope(logSpy, 'small')).toBeUndefined();
    expect(classEnvelope(logSpy, 'large')).toBeUndefined();
    // The skip is not an error: errors stays 0.
    expect(sweepCounters(logSpy).errors).toBe(0);
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
