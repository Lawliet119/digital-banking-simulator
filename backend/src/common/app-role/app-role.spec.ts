import {
  AppRole,
  getAppRole,
  parseAppRole,
  parseWorkerJobs,
  runsHttp,
  runsJob,
  runsWorkers,
} from './app-role';

describe('app-role', () => {
  describe('parseAppRole', () => {
    it('defaults to both when unset', () => {
      expect(parseAppRole(undefined)).toBe(AppRole.Both);
    });

    it.each([
      ['api', AppRole.Api],
      ['worker', AppRole.Worker],
      ['both', AppRole.Both],
      ['  API ', AppRole.Api],
      ['Worker', AppRole.Worker],
    ])('accepts %j', (raw, expected) => {
      expect(parseAppRole(raw)).toBe(expected);
    });

    it('rejects an unknown role instead of silently running as both', () => {
      expect(() => parseAppRole('apii')).toThrow(/Invalid APP_ROLE "apii"/);
      expect(() => parseAppRole('')).toThrow(/Invalid APP_ROLE/);
    });
  });

  describe('getAppRole', () => {
    it('reads APP_ROLE from the given environment', () => {
      expect(getAppRole({ APP_ROLE: 'worker' })).toBe(AppRole.Worker);
      expect(getAppRole({})).toBe(AppRole.Both);
    });
  });

  describe('what each role runs', () => {
    it.each([
      [AppRole.Api, true, false],
      [AppRole.Worker, false, true],
      [AppRole.Both, true, true],
    ])('%s → http=%s workers=%s', (role, http, workers) => {
      expect(runsHttp(role)).toBe(http);
      expect(runsWorkers(role)).toBe(workers);
    });
  });

  describe('WORKER_JOBS (BL-460)', () => {
    it('TC-460-01 unset or empty runs every job, so local development and the tests are unchanged', () => {
      expect([...parseWorkerJobs(undefined)].sort()).toEqual(['core', 'graph']);
      expect([...parseWorkerJobs('  ')].sort()).toEqual(['core', 'graph']);
    });

    it('TC-460-02 takes a comma list, ignoring case and spaces', () => {
      expect([...parseWorkerJobs('graph')]).toEqual(['graph']);
      expect([...parseWorkerJobs(' Core , GRAPH ')].sort()).toEqual(['core', 'graph']);
    });

    it('TC-460-03 rejects a typo instead of silently running nothing', () => {
      expect(() => parseWorkerJobs('grap')).toThrow(/Invalid WORKER_JOBS "grap"/);
      expect(() => parseWorkerJobs('core,,')).not.toThrow();
      expect(() => parseWorkerJobs(',')).toThrow(/Invalid WORKER_JOBS/);
    });

    it.each([
      [AppRole.Worker, 'core', 'core', true],
      [AppRole.Worker, 'graph', 'core', false],
      [AppRole.Worker, 'core', 'graph', false],
      [AppRole.Worker, 'graph', 'graph', true],
      [AppRole.Worker, undefined, 'graph', true],
      [AppRole.Both, undefined, 'core', true],
      [AppRole.Api, 'core,graph', 'core', false],
      [AppRole.Api, undefined, 'graph', false],
    ] as const)(
      'TC-460-04 %s with WORKER_JOBS=%s runsJob(%s) = %s',
      (role, jobs, job, expected) => {
        expect(runsJob(job, role, { WORKER_JOBS: jobs })).toBe(expected);
      },
    );
  });
});
