import { Test } from '@nestjs/testing';
import { NestExpressApplication } from '@nestjs/platform-express';
import {
  generateKeyPairSync,
  randomUUID,
  createHmac,
  createHash,
} from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import request, {
  type Test as HttpTest,
  type Response as HttpResponse,
} from 'supertest';
import type { OpenAPIObject } from '@nestjs/swagger';
import axios, { type AxiosRequestConfig } from 'axios';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/config/app.config';
import { PaymentsService } from '../src/model/payments/payments.service';
import { buildOpenApiDocument } from '../src/config/openapi.config';

type CheckoutBody = {
  order: { addressId: string; voucherIds?: string[]; userId?: string };
  orderItems: { productId: string; quantity: number }[];
  shipment: { courier: string; service: string; cost?: number };
};
type PaymentResponse = {
  id: string;
  amount: number;
  status: string;
  orderId: string;
  finalPrice: number;
};
function dataOf(response: HttpResponse): PaymentResponse {
  return (response.body as { data: PaymentResponse }).data;
}
type Doc = OpenAPIObject & {
  paths: Record<
    string,
    {
      post?: {
        security?: unknown;
        parameters?: unknown;
        'x-required-roles'?: unknown;
      };
    }
  >;
};
function specOf(response: HttpResponse) {
  return response.body as Doc;
}

