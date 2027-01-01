import { INestApplication, StandardSchemaValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { ConversationsController } from './conversations.controller.js';
import { ConversationsService } from './conversations.service.js';

const samad = 'f54540df-0153-409a-87b4-d2604942fe5c';
const john = 'e49accf9-ed57-4d2f-a32f-40a6edd50727';
const direct = { type: 'DIRECT', creatorId: samad, participantIds: [john] };

describe('ConversationsController', () => {
  const service = { create: vi.fn(), findAllForUser: vi.fn() };
  let app: INestApplication<App>;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ConversationsController],
      providers: [{ provide: ConversationsService, useValue: service }],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new StandardSchemaValidationPipe());
    await app.init();
  });
  beforeEach(() => vi.resetAllMocks());
  afterAll(() => app.close());

  it.each([
    [true, 201],
    [false, 200],
  ])('answers with created=%s as %i', async (created, status) => {
    service.create.mockResolvedValue({ conversation: { id: 'c1' }, created });
    await request(app.getHttpServer())
      .post('/conversations')
      .send(direct)
      .expect(status, { id: 'c1' });
  });

  it.each([
    ['no body', undefined],
    ['an invalid ID', { ...direct, participantIds: ['john'] }],
    ['a chat with yourself', { ...direct, participantIds: [samad] }],
    ['a direct chat of three', { ...direct, participantIds: [john, john] }],
    ['a group without a name', { ...direct, type: 'GROUP' }],
  ])('rejects %s', async (_, body) => {
    await request(app.getHttpServer())
      .post('/conversations')
      .send(body)
      .expect(400);
    expect(service.create).not.toHaveBeenCalled();
  });

  it('lists conversations and requires a userId', async () => {
    service.findAllForUser.mockResolvedValue([]);
    await request(app.getHttpServer())
      .get(`/conversations?userId=${samad}`)
      .expect(200, []);
    expect(service.findAllForUser).toHaveBeenCalledWith(samad);
    await request(app.getHttpServer()).get('/conversations').expect(400);
  });
});
