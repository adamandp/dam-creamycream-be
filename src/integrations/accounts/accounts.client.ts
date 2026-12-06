import {
  Injectable,
  BadGatewayException,
  HttpException,
  ForbiddenException,
} from '@nestjs/common';
import axios from 'axios';
import { AccountsConfig } from '../../config/accounts.config';
import { z } from 'zod';

const profileSchema = z.object({
  id: z.uuid(),
  username: z.string().nullable(),
  name: z.string().nullable(),
  imageUrl: z.string().nullable(),
  isActive: z.boolean(),
  role: z.string().min(1),
  isGuest: z.boolean(),
  mustChangePassword: z.boolean(),
});
const profileResponseSchema = z.object({ data: profileSchema });
@Injectable()
export class AccountsClient {
  constructor(private readonly config: AccountsConfig) {}
  private async call(
    method: string,
    path: string,
    headers: Record<string, string> = {},
    data?: unknown,
  ) {
    try {
      return await axios.request<unknown>({
        method,
        url: this.config.baseUrl + path,
        headers,
        data,
        timeout: 5000,
        maxRedirects: 0,
        maxContentLength: 4 * 1024 * 1024,
        maxBodyLength: 2 * 1024 * 1024,
        validateStatus: () => true,
      });
    } catch {
      throw new BadGatewayException('Accounts Service unavailable');
    }
  }
  private isCommerceAccount(profile: z.infer<typeof profileSchema>): boolean {
    return (
      profile.isActive &&
      !profile.isGuest &&
      Object.values(this.config.roles).includes(profile.role)
    );
  }
  async profile(
    authorization: string,
    expectedId: string,
    expectedRole: string,
  ) {
    const res = await this.call('GET', '/users/me', { authorization });
    if (res.status !== 200)
      throw new HttpException(
        'Unable to retrieve account profile',
        [401, 403, 404].includes(res.status) ? res.status : 502,
      );
    const parsed = profileResponseSchema.safeParse(res.data);
    if (
      !parsed.success ||
      parsed.data.data.id !== expectedId ||
      !parsed.data.data.isActive
    )
      throw new BadGatewayException('Invalid account profile');
    if (
      !this.isCommerceAccount(parsed.data.data) ||
      parsed.data.data.role !== expectedRole ||
      parsed.data.data.mustChangePassword
    )
      throw new ForbiddenException(
        'Account role or password state is not permitted in CreamyCream',
      );
    return parsed.data.data;
  }
  async validateTarget(id: string, authorization: string) {
    if (!z.uuid().safeParse(id).success) throw new ForbiddenException();
    const res = await this.call('GET', '/users/' + id, { authorization });
    if (res.status !== 200)
      throw new HttpException(
        'Unable to validate target account',
        [401, 403, 404].includes(res.status) ? res.status : 502,
      );
    const result = profileResponseSchema.safeParse(res.data);
    if (
      !result.success ||
      result.data.data.id !== id ||
      !this.isCommerceAccount(result.data.data)
    )
      throw new ForbiddenException('Invalid target account');
  }
}