describe('Checkout/payment HTTP pipeline (isolated services)', () => {
  let app: NestExpressApplication, db: PrismaService;
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const customer = randomUUID(),
    other = randomUUID();
  const secret = 'test-webhook-secret';
  const paymentInput = {
    paymentMethod: 'QRIS',
    customer: {
      name: 'Fixture',
      email: 'fixture@example.com',
      phone: '08123456789',
    },
  };
  const remoteByOrder = new Map<
    string,
    {
      id: string;
      referenceId: string;
      amount: number;
      paymentMethod: string;
      status: string;
      currency: string;
      updatedAt: string;
      transactionId: string;
      paymentInstructions: object;
    }
  >();
  const jwt = new JwtService();
  let paymentRequests: jest.SpiedFunction<typeof axios.request>;
  let shippingRequests: jest.SpiedFunction<typeof axios.post>;
  const token = (sub = customer, role = 'CUSTOMER') => {
    const now = Math.floor(Date.now() / 1000);
    return jwt.sign(
      {
        sub,
        sid: randomUUID(),
        jti: randomUUID(),
        iat: now,
        exp: now + 900,
        token_use: 'access',
        role,
        permissions: [],
        must_change_password: false,
      },
      {
        algorithm: 'RS256',
        privateKey: keys.privateKey
          .export({ type: 'pkcs8', format: 'pem' })
          .toString(),
      },
    );
  };
  let productId: string,
    addressId: string,
    cartId: string,
    voucherId: string,
    orderId: string;
  const providerStatus = 'PENDING';
  const key = randomUUID();
  let testIp = 1;
  beforeEach(() => {
    testIp++;
  });
  const auth = (r: HttpTest, sub = customer, role = 'CUSTOMER') =>
    r
      .set('X-Forwarded-For', '192.0.2.' + testIp)
      .set('Authorization', 'Bearer ' + token(sub, role));
  const payload = () => ({
    order: { addressId, voucherIds: [voucherId], userId: other },
    orderItems: [{ productId, quantity: 2 }],
    shipment: { courier: 'jne', service: 'REG', cost: 1 },
  });
  const checkout = (id = key, body: CheckoutBody = payload()) =>
    auth(request(app.getHttpServer()).post('/orders/checkout'))
      .set('Idempotency-Key', id)
      .send(body);
  beforeAll(async () => {
    for (const [name, protocol] of [
      ['DATABASE_URL', 'postgresql:'],
      ['REDIS_URL', 'redis:'],
    ] as const) {
      const u = new URL(process.env[name] ?? 'invalid');
      if (
        u.protocol !== protocol ||
        !['localhost', '127.0.0.1'].includes(u.hostname) ||
        (name === 'DATABASE_URL' && !u.pathname.endsWith('_test'))
      )
        throw new Error('E2E requires dedicated loopback test services');
    }
    Object.assign(process.env, {
      NODE_ENV: 'test',
      ACCOUNTS_JWT_PUBLIC_KEY: keys.publicKey
        .export({ type: 'spki', format: 'pem' })
        .toString(),
      ACCOUNTS_SERVICE_URL: 'http://127.0.0.1:9999',
      ROLE_STORE_ADMIN: 'STORE_ADMIN',
      ROLE_CUSTOMER: 'CUSTOMER',
      FRONTEND_ORIGINS: 'http://localhost:3001',
      SHIPPING_ORIGIN_ID: '123',
      RAJAONGKIR_BASE_URL: 'http://127.0.0.1:9997',
      RAJAONGKIR_API_KEY: 'fixture',
      PAYMENT_SERVICE_URL: 'http://127.0.0.1:9998',
      PAYMENT_INTERNAL_HMAC_SECRET: 'internal-secret',
      WEBHOOK_CALLBACK_SECRET: secret,
      QSTASH_URL: 'https://qstash.upstash.io',
      QSTASH_TOKEN: 'fixture',
      QSTASH_CURRENT_SIGNING_KEY: 'fixture-current',
      QSTASH_NEXT_SIGNING_KEY: 'fixture-next',
      PUBLIC_BASE_URL: 'https://store.example.com/core-service',
      LOG_LEVEL: 'silent',
    });
    shippingRequests = jest.spyOn(axios, 'post').mockResolvedValue({
      data: {
        data: [{ code: 'jne', service: 'REG', cost: 10000, etd: '2-3' }],
      },
    });
    paymentRequests = jest
      .spyOn(axios, 'request')
      .mockImplementation((config: AxiosRequestConfig) => {
        const url = new URL(config.url ?? '');
        if (url.pathname === '/payments' && config.method === 'POST') {
          if (typeof config.data !== 'string')
            throw new Error('Expected JSON payment request');
          const body = JSON.parse(config.data) as {
            referenceId: string;
            amount: number;
            paymentMethod: string;
          };
          expect(config.headers?.['X-Internal-Signature']).toMatch(
            /^[a-f0-9]{64}$/,
          );
          expect(config.headers?.['Idempotency-Key']).toBeDefined();
          const existing = remoteByOrder.get(body.referenceId);
          if (existing)
            return Promise.resolve({ status: 200, data: { data: existing } });
          const remote = {
            id: randomUUID(),
            referenceId: body.referenceId,
            amount: body.amount,
            paymentMethod: body.paymentMethod,
            currency: 'IDR',
            status: providerStatus,
            updatedAt: new Date().toISOString(),
            transactionId: randomUUID(),
            paymentInstructions: { qr: 'fixture' },
          };
          remoteByOrder.set(body.referenceId, remote);
          return Promise.resolve({ status: 200, data: { data: remote } });
        }
        if (url.pathname === '/payments' && config.method === 'GET')
          return Promise.resolve({
            status: 200,
            data: {
              data: [...remoteByOrder.values()].filter(
                (p) => p.referenceId === url.searchParams.get('referenceId'),
              ),
            },
          });
        const id = url.pathname.split('/')[2];
        const remote = [...remoteByOrder.values()].find((p) => p.id === id);
        if (!remote) return Promise.resolve({ status: 404, data: {} });
        if (url.pathname.endsWith('/cancel')) remote.status = 'CANCELLED';
        remote.updatedAt = new Date().toISOString();
        return Promise.resolve({ status: 200, data: { data: remote } });
      });
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>({
      logger: false,
      rawBody: true,
    });
    configureApp(app);
    app.set('trust proxy', ['loopback']);
    await app.init();
    db = app.get(PrismaService);
    const category = await db.category.create({
      data: { name: 'Test category' },
    });
    const product = await db.product.create({
      data: {
        categoryId: category.id,
        name: 'Test product',
        price: 7500,
        weightGrams: 250,
        isActive: true,
        inventory: { create: { quantity: 5, isActive: true } },
      },
    });
    productId = product.id;
    const address = await db.address.create({
      data: {
        userId: customer,
        recipientName: 'Fixture',
        destinationId: 456,
        recipientPhoneNumber: '080000000',
        province: 'Test',
        city: 'Test',
        subdistrict: 'Test',
        village: 'Test',
        postalCode: '00000',
        address: 'Test',
      },
    });
    addressId = address.id;
    const cart = await db.cart.create({
      data: {
        userId: customer,
        cartItems: { create: { productId, quantity: 4 } },
      },
    });
    cartId = cart.id;
    const voucher = await db.voucher.create({
      data: {
        code: randomUUID(),
        name: 'Fixture',
        type: 'FIXED',
        group: 'CHECKOUT',
        value: 5000,
        minimumPurchase: 1000,
        isActive: true,
        startDate: new Date(Date.now() - 60000),
        endDate: new Date(Date.now() + 3600000),
        maxRedeemed: 2,
      },
    });
    voucherId = voucher.id;
    await db.userVoucher.create({
      data: {
        userId: customer,
        voucherId,
        claimedAt: new Date(),
        expiredAt: new Date(Date.now() + 3600000),
      },
    });
  }, 30000);
  afterAll(async () => {
    jest.restoreAllMocks();
    await app?.close();
  });
  it('publishes liveness, removes legacy auth, and enforces access roles', async () => {
    await request(app.getHttpServer()).get('/health').expect(200);
    await request(app.getHttpServer()).post('/auth/login').expect(404);
    await request(app.getHttpServer()).get('/orders/me').expect(401);
    await auth(
      request(app.getHttpServer()).get('/orders'),
      customer,
      'ACCOUNT_ADMIN',
    ).expect(403);
    await auth(
      request(app.getHttpServer()).get('/orders'),
      customer,
      'CUSTOMER',
    ).expect(403);
  });
  it('exposes generated OpenAPI with matching role and validation contracts', async () => {
    buildOpenApiDocument(app);
    const r = await request(app.getHttpServer())
      .get('/swagger/json')
      .expect(200);
    const spec = specOf(r);
    expect(spec.paths['/orders/checkout']?.post?.security).toEqual([
      { accessToken: [] },
    ]);
    expect(spec.paths['/orders/checkout']?.post?.['x-required-roles']).toEqual([
      'CUSTOMER',
    ]);
    expect(spec.paths['/orders/checkout']?.post?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Idempotency-Key', required: true }),
      ]),
    );
    expect(spec.paths['/payments/webhook']?.post?.security).toEqual([
      { paymentWebhookSignature: [] },
    ]);
    for (const path of ['/payments/expire-checkout', '/payments/reconcile']) {
      expect(spec.paths[path]?.post?.parameters).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'Upstash-Signature',
            required: true,
          }),
        ]),
      );
    }
    expect(spec.components?.schemas?.CheckOutDto).toBeDefined();
    expect(
      Object.values(spec.paths).reduce(
        (n: number, path) => n + Object.keys(path).length,
        0,
      ),
    ).toBe(96);
  });
  it('rejects invalid quantities and another account address', async () => {
    await checkout(randomUUID(), {
      ...payload(),
      orderItems: [{ productId, quantity: -1 }],
    }).expect(400);
    await auth(request(app.getHttpServer()).post('/orders/checkout'), other)
      .set('Idempotency-Key', randomUUID())
      .send(payload())
      .expect(404);
  });
  it('creates server-priced order, reserves stock, and replays idempotently', async () => {
    const r = await checkout().expect(201);
    orderId = dataOf(r).orderId;
    expect(dataOf(r).finalPrice).toBe(20000);
    expect(
      shippingRequests.mock.calls.some(
        ([, body]) =>
          typeof body === 'string' &&
          new URLSearchParams(body).get('weight') === '500',
      ),
    ).toBe(true);
    const replay = await checkout().expect(201);
    expect(dataOf(replay).orderId).toBe(orderId);
    await checkout(key, {
      ...payload(),
      orderItems: [{ productId, quantity: 1 }],
    }).expect(409);
    const stock = await db.inventory.findUniqueOrThrow({
      where: { productId },
    });
    expect(stock.reservedQuantity).toBe(2);
    expect(stock.quantity).toBe(5);
    expect(
      (await db.order.findUniqueOrThrow({ where: { id: orderId } })).userId,
    ).toBe(customer);
    expect(
      (
        await db.cartItem.findUniqueOrThrow({
          where: { cartId_productId: { cartId, productId } },
        })
      ).quantity,
    ).toBe(2);
  });
  it('rejects cross-account access and uses one upstream payment idempotency key', async () => {
    await auth(
      request(app.getHttpServer()).get('/orders/' + orderId),
      other,
    ).expect(404);
    await auth(
      request(app.getHttpServer()).post('/payments/' + orderId + '/start'),
      other,
    )
      .send(paymentInput)
      .expect(404);
    const r = await auth(
      request(app.getHttpServer()).post('/payments/' + orderId + '/start'),
    )
      .send(paymentInput)
      .expect(201);
    const again = await auth(
      request(app.getHttpServer()).post('/payments/' + orderId + '/start'),
    )
      .send(paymentInput)
      .expect(201);
    expect(dataOf(again).id).toBe(dataOf(r).id);
    expect(dataOf(r).amount).toBe(20000);
    const calls = paymentRequests.mock.calls.filter(
      ([c]) =>
        c.method === 'POST' && new URL(c.url ?? '').pathname === '/payments',
    );
    expect(calls).toHaveLength(2);
    expect(calls[0][0].headers?.['Idempotency-Key']).toBe(
      calls[1][0].headers?.['Idempotency-Key'],
    );
    await auth(
      request(app.getHttpServer()).post('/payments/' + orderId + '/start'),
    )
      .send({ ...paymentInput, paymentMethod: 'BCA_VA' })
      .expect(409);
  });
  const callback = (data: unknown, valid = true) => {
    const eventId = randomUUID(),
      ts = Math.floor(Date.now() / 1000).toString();
    const body = JSON.stringify({
      eventId,
      eventType: 'payment.status_changed',
      data,
    });
    const sig = createHmac('sha256', secret)
      .update(ts + '.' + eventId + '.')
      .update(body)
      .digest('hex');
    return request(app.getHttpServer())
      .post('/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Timestamp', ts)
      .set('X-Webhook-Event-Id', eventId)
      .set('X-Webhook-Signature', valid ? sig : '0'.repeat(64))
      .send(body);
  };
  it('rejects invalid callbacks and amount mismatches; settles inventory exactly once', async () => {
    const remote = remoteByOrder.get(orderId)!;
    await callback(remote, false).expect(403);
    await callback({ ...remote, amount: 1 }).expect(409);
    await callback(remote).expect(200);
    expect(
      (await db.order.findUniqueOrThrow({ where: { id: orderId } })).status,
    ).toBe('PENDING');
    remote.status = 'PAID';
    remote.updatedAt = new Date().toISOString();
    await callback(remote).expect(200);
    await callback(remote).expect(200);
    expect(
      (await db.order.findUniqueOrThrow({ where: { id: orderId } })).status,
    ).toBe('PAID');
    const inventory = await db.inventory.findUniqueOrThrow({
      where: { productId },
    });
    expect(inventory.quantity).toBe(3);
    expect(inventory.reservedQuantity).toBe(0);
  });
  it('cancels an uninitialized payment and releases reserved inventory', async () => {
    const r = await checkout(randomUUID(), {
      ...payload(),
      order: { addressId },
      orderItems: [{ productId, quantity: 1 }],
    }).expect(201);
    const id = dataOf(r).orderId;
    await auth(
      request(app.getHttpServer()).post('/payments/' + id + '/cancel'),
    ).expect(200);
    expect((await db.order.findUniqueOrThrow({ where: { id } })).status).toBe(
      'CANCELLED',
    );
    expect(
      (await db.inventory.findUniqueOrThrow({ where: { productId } }))
        .reservedQuantity,
    ).toBe(0);
  });

  async function fixture(stock = 5, quantity = 5) {
    const sub = randomUUID();
    const category = await db.category.create({
      data: { name: 'Fixture ' + sub },
    });
    const product = await db.product.create({
      data: {
        categoryId: category.id,
        name: 'Fixture',
        price: 10000,
        weightGrams: 250,
        isActive: true,
        inventory: { create: { quantity: stock, isActive: true } },
      },
    });
    const address = await db.address.create({
      data: {
        userId: sub,
        recipientName: 'Original',
        destinationId: 456,
        recipientPhoneNumber: '08123456789',
        province: 'Test',
        city: 'Test',
        subdistrict: 'Test',
        village: 'Test',
        postalCode: '00000',
        address: 'Original street',
        isPrimary: true,
      },
    });
    const cart = await db.cart.create({
      data: {
        userId: sub,
        cartItems: { create: { productId: product.id, quantity } },
      },
    });
    const send = (id = randomUUID(), q = 1) =>
      auth(request(app.getHttpServer()).post('/orders/checkout'), sub)
        .set('Idempotency-Key', id)
        .send({
          order: { addressId: address.id },
          orderItems: [{ productId: product.id, quantity: q }],
          shipment: { courier: 'jne', service: 'REG' },
        });
    return { sub, product, address, cart, send };
  }
  it('limits pending orders and expires abandoned checkout with exactly-once release', async () => {
    const f = await fixture();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++)
      ids.push(dataOf(await f.send().expect(201)).orderId);
    await f.send().expect(409);
    const past = new Date(Date.now() - 1000);
    await db.payment.update({
      where: { orderId: ids[0] },
      data: { expiryDate: past, nextCheckAt: past },
    });
    const service = app.get(PaymentsService);
    await Promise.all([service.reconcileDue(), service.reconcileDue()]);
    expect(
      (await db.order.findUniqueOrThrow({ where: { id: ids[0] } })).status,
    ).toBe('CANCELLED');
    expect(
      (
        await db.inventory.findUniqueOrThrow({
          where: { productId: f.product.id },
        })
      ).reservedQuantity,
    ).toBe(2);
    await f.send().expect(201);
  });
  it('authenticates delayed checkout expiration and releases exactly once', async () => {
    const f = await fixture();
    const orderId = dataOf(await f.send().expect(201)).orderId;
    const raw = JSON.stringify({ orderId });
    const now = Math.floor(Date.now() / 1000);
    const signature = jwt.sign(
      {
        iss: 'Upstash',
        sub: process.env.PUBLIC_BASE_URL + '/payments/expire-checkout',
        iat: now,
        nbf: now - 1,
        exp: now + 60,
        jti: randomUUID(),
        body: createHash('sha256').update(raw).digest('base64url'),
      },
      { secret: 'fixture-current', algorithm: 'HS256' },
    );
    const expire = (signed = true) => {
      const req = request(app.getHttpServer())
        .post('/payments/expire-checkout')
        .set('Content-Type', 'application/json');
      if (signed) req.set('Upstash-Signature', signature);
      return req.send(raw);
    };
    await expire(false).expect(403);
    await expire().expect(503);
    const past = new Date(Date.now() - 1000);
    await db.payment.update({
      where: { orderId },
      data: { expiryDate: past, nextCheckAt: past },
    });
    await Promise.all([expire().expect(200), expire().expect(200)]);
    expect(
      (await db.order.findUniqueOrThrow({ where: { id: orderId } })).status,
    ).toBe('CANCELLED');
    expect(
      (
        await db.inventory.findUniqueOrThrow({
          where: { productId: f.product.id },
        })
      ).reservedQuantity,
    ).toBe(0);
  });
  it('protects physical stock in concurrent checkouts', async () => {
    const f = await fixture(1, 2);
    const results = await Promise.all([f.send(), f.send()]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(
      (
        await db.inventory.findUniqueOrThrow({
          where: { productId: f.product.id },
        })
      ).reservedQuantity,
    ).toBe(1);
    expect(await db.order.count({ where: { userId: f.sub } })).toBe(1);
  });
  it('retains reserved stock after ambiguous upstream creation and permits same-key retry', async () => {
    const f = await fixture();
    const order = dataOf(await f.send().expect(201)).orderId;
    const mock = paymentRequests;
    mock.mockRejectedValueOnce(new Error('provider timeout'));
    await auth(
      request(app.getHttpServer()).post('/payments/' + order + '/start'),
      f.sub,
    )
      .send(paymentInput)
      .expect(502);
    const pending = await db.payment.findUniqueOrThrow({
      where: { orderId: order },
    });
    expect(pending.initializationStartedAt).not.toBeNull();
    expect(pending.externalPaymentId).toBeNull();
    await app.get(PaymentsService).reconcileDue();
    expect(
      (
        await db.inventory.findUniqueOrThrow({
          where: { productId: f.product.id },
        })
      ).reservedQuantity,
    ).toBe(1);
    const retry = await auth(
      request(app.getHttpServer()).post('/payments/' + order + '/start'),
      f.sub,
    )
      .send(paymentInput)
      .expect(201);
    expect(dataOf(retry).id).toBeDefined();
    await auth(
      request(app.getHttpServer()).post('/payments/' + order + '/cancel'),
      f.sub,
    ).expect(200);
    expect(
      (await db.order.findUniqueOrThrow({ where: { id: order } })).status,
    ).toBe('CANCELLED');
    expect(
      (
        await db.inventory.findUniqueOrThrow({
          where: { productId: f.product.id },
        })
      ).reservedQuantity,
    ).toBe(0);
  });
  it('does not release stock when cancelling a payment whose creation is uncertain', async () => {
    const f = await fixture();
    const order = dataOf(await f.send().expect(201)).orderId;
    paymentRequests.mockRejectedValueOnce(new Error('provider timeout'));
    await auth(
      request(app.getHttpServer()).post('/payments/' + order + '/start'),
      f.sub,
    )
      .send(paymentInput)
      .expect(502);
    const r = await auth(
      request(app.getHttpServer()).post('/payments/' + order + '/cancel'),
      f.sub,
    ).expect(200);
    expect(dataOf(r).status).toBe('PENDING');
    expect(
      (
        await db.inventory.findUniqueOrThrow({
          where: { productId: f.product.id },
        })
      ).reservedQuantity,
    ).toBe(1);
  });
  it('preserves checkout address snapshot and enforces a single primary address', async () => {
    const f = await fixture();
    const order = dataOf(await f.send().expect(201)).orderId;
    await auth(
      request(app.getHttpServer()).patch('/addresses/' + f.address.id),
      f.sub,
    )
      .send({ address: 'Updated street' })
      .expect(200);
    expect(
      (await db.order.findUniqueOrThrow({ where: { id: order } }))
        .addressSnapshot,
    ).toMatchObject({ address: 'Original street' });
    const {
      id: omittedId,
      createdAt: omittedCreatedAt,
      updatedAt: omittedUpdatedAt,
      ...data
    } = f.address;
    expect(omittedId).toBe(f.address.id);
    expect(omittedCreatedAt).toBeInstanceOf(Date);
    expect(omittedUpdatedAt).toBeInstanceOf(Date);
    const second = await db.address.create({
      data: { ...data, isPrimary: false },
    });
    await auth(
      request(app.getHttpServer()).patch('/addresses/' + second.id),
      f.sub,
    )
      .send({ isPrimary: true })
      .expect(200);
    expect(
      await db.address.count({ where: { userId: f.sub, isPrimary: true } }),
    ).toBe(1);
    expect(
      (await db.address.findUniqueOrThrow({ where: { id: second.id } }))
        .isPrimary,
    ).toBe(true);
    await auth(
      request(app.getHttpServer()).patch('/addresses/' + second.id),
      f.sub,
    )
      .send({ isPrimary: false })
      .expect(409);
  });
  it('enforces account-based limits and denies assignment without explicit permission', async () => {
    const sub = randomUUID();
    for (let i = 0; i < 20; i++)
      await auth(
        request(app.getHttpServer()).post(
          '/payments/' + randomUUID() + '/sync',
        ),
        sub,
      ).expect(404);
    await auth(
      request(app.getHttpServer()).post('/payments/' + randomUUID() + '/sync'),
      sub,
    ).expect(429);
    await auth(
      request(app.getHttpServer()).post('/payments/' + randomUUID() + '/sync'),
      randomUUID(),
    ).expect(404);
    await auth(
      request(app.getHttpServer()).post('/user-vouchers'),
      sub,
      'STORE_ADMIN',
    )
      .send({})
      .expect(403);
    await auth(
      request(app.getHttpServer()).post('/user-notifications'),
      sub,
      'STORE_ADMIN',
    )
      .send({})
      .expect(403);
    await auth(
      request(app.getHttpServer()).patch('/user-vouchers/' + randomUUID()),
      sub,
    ).expect(404);
  });
});
