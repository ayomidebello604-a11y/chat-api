import { HttpException, Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';

import { Server, Socket } from 'socket.io';

import {
  ChatService,
  HISTORY_BATCH_SIZE,
  PENDING_BATCH_SIZE,
  type SendMessageInput,
} from './chat.service.js';

interface JoinConversationInput {
  conversationId: string;
  // Supplied by the client for development only, like senderId.
  userId: string;
}

interface UserInput {
  // Supplied by the client for development only, like senderId.
  userId: string;
}

interface PendingInput extends UserInput {
  // The syncedAt value from the client's previous sync. Without it, no missed
  // receipts are sent.
  since?: string;
}

interface MessageAckInput {
  messageId: string;
  // The recipient. Supplied by the client for development only, like senderId.
  userId: string;
}

@WebSocketGateway({
  cors: {
    origin: '*', // Development only
  },
})
export class ChatGateway {
  private readonly logger = new Logger(ChatGateway.name);

  @WebSocketServer()
  server: Server;

  constructor(private readonly chatService: ChatService) {}

  handleConnection(client: Socket) {
    this.logger.log(`Connected: ${client.id}`);
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Disconnected: ${client.id}`);
  }

  // Errors thrown here reach the client as an "exception" event.
  @SubscribeMessage('join_conversation')
  async handleJoinConversation(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: JoinConversationInput,
  ) {
    requireText(data, ['conversationId', 'userId']);
    const { conversationId, userId } = data;

    if (!(await this.chatService.isActiveParticipant(conversationId, userId))) {
      throw new WsException('You cannot join this conversation');
    }

    // The user room lets receipts reach this user only, on all their devices.
    await client.join([room(conversationId), userRoom(userId)]);
    client.emit('joined_conversation', { conversationId });

    // Sent after joining, so a message sent meanwhile isn't missed. It may
    // arrive twice, as new_message and in the history.
    await this.sendHistory(client, conversationId, userId);
  }

  private async sendHistory(
    client: Socket,
    conversationId: string,
    userId: string,
  ) {
    let done = false;
    let afterSequence: number | undefined;
    while (!done && client.connected) {
      const messages = await this.chatService.getHistory(
        conversationId,
        userId,
        afterSequence,
      );
      done = messages.length < HISTORY_BATCH_SIZE;
      afterSequence = messages[messages.length - 1]?.sequenceNumber;

      client.emit('conversation_history', { conversationId, messages, done });
    }
  }

  // For reconnecting: a new socket is in no rooms, so rejoin all of them.
  @SubscribeMessage('join_all_conversations')
  async handleJoinAllConversations(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: UserInput,
  ) {
    requireText(data, ['userId']);
    const conversationIds = await this.chatService.getActiveConversationIds(
      data.userId,
    );

    await client.join([userRoom(data.userId), ...conversationIds.map(room)]);
    client.emit('joined_all_conversations', { conversationIds });
  }

  // Sends what the user missed while offline: messages sent to them, then
  // receipts for messages they sent. Messages stay pending until the client
  // acknowledges each one with message_delivered.
  @SubscribeMessage('get_pending_messages')
  async handleGetPendingMessages(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: PendingInput,
  ) {
    requireText(data, ['userId']);
    const since = parseSince(data.since);
    // Taken before the queries, so the next sync can't skip anything.
    const syncedAt = new Date();

    let messages = await this.chatService.getPendingMessages(data.userId);
    while (messages.length === PENDING_BATCH_SIZE && client.connected) {
      client.emit('pending_messages', { messages, done: false });
      messages = await this.chatService.getPendingMessages(
        data.userId,
        messages[messages.length - 1],
      );
    }
    client.emit('pending_messages', { messages, done: true });

    await this.sendMissedReceipts(client, data.userId, since, syncedAt);
  }

  private async sendMissedReceipts(
    client: Socket,
    userId: string,
    since: Date | undefined,
    syncedAt: Date,
  ) {
    let done = false;
    let afterId: string | undefined;
    while (!done && client.connected) {
      const statuses = since
        ? await this.chatService.getReceiptsSince(userId, since, afterId)
        : [];
      done = statuses.length < PENDING_BATCH_SIZE;
      afterId = statuses[statuses.length - 1]?.id;

      client.emit('missed_receipts', {
        receipts: statuses.map((status) => ({
          messageId: status.messageId,
          conversationId: status.message.conversationId,
          userId: status.userId,
          deliveredAt: status.deliveredAt,
          readAt: status.readAt,
        })),
        done,
        syncedAt,
      });
    }
  }

  @SubscribeMessage('send_message')
  async handleSendMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: SendMessageInput,
  ) {
    try {
      requireText(data, [
        'conversationId',
        'senderId',
        'clientMessageId',
        'content',
      ]);
      const { message, isNew } = await this.chatService.sendMessage(data);

      // A retry was already broadcast the first time.
      if (isNew) {
        client.to(room(message.conversationId)).emit('new_message', message);
      }

      client.emit('message_sent', message);
    } catch (error) {
      const expected =
        error instanceof HttpException || error instanceof WsException;
      if (!expected) {
        // Log database errors instead of showing their details to the client.
        this.logger.error(error);
      }
      client.emit('message_error', {
        message: expected ? error.message : 'Message could not be sent',
      });
    }
  }

  // The recipient's client sends this after receiving new_message.
  @SubscribeMessage('message_delivered')
  async handleMessageDelivered(@MessageBody() data: MessageAckInput) {
    requireText(data, ['messageId', 'userId']);

    const result = await this.chatService.markDelivered(
      data.messageId,
      data.userId,
    );
    this.sendReceipt('delivery_receipt', result);
  }

  // The recipient's client sends this when the message is shown on screen.
  @SubscribeMessage('message_read')
  async handleMessageRead(@MessageBody() data: MessageAckInput) {
    requireText(data, ['messageId', 'userId']);

    const result = await this.chatService.markRead(data.messageId, data.userId);
    this.sendReceipt('read_receipt', result);
  }

  private sendReceipt(
    event: 'delivery_receipt' | 'read_receipt',
    result: { senderId: string; receipt: object; isNew: boolean } | null,
  ) {
    if (!result) {
      throw new WsException('This message was not sent to you');
    }

    // The sender already got a receipt for a repeated acknowledgement.
    if (result.isNew) {
      this.server.to(userRoom(result.senderId)).emit(event, result.receipt);
    }
  }
}

function userRoom(userId: string) {
  return `user:${userId}`;
}

function room(conversationId: string) {
  return `conversation:${conversationId}`;
}

function parseSince(since: unknown): Date | undefined {
  if (since === undefined || since === null) {
    return undefined;
  }
  const date = new Date(typeof since === 'string' ? since : NaN);
  if (Number.isNaN(date.getTime())) {
    throw new WsException('since must be a valid date');
  }
  return date;
}

// Payloads come from the client, so their types aren't guaranteed. A missing ID
// is dangerous: Prisma ignores undefined filters and would match any row.
function requireText<T extends object>(data: T, fields: (keyof T & string)[]) {
  for (const field of fields) {
    const value: unknown = data?.[field];
    if (typeof value !== 'string' || !value.trim()) {
      throw new WsException(`${field} is required`);
    }
  }
}
