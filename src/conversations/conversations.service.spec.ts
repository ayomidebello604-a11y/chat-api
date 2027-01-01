import { NotFoundException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ConversationsService } from './conversations.service.js';

const row = { id: 'c1', participants: [], messages: [] };
const input = {
  type: 'DIRECT' as const,
  creatorId: 'samad',
  participantIds: ['john'],
};

describe('ConversationsService', () => {
  const db = {
    user: { findMany: vi.fn() },
    conversation: { findUnique: vi.fn(), create: vi.fn() },
  };
  const service = new ConversationsService(db as unknown as PrismaService);

  beforeEach(() => {
    vi.resetAllMocks();
    db.user.findMany.mockResolvedValue([{ id: 'samad' }, { id: 'john' }]);
    db.conversation.findUnique.mockResolvedValue(null);
    db.conversation.create.mockResolvedValue(row);
  });

  it('stores a direct pair in the same order whoever starts it', async () => {
    await service.create(input);
    await service.create({
      ...input,
      creatorId: 'john',
      participantIds: ['samad'],
    });

    for (const [args] of db.conversation.create.mock.calls) {
      expect(args.data).toMatchObject({
        directUserAId: 'john',
        directUserBId: 'samad',
      });
    }
  });

  it('returns the existing direct conversation', async () => {
    db.conversation.findUnique.mockResolvedValue(row);
    await expect(service.create(input)).resolves.toMatchObject({
      conversation: { id: 'c1' },
      created: false,
    });
    expect(db.conversation.create).not.toHaveBeenCalled();
  });

  it('returns the winner when both people start the chat at once', async () => {
    db.conversation.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(row);
    db.conversation.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('duplicate', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );
    await expect(service.create(input)).resolves.toMatchObject({
      created: false,
    });
  });

  it('rejects users that do not exist', async () => {
    db.user.findMany.mockResolvedValue([{ id: 'samad' }]);
    await expect(service.create(input)).rejects.toThrow(
      new NotFoundException('Users not found: john'),
    );
  });
});
