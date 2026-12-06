import { Injectable } from '@nestjs/common';
import {
  HealthCheckResult,
  HealthCheckService,
  HttpHealthIndicator,
  PrismaHealthIndicator,
} from '@nestjs/terminus';
import { RedisService } from '../../common/redis/redis.service';
import { PrismaService } from '../../common/prisma/prisma.service';

@Injectable()
export class HealthService {
  constructor(
    private health: HealthCheckService,
    private http: HttpHealthIndicator,
    private prismaHealth: PrismaHealthIndicator,
    private prisma: PrismaService,
    private redis: RedisService,
  ) {}

  healthCheck(): Promise<HealthCheckResult> {
    return this.health.check([
      () => Promise.resolve({ application: { status: 'up' as const } }),
      () => this.prismaHealth.pingCheck('db', this.prisma, { timeout: 5000 }),
      async () => ({
        redis: { status: (await this.redis.ping()) === 'PONG' ? 'up' : 'down' },
      }),
    ]);
  }

  dbCheck() {
    return this.prismaHealth.pingCheck('db', this.prisma, { timeout: 5000 });
  }
}
