import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ChatService } from './chat.service.js';

const input = {
  conversationId: 'conversation',
  senderId: 'samad',
  clientMessageId: 'client-1',
  content: 'Hello John!',
};

describe('ChatService', () => {
  const db = {
    conversationParticipant: { findFirst: vi.fn(), findMany: vi.fn() },
    conversation: { update: vi.fn() },
    message: { findUnique: vi.fn(), create: vi.fn() },
    messageStatus: { createMany: vi.fn() },
    $transaction: vi.fn(),
  };
  const service = new ChatService(db as unknown as PrismaService);

  beforeEach(() => {
    vi.resetAllMocks();
    db.$transaction.mockImplementation((run: (tx: typeof db) => unknown) =>
      run(db),
    );
    db.conversationParticipant.findFirst.mockResolvedValue({ id: 'p1' });
    db.conversationParticipant.findMany.mockResolvedValue([{ userId: 'john' }]);
    db.conversation.update.mockResolvedValue({ lastMessageSequence: 7 });
    db.message.findUnique.mockResolvedValue(null);
    db.message.create.mockResolvedValue({ id: 'm1' });
  });

  it('saves a new message with the next sequence number and a status per recipient', async () => {
    await expect(service.sendMessage(input)).resolves.toEqual({
      message: { id: 'm1' },
      isNew: true,
    });
    expect(db.message.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: { ...input, sequenceNumber: 7 } }),
    );
    expect(db.messageStatus.createMany).toHaveBeenCalledWith({
      data: [{ messageId: 'm1', userId: 'john' }],
    });
  });

  it('rejects a sender who is not an active participant', async () => {
    db.conversationParticipant.findFirst.mockResolvedValue(null);

    await expect(service.sendMessage(input)).rejects.toThrow(
      ForbiddenException,
    );
    expect(db.message.create).not.toHaveBeenCalled();
  });

  it('returns the saved message on a retry', async () => {
    db.message.findUnique.mockResolvedValue({ id: 'm0' });

    await expect(service.sendMessage(input)).resolves.toEqual({
      message: { id: 'm0' },
      isNew: false,
    });
    expect(db.conversation.update).not.toHaveBeenCalled();
  });

  it('returns the saved message when a simultaneous retry wins the race', async () => {
    db.message.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 'm0' });
    db.message.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('duplicate', {
        code: 'P2002',
        clientVersion: 'test',
      }),
    );

    await expect(service.sendMessage(input)).resolves.toEqual({
      message: { id: 'm0' },
      isNew: false,
    });
  });
});
