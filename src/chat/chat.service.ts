import { ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface SendMessageInput {
  conversationId: string;
  // Supplied by the client for development only. With authentication, take it
  // from the authenticated socket instead.
  senderId: string;
  clientMessageId: string;
  content: string;
}

export const PENDING_BATCH_SIZE = 100;
export const HISTORY_BATCH_SIZE = 100;

// The last message of the previous batch.
interface PendingCursor {
  conversationId: string;
  sequenceNumber: number;
}

@Injectable()
export class ChatService {
  constructor(private readonly prisma: PrismaService) {}

  async isActiveParticipant(
    conversationId: string,
    userId: string,
  ): Promise<boolean> {
    const participant = await this.prisma.conversationParticipant.findFirst({
      where: { conversationId, userId, leftAt: null },
      select: { id: true },
    });

    return !!participant;
  }

  async getActiveConversationIds(userId: string): Promise<string[]> {
    const participations = await this.prisma.conversationParticipant.findMany({
      where: { userId, leftAt: null },
      select: { conversationId: true },
    });

    return participations.map(({ conversationId }) => conversationId);
  }

  // Messages saved while the user was offline, one batch at a time. Each
  // conversation's messages come in the order they were sent. Skips deleted
  // messages and conversations the user has left.
  getPendingMessages(userId: string, after?: PendingCursor) {
    return this.prisma.message.findMany({
      where: {
        deletedAt: null,
        statuses: { some: { userId, deliveredAt: null } },
        conversation: { participants: { some: { userId, leftAt: null } } },
        ...(after && {
          OR: [
            { conversationId: { gt: after.conversationId } },
            {
              conversationId: after.conversationId,
              sequenceNumber: { gt: after.sequenceNumber },
            },
          ],
        }),
      },
      orderBy: [{ conversationId: 'asc' }, { sequenceNumber: 'asc' }],
      take: PENDING_BATCH_SIZE,
      include: { sender: true },
    });
  }

  // A conversation's messages in the order they were sent, one batch at a time.
  // Like receipts, other people's statuses are only included on messages this
  // user sent. On the rest, they only see their own status.
  getHistory(conversationId: string, userId: string, afterSequence = 0) {
    return this.prisma.message.findMany({
      where: {
        conversationId,
        deletedAt: null,
        sequenceNumber: { gt: afterSequence },
      },
      orderBy: { sequenceNumber: 'asc' },
      take: HISTORY_BATCH_SIZE,
      include: {
        sender: true,
        statuses: {
          where: { OR: [{ userId }, { message: { senderId: userId } }] },
          select: { userId: true, deliveredAt: true, readAt: true },
        },
      },
    });
  }

  // Delivered and read times saved since the given time for messages this user
  // sent, one batch at a time. afterId is the last id of the previous batch.
  getReceiptsSince(senderId: string, since: Date, afterId?: string) {
    return this.prisma.messageStatus.findMany({
      where: {
        message: { senderId },
        OR: [{ deliveredAt: { gte: since } }, { readAt: { gte: since } }],
        ...(afterId && { id: { gt: afterId } }),
      },
      orderBy: { id: 'asc' },
      take: PENDING_BATCH_SIZE,
      select: {
        id: true,
        messageId: true,
        userId: true,
        deliveredAt: true,
        readAt: true,
        message: { select: { conversationId: true } },
      },
    });
  }

  // isNew is false when the client retried a message that was already saved, so
  // the caller knows not to broadcast it again.
  async sendMessage(data: SendMessageInput) {
    try {
      return await this.saveMessage(data);
    } catch (error) {
      // Two identical retries can both miss the existing-message check. The
      // unique constraint rejects the second, so return what the first saved.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const message = await this.findExisting(this.prisma, data);
        if (message) {
          return { message, isNew: false };
        }
      }
      throw error;
    }
  }

  // Returns null when the message wasn't addressed to this user. isNew is false
  // when it was already acknowledged; the first delivery time is kept.
  async markDelivered(messageId: string, userId: string) {
    const { count } = await this.prisma.messageStatus.updateMany({
      where: { messageId, userId, deliveredAt: null },
      data: { deliveredAt: new Date() },
    });

    const status = await this.findStatus(messageId, userId);
    if (!status) {
      return null;
    }

    const { conversationId, senderId } = status.message;
    return {
      senderId,
      receipt: {
        messageId,
        conversationId,
        userId,
        deliveredAt: status.deliveredAt,
      },
      isNew: count > 0,
    };
  }

  // Same results as markDelivered. Reading also counts as delivery, in case the
  // read event arrives first or the delivery one was lost.
  async markRead(messageId: string, userId: string) {
    const now = new Date();
    const isNew = await this.prisma.$transaction(async (tx) => {
      await tx.messageStatus.updateMany({
        where: { messageId, userId, deliveredAt: null },
        data: { deliveredAt: now },
      });
      const { count } = await tx.messageStatus.updateMany({
        where: { messageId, userId, readAt: null },
        data: { readAt: now },
      });
      return count > 0;
    });

    const status = await this.findStatus(messageId, userId);
    if (!status) {
      return null;
    }

    const { conversationId, senderId } = status.message;
    return {
      senderId,
      receipt: {
        messageId,
        conversationId,
        userId,
        deliveredAt: status.deliveredAt,
        readAt: status.readAt,
      },
      isNew,
    };
  }

  private findStatus(messageId: string, userId: string) {
    return this.prisma.messageStatus.findUnique({
      where: { messageId_userId: { messageId, userId } },
      select: {
        deliveredAt: true,
        readAt: true,
        message: { select: { conversationId: true, senderId: true } },
      },
    });
  }

  private saveMessage(data: SendMessageInput) {
    const { conversationId, senderId, clientMessageId, content } = data;

    return this.prisma.$transaction(async (tx) => {
      const sender = await tx.conversationParticipant.findFirst({
        where: { conversationId, userId: senderId, leftAt: null },
        select: { id: true },
      });

      if (!sender) {
        throw new ForbiddenException(
          'You are not an active participant in this conversation',
        );
      }

      const existingMessage = await this.findExisting(tx, data);
      if (existingMessage) {
        return { message: existingMessage, isNew: false };
      }

      // This update locks the conversation row until the transaction ends, so
      // concurrent messages can't get the same sequence number.
      const conversation = await tx.conversation.update({
        where: { id: conversationId },
        data: { lastMessageSequence: { increment: 1 } },
        select: { lastMessageSequence: true },
      });

      const message = await tx.message.create({
        data: {
          conversationId,
          senderId,
          clientMessageId,
          sequenceNumber: conversation.lastMessageSequence,
          content,
        },
        include: { sender: true },
      });

      const recipients = await tx.conversationParticipant.findMany({
        where: { conversationId, leftAt: null, userId: { not: senderId } },
        select: { userId: true },
      });

      if (recipients.length > 0) {
        await tx.messageStatus.createMany({
          data: recipients.map(({ userId }) => ({
            messageId: message.id,
            userId,
          })),
        });
      }

      return { message, isNew: true };
    });
  }

  private findExisting(
    db: Prisma.TransactionClient,
    { senderId, clientMessageId }: SendMessageInput,
  ) {
    return db.message.findUnique({
      where: { senderId_clientMessageId: { senderId, clientMessageId } },
      include: { sender: true },
    });
  }
}
