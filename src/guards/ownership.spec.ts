import type { PrismaService } from '../common/prisma/prisma.service';
import type { PinoLogger } from 'nestjs-pino';
import type { ProductsService } from '../model/products/products.service';
import type { VouchersService } from '../model/vouchers/vouchers.service';
import type { NotificationsService } from '../model/notifications/notifications.service';
import type { CreateAddressDto } from '../model/addresses/dto/create-address.dto';
import { randomUUID } from 'node:crypto';
import { NotFoundException } from '@nestjs/common';
import { AddressesService } from '../model/addresses/addresses.service';
import { CartsService } from '../model/carts/carts.service';
import { ReviewsService } from '../model/reviews/reviews.service';
import { UserVouchersService } from '../model/user-vouchers/user-vouchers.service';
import { UserNotificationsService } from '../model/user-notifications/user-notifications.service';
import { ProductAnalyticsService } from '../model/product-analytics/product-analytics.service';
import type { JwtPayload } from '../integrations/accounts/accounts.interface';

const actor = { sub: randomUUID() } as JwtPayload;
const otherUser = randomUUID();
const id = randomUUID();
const logger = {
  setContext: jest.fn(),
  trace: jest.fn(),
} as unknown as PinoLogger;
function mockPrisma(value: object): PrismaService {
  return value as unknown as PrismaService;
}
function transaction<T extends object>(client: T) {
  return (fn: (tx: T) => unknown) => fn(client);
}

describe('Business resource ownership (mock database)', () => {
  it('creates address for the verified sub, not a forged request userId', async () => {
    const address = {
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      create: jest.fn().mockResolvedValue({}),
    };
    const prisma = mockPrisma({
      $transaction: jest.fn(transaction({ address, $queryRaw: jest.fn() })),
    });
    const service = new AddressesService(prisma, logger);
    await service.create(
      { userId: otherUser, isPrimary: false } as unknown as CreateAddressDto,
      actor,
    );
    expect(address.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: actor.sub,
        isPrimary: true,
      }) as unknown,
    });
  });
  it('scopes address read to owner and refuses another owner', async () => {
    const findUniqueOrThrow = jest
      .fn()
      .mockRejectedValue(new NotFoundException());
    const service = new AddressesService(
      mockPrisma({ address: { findUniqueOrThrow } }),
      logger,
    );
    await expect(service.findById(id, actor)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id, userId: actor.sub },
    });
  });
  it('scopes address update and does not allow owner reassignment through DTO', async () => {
    const address = {
      findUniqueOrThrow: jest
        .fn()
        .mockResolvedValue({ id, userId: actor.sub, recipientName: 'Old' }),
      update: jest
        .fn<Promise<object>, [{ data: object }]>()
        .mockResolvedValue({}),
    };
    const service = new AddressesService(
      mockPrisma({
        $transaction: transaction({ address, $queryRaw: jest.fn() }),
      }),
      logger,
    );
    await service.update(
      id,
      { recipientName: 'New', userId: otherUser } as {
        recipientName: string;
        userId: string;
      },
      actor,
    );
    expect(address.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id, userId: actor.sub } }),
    );
    const updateCall = address.update.mock.calls[0][0];
    expect(updateCall.data).not.toHaveProperty('userId');
  });
  it('creates carts lazily using verified user id', async () => {
    const cart = { upsert: jest.fn().mockResolvedValue({ id }) };
    const cartItem = { upsert: jest.fn().mockResolvedValue({}) };
    const service = new CartsService(
      logger,
      mockPrisma({ $transaction: transaction({ cart, cartItem }) }),
      {
        validateProduct: jest.fn().mockResolvedValue({}),
      } as unknown as ProductsService,
    );
    await service.addToCart(actor.sub, { productId: id, quantity: 1 });
    expect(cart.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: actor.sub },
        create: { userId: actor.sub },
      }),
    );
  });
  it('scopes review delete to owner', async () => {
    const remove = jest.fn().mockResolvedValue({});
    const service = new ReviewsService(
      mockPrisma({ review: { delete: remove } }),
      logger,
      {} as ProductsService,
    );
    await service.remove(id, actor);
    expect(remove).toHaveBeenCalledWith({ where: { id, userId: actor.sub } });
  });
  it('scopes voucher list to owner and exposes no direct use mutation', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const service = new UserVouchersService(
      mockPrisma({ userVoucher: { findMany } }),
      logger,
      {} as VouchersService,
    );
    await service.findByUser(actor);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: actor.sub } }),
    );
    expect('use' in service).toBe(false);
  });
  it('scopes notification read mutation to owner', async () => {
    const update = jest.fn().mockResolvedValue({});
    const service = new UserNotificationsService(
      logger,
      {} as NotificationsService,
      mockPrisma({ userNotification: { update } }),
    );
    await service.updateRead(id, actor);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id, userId: actor.sub } }),
    );
  });
  it('creates product analytics using verified current user', async () => {
    const create = jest.fn().mockResolvedValue({});
    const service = new ProductAnalyticsService(
      logger,
      mockPrisma({ productAnalytics: { create } }),
    );
    const forged = { productId: id, userId: otherUser };
    await service.create(forged, actor);
    expect(create).toHaveBeenCalledWith({
      data: { productId: id, userId: actor.sub },
    });
  });
});
