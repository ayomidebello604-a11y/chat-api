import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CreateConversation } from './conversations.schemas.js';

const conversationSelect = {
  id: true,
  type: true,
  name: true,
  createdAt: true,
  updatedAt: true,
  participants: {
    where: { leftAt: null },
    orderBy: { joinedAt: 'asc' },
    select: { role: true, user: { select: { id: true, username: true } } },
  },
  messages: {
    where: { deletedAt: null },
    orderBy: { sequenceNumber: 'desc' },
    take: 1,
    select: { id: true, senderId: true, content: true, createdAt: true },
  },
} satisfies Prisma.ConversationSelect;

type ConversationRow = Prisma.ConversationGetPayload<{
  select: typeof conversationSelect;
}>;

@Injectable()
export class ConversationsService {
  constructor(private readonly prisma: PrismaService) {}

  // created is false when the two people already had a direct conversation.
  async create(input: CreateConversation) {
    const userIds = [...new Set([input.creatorId, ...input.participantIds])];
    await this.assertUsersExist(userIds);

    if (input.type === 'DIRECT') {
      return this.findOrCreateDirect(userIds);
    }

    const row = await this.prisma.conversation.create({
      data: {
        type: 'GROUP',
        name: input.name,
        participants: {
          create: userIds.map((userId) => ({
            userId,
            role: userId === input.creatorId ? 'ADMIN' : 'MEMBER',
          })),
        },
      },
      select: conversationSelect,
    });
    return { conversation: toResponse(row), created: true };
  }

  // Most recently active first: sending a message updates updatedAt.
  async findAllForUser(userId: string) {
    const rows = await this.prisma.conversation.findMany({
      where: { participants: { some: { userId, leftAt: null } } },
      orderBy: { updatedAt: 'desc' },
      select: conversationSelect,
    });
    return rows.map(toResponse);
  }

  private async findOrCreateDirect(userIds: string[]) {
    // Sorted, so (Samad, John) and (John, Samad) are the same pair and the
    // unique constraint catches duplicates.
    const [directUserAId, directUserBId] = userIds.toSorted();
    const findExisting = () =>
      this.prisma.conversation.findUnique({
        where: {
          directUserAId_directUserBId: { directUserAId, directUserBId },
        },
        select: conversationSelect,
      });

    const existing = await findExisting();
    if (existing) {
      return { conversation: toResponse(existing), created: false };
    }

    try {
      const row = await this.prisma.conversation.create({
        data: {
          type: 'DIRECT',
          directUserAId,
          directUserBId,
          participants: { create: userIds.map((userId) => ({ userId })) },
        },
        select: conversationSelect,
      });
      return { conversation: toResponse(row), created: true };
    } catch (error) {
      // Both people started the chat at once and the other request won.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const winner = await findExisting();
        if (winner) {
          return { conversation: toResponse(winner), created: false };
        }
      }
      throw error;
    }
  }

  private async assertUsersExist(userIds: string[]) {
    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true },
    });
    const found = new Set(users.map(({ id }) => id));
    const missing = userIds.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw new NotFoundException(`Users not found: ${missing.join(', ')}`);
    }
  }
}

function toResponse({ participants, messages, ...rest }: ConversationRow) {
  return {
    ...rest,
    participants: participants.map(({ role, user }) => ({ ...user, role })),
    lastMessage: messages[0] ?? null,
  };
}
