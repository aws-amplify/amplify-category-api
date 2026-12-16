import { waitForDatabaseConnection } from '../../../amplify-e2e-core/src/utils/rds';

describe('waitForDatabaseConnection', () => {
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('resolves immediately when the first connection attempt succeeds', async () => {
    const check = jest.fn().mockResolvedValue(undefined);
    await waitForDatabaseConnection(check, { delayMS: 1 });
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('keeps retrying while the connection is refused, then resolves', async () => {
    const check = jest
      .fn()
      .mockRejectedValueOnce(new Error('connect ETIMEDOUT'))
      .mockRejectedValueOnce(new Error('connect ETIMEDOUT'))
      .mockResolvedValue(undefined);
    await waitForDatabaseConnection(check, { delayMS: 1 });
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('throws with the last connection error when the database never becomes reachable', async () => {
    const check = jest.fn().mockRejectedValue(new Error('connect ETIMEDOUT'));
    await expect(waitForDatabaseConnection(check, { delayMS: 1, timeoutMS: 50 })).rejects.toThrow(
      'Timed out waiting for the database to accept connections: connect ETIMEDOUT',
    );
    expect(check.mock.calls.length).toBeGreaterThan(1);
  });
});
