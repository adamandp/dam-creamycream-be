import axios, { AxiosHeaders, type AxiosResponse } from 'axios';
import { randomUUID } from 'node:crypto';
import { AccountsConfig } from '../../config/accounts.config';
import { AccountsClient } from './accounts.client';

describe('Accounts Service application role compatibility', () => {
  const id = randomUUID();
  const bearer = 'Bearer test-access-token';
  const roles = { CUSTOMER: 'SHOPPER', STORE_ADMIN: 'MERCHANT' };
  const config: Pick<AccountsConfig, 'baseUrl' | 'roles'> = {
    baseUrl: 'https://accounts.example.test',
    roles,
  };
  const client = new AccountsClient(config as AccountsConfig);
  const profile = {
    id,
    username: 'test-user',
    name: 'Test User',
    imageUrl: null,
    isActive: true,
    role: roles.CUSTOMER,
    isGuest: false,
    mustChangePassword: false,
  };
  function respond(data: unknown, status = 200) {
    const response: AxiosResponse<unknown> = {
      data: { data },
      status,
      statusText: String(status),
      headers: {},
      config: { headers: new AxiosHeaders() },
    };
    return jest.spyOn(axios, 'request').mockResolvedValue(response);
  }
  afterEach(() => jest.restoreAllMocks());
  it.each([roles.CUSTOMER, roles.STORE_ADMIN])(
    'accepts configured role %s for profile and assignment',
    async (role) => {
      const mock = respond({ ...profile, role });
      await expect(client.profile(bearer, id, role)).resolves.toMatchObject({
        id,
        role,
      });
      await expect(client.validateTarget(id, bearer)).resolves.toBeUndefined();
      expect(mock).toHaveBeenCalledTimes(2);
      expect(mock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          method: 'GET',
          url: config.baseUrl + '/users/' + id,
          headers: { authorization: bearer },
        }),
      );
    },
  );
  it.each(['JOBIS', 'GUEST', 'ACCOUNT_ADMIN'])(
    'rejects other application role %s as a target and current profile',
    async (role) => {
      respond({ ...profile, role });
      await expect(client.validateTarget(id, bearer)).rejects.toMatchObject({
        status: 403,
      });
      await expect(
        client.profile(bearer, id, roles.CUSTOMER),
      ).rejects.toMatchObject({
        status: 403,
      });
    },
  );
  it('rejects guest identity even if role code matches', async () => {
    respond({ ...profile, isGuest: true });
    await expect(client.validateTarget(id, bearer)).rejects.toMatchObject({
      status: 403,
    });
  });
  it('rejects a live role change even between allowed roles', async () => {
    respond({ ...profile, role: roles.STORE_ADMIN });
    await expect(
      client.profile(bearer, id, roles.CUSTOMER),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('rejects a restricted actor but permits assignment to a provisioned account', async () => {
    respond({ ...profile, mustChangePassword: true });
    await expect(
      client.profile(bearer, id, roles.CUSTOMER),
    ).rejects.toMatchObject({ status: 403 });
    await expect(client.validateTarget(id, bearer)).resolves.toBeUndefined();
  });
  it('requires current password state in account responses', async () => {
    respond({ ...profile, mustChangePassword: undefined });
    await expect(
      client.profile(bearer, id, roles.CUSTOMER),
    ).rejects.toMatchObject({ status: 502 });
  });
  it('rejects inactive or mismatched account', async () => {
    respond({ ...profile, isActive: false });
    await expect(client.validateTarget(id, bearer)).rejects.toMatchObject({
      status: 403,
    });
    jest.restoreAllMocks();
    respond({ ...profile, id: randomUUID() });
    await expect(client.validateTarget(id, bearer)).rejects.toMatchObject({
      status: 403,
    });
  });
  it('rejects malformed profile and preserves upstream permission failures', async () => {
    respond({ id, isActive: true });
    await expect(client.validateTarget(id, bearer)).rejects.toMatchObject({
      status: 403,
    });
    jest.restoreAllMocks();
    respond(null, 403);
    await expect(client.validateTarget(id, bearer)).rejects.toMatchObject({
      status: 403,
    });
  });
});
