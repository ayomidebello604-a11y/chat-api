import { ForbiddenException, Logger } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { ChatGateway } from './chat.gateway.js';
import {
  ChatService,
  HISTORY_BATCH_SIZE,
  PENDING_BATCH_SIZE,
} from './chat.service.js';

const payload = {
  conversationId: 'c1',
  senderId: 'samad',
  clientMessageId: 'client-1',
  content: 'Hello John!',
};
const message = { id: 'm1', conversationId: 'c1' };

describe('ChatGateway', () => {
  const service = {
    isActiveParticipant: vi.fn(),
    sendMessage: vi.fn(),
    markDelivered: vi.fn(),
    markRead: vi.fn(),
    getActiveConversationIds: vi.fn(),
    getPendingMessages: vi.fn(),
    getHistory: vi.fn(),
    getReceiptsSince: vi.fn(),
  };
  const broadcast = vi.fn();
  const socket = { join: vi.fn(), emit: vi.fn(), to: vi.fn(), connected: true };
  const client = socket as unknown as Socket;
  const gateway = new ChatGateway(service as unknown as ChatService);

  beforeEach(() => {
    vi.resetAllMocks();
    socket.to.mockReturnValue({ emit: broadcast });
    gateway.server = { to: socket.to } as unknown as Server;
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  it('lets a participant join the room', async () => {
    service.isActiveParticipant.mockResolvedValue(true);
    service.getHistory.mockResolvedValue([]);
    await gateway.handleJoinConversation(client, {
      conversationId: 'c1',
      userId: 'john',
    });
    expect(socket.join).toHaveBeenCalledWith(['conversation:c1', 'user:john']);
  });

  it('sends the whole history in batches after joining', async () => {
    const batch = Array.from({ length: HISTORY_BATCH_SIZE }, (_, i) => ({
      sequenceNumber: i + 1,
    }));
    const rest = [{ sequenceNumber: HISTORY_BATCH_SIZE + 1 }];
    service.isActiveParticipant.mockResolvedValue(true);
    service.getHistory.mockResolvedValueOnce(batch).mockResolvedValueOnce(rest);

    await gateway.handleJoinConversation(client, {
      conversationId: 'c1',
      userId: 'john',
    });

    expect(service.getHistory).toHaveBeenLastCalledWith(
      'c1',
      'john',
      HISTORY_BATCH_SIZE,
    );
    const conversationId = 'c1';
    expect(socket.emit.mock.calls).toEqual([
      ['joined_conversation', { conversationId }],
      [
        'conversation_history',
        { conversationId, messages: batch, done: false },
      ],
      ['conversation_history', { conversationId, messages: rest, done: true }],
    ]);
  });

  it('keeps out non-participants and payloads without a userId', async () => {
    service.isActiveParticipant.mockResolvedValue(false);
    await expect(
      gateway.handleJoinConversation(client, {
        conversationId: 'c1',
        userId: 'aisha',
      }),
    ).rejects.toThrow('You cannot join this conversation');

    service.isActiveParticipant.mockResolvedValue(true);
    await expect(
      gateway.handleJoinConversation(client, { conversationId: 'c1' } as never),
    ).rejects.toThrow('userId is required');
    expect(socket.join).not.toHaveBeenCalled();
    expect(service.getHistory).not.toHaveBeenCalled();
  });

  it('broadcasts a new message and confirms it to the sender', async () => {
    service.sendMessage.mockResolvedValue({ message, isNew: true });
    await gateway.handleSendMessage(client, payload);
    expect(socket.to).toHaveBeenCalledWith('conversation:c1');
    expect(broadcast).toHaveBeenCalledWith('new_message', message);
    expect(socket.emit).toHaveBeenCalledWith('message_sent', message);
  });

  it('confirms a retry without broadcasting it again', async () => {
    service.sendMessage.mockResolvedValue({ message, isNew: false });
    await gateway.handleSendMessage(client, payload);
    expect(broadcast).not.toHaveBeenCalled();
    expect(socket.emit).toHaveBeenCalledWith('message_sent', message);
  });

  it('rejoins every active conversation after a reconnect', async () => {
    service.getActiveConversationIds.mockResolvedValue(['c1', 'c2']);
    await gateway.handleJoinAllConversations(client, { userId: 'john' });
    expect(socket.join).toHaveBeenCalledWith([
      'user:john',
      'conversation:c1',
      'conversation:c2',
    ]);
  });

  it('sends pending messages in batches until none are left', async () => {
    const batch = Array.from({ length: PENDING_BATCH_SIZE }, (_, i) => ({
      conversationId: 'c1',
      sequenceNumber: i + 1,
    }));
    const rest = [{ conversationId: 'c2', sequenceNumber: 1 }];
    service.getPendingMessages
      .mockResolvedValueOnce(batch)
      .mockResolvedValueOnce(rest);

    await gateway.handleGetPendingMessages(client, { userId: 'john' });

    expect(service.getPendingMessages).toHaveBeenLastCalledWith(
      'john',
      batch[batch.length - 1],
    );
    expect(socket.emit.mock.calls).toEqual([
      ['pending_messages', { messages: batch, done: false }],
      ['pending_messages', { messages: rest, done: true }],
      [
        'missed_receipts',
        { receipts: [], done: true, syncedAt: expect.any(Date) },
      ],
    ]);
    expect(service.getReceiptsSince).not.toHaveBeenCalled();
  });

  it('sends receipts missed since the last sync', async () => {
    const since = '2027-01-01T10:00:00.000Z';
    const receipt = {
      messageId: 'm1',
      userId: 'john',
      deliveredAt: new Date(),
      readAt: new Date(),
    };
    service.getPendingMessages.mockResolvedValue([]);
    service.getReceiptsSince.mockResolvedValue([
      { id: 's1', ...receipt, message: { conversationId: 'c1' } },
    ]);

    await gateway.handleGetPendingMessages(client, { userId: 'samad', since });

    expect(service.getReceiptsSince).toHaveBeenCalledWith(
      'samad',
      new Date(since),
      undefined,
    );
    expect(socket.emit).toHaveBeenLastCalledWith('missed_receipts', {
      receipts: [{ ...receipt, conversationId: 'c1' }],
      done: true,
      syncedAt: expect.any(Date),
    });
  });

  it('rejects an invalid since date', async () => {
    await expect(
      gateway.handleGetPendingMessages(client, {
        userId: 'samad',
        since: 'yesterday-ish',
      }),
    ).rejects.toThrow('since must be a valid date');
  });

  it('requires a userId to fetch pending messages', async () => {
    await expect(
      gateway.handleGetPendingMessages(client, {} as never),
    ).rejects.toThrow('userId is required');
    expect(service.getPendingMessages).not.toHaveBeenCalled();
  });

  it('sends a delivery receipt to the sender once', async () => {
    const receipt = { messageId: 'm1' };
    const ack = { messageId: 'm1', userId: 'john' };
    service.markDelivered.mockResolvedValueOnce({
      senderId: 'samad',
      receipt,
      isNew: true,
    });
    await gateway.handleMessageDelivered(ack);
    expect(socket.to).toHaveBeenCalledWith('user:samad');
    expect(broadcast).toHaveBeenCalledWith('delivery_receipt', receipt);

    service.markDelivered.mockResolvedValueOnce({
      senderId: 'samad',
      receipt,
      isNew: false,
    });
    await gateway.handleMessageDelivered(ack);
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it('sends a read receipt to the sender once', async () => {
    const result = { senderId: 'samad', receipt: { messageId: 'm1' } };
    const ack = { messageId: 'm1', userId: 'john' };
    service.markRead
      .mockResolvedValueOnce({ ...result, isNew: true })
      .mockResolvedValueOnce({ ...result, isNew: false });

    await gateway.handleMessageRead(ack);
    await gateway.handleMessageRead(ack);

    expect(socket.to).toHaveBeenCalledWith('user:samad');
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith('read_receipt', result.receipt);
  });

  it('rejects a read event from someone who is not a recipient', async () => {
    service.markRead.mockResolvedValue(null);
    await expect(
      gateway.handleMessageRead({ messageId: 'm1', userId: 'aisha' }),
    ).rejects.toThrow('This message was not sent to you');
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('rejects an acknowledgement from someone who is not a recipient', async () => {
    service.markDelivered.mockResolvedValue(null);
    await expect(
      gateway.handleMessageDelivered({ messageId: 'm1', userId: 'aisha' }),
    ).rejects.toThrow('This message was not sent to you');
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('reports known errors but hides database details', async () => {
    service.sendMessage.mockRejectedValueOnce(new ForbiddenException('No'));
    await gateway.handleSendMessage(client, payload);
    expect(socket.emit).toHaveBeenLastCalledWith('message_error', {
      message: 'No',
    });

    service.sendMessage.mockRejectedValueOnce(new Error('secret SQL'));
    await gateway.handleSendMessage(client, payload);
    expect(socket.emit).toHaveBeenLastCalledWith('message_error', {
      message: 'Message could not be sent',
    });
  });
});
