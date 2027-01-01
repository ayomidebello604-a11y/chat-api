# Chat API

The backend for a real-time chat app, with direct and group conversations, delivery and read receipts, and delivery to users who were offline.

It is built with NestJS 12, Socket.IO 4, Prisma 7 and PostgreSQL.

> **Not ready for production.** There is no authentication yet. Clients state their own user ID, so anyone can act as any user. See [Known limitations](#known-limitations).

## Contents

- [Getting started](#getting-started)
- [Architecture](#architecture)
- [Data model](#data-model)
- [REST API](#rest-api)
  - [Create a conversation](#create-a-conversation)
  - [List a user's conversations](#list-a-users-conversations)
- [WebSocket API](#websocket-api)
  - [Event summary](#event-summary)
  - [Rooms](#rooms)
  - [Opening a conversation](#opening-a-conversation)
  - [Sending a message](#sending-a-message)
  - [Delivery receipts](#delivery-receipts)
  - [Read receipts](#read-receipts)
  - [Reconnecting and offline delivery](#reconnecting-and-offline-delivery)
  - [Errors](#errors)
- [Client example](#client-example)
- [Testing](#testing)
- [Known limitations](#known-limitations)

## Getting started

You need Node.js 24 and a running PostgreSQL server.

1. Install the dependencies:

   ```bash
   npm install
   ```

2. Create a database, then copy `.env.example` to `.env` and fill in your details:

   ```bash
   PORT=3000
   DATABASE_URL="postgresql://USER:PASSWORD@localhost:5432/DATABASE"
   ```

   URL-encode special characters in the password, for example `@` becomes `%40`.

3. Create the tables and generate the Prisma Client:

   ```bash
   npx prisma migrate dev
   npx prisma generate
   ```

4. Start the server:

   ```bash
   npm run start:dev
   ```

REST and WebSockets share one port: `http://localhost:3000` by default.

The app runs a test query at startup, so a wrong database URL or password stops it immediately. There is no endpoint for creating users yet, so add them directly to the `User` table.

Run `npx prisma generate` again after every change to `prisma/schema.prisma`. The generated client is not committed.

## Architecture

REST handles one-off requests, where the client asks and gets one answer. WebSockets handle everything the server must push without being asked.

```mermaid
flowchart LR
    Client["Client app"]

    subgraph API["NestJS application"]
        Controller["ConversationsController"]
        ConvService["ConversationsService"]
        Gateway["ChatGateway"]
        ChatService["ChatService"]
        Prisma["PrismaService"]
    end

    DB[("PostgreSQL")]

    Client -- "HTTP: create and list conversations" --> Controller
    Client <-- "Socket.IO: messages and receipts" --> Gateway
    Controller --> ConvService
    Gateway --> ChatService
    ConvService --> Prisma
    ChatService --> Prisma
    Prisma --> DB
```

| Part | Responsibility |
|---|---|
| [`ConversationsController`](src/conversations/conversations.controller.ts) | HTTP only: validation, parameters and status codes |
| [`ConversationsService`](src/conversations/conversations.service.ts) | Rules and queries for creating and listing conversations |
| [`ChatGateway`](src/chat/chat.gateway.ts) | Socket events only: rooms, broadcasts and error events |
| [`ChatService`](src/chat/chat.service.ts) | Rules and queries for messages, statuses and history |
| [`PrismaService`](src/prisma/prisma.service.ts) | The database connection, opened at startup and closed at shutdown |

Three principles run through the design:

- **Save first, then send.** A message is committed to PostgreSQL before anyone receives it, so a dropped connection can't lose a saved message.
- **Every step can be repeated.** Sending, acknowledging and creating a direct chat give the same result when retried.
- **The database enforces the rules.** Unique constraints prevent duplicates even when requests arrive at the same moment.

`UsersModule` and `MessagesModule` exist but are empty.

## Data model

```mermaid
erDiagram
    User ||--o{ ConversationParticipant : "takes part as"
    Conversation ||--o{ ConversationParticipant : has
    Conversation ||--o{ Message : contains
    User ||--o{ Message : sends
    Message ||--o{ MessageStatus : "is tracked by"
    User ||--o{ MessageStatus : "receives as"

    User {
        uuid id PK
        string username
    }
    Conversation {
        uuid id PK
        enum type "DIRECT or GROUP"
        string name "groups only"
        int lastMessageSequence
        uuid directUserAId FK "direct only"
        uuid directUserBId FK "direct only"
    }
    ConversationParticipant {
        uuid id PK
        uuid conversationId FK
        uuid userId FK
        enum role "ADMIN or MEMBER"
        datetime leftAt "null while active"
    }
    Message {
        uuid id PK
        uuid conversationId FK
        uuid senderId FK
        string clientMessageId
        int sequenceNumber
        string content
        datetime deletedAt
    }
    MessageStatus {
        uuid id PK
        uuid messageId FK
        uuid userId FK
        datetime deliveredAt "null until delivered"
        datetime readAt "null until read"
    }
```

The full definition is in [`prisma/schema.prisma`](prisma/schema.prisma). These unique constraints carry most of the guarantees:

| Constraint | What it guarantees |
|---|---|
| `Conversation (directUserAId, directUserBId)` | Two people have at most one direct conversation |
| `ConversationParticipant (conversationId, userId)` | A user appears once per conversation |
| `Message (senderId, clientMessageId)` | A retried message is saved once |
| `Message (conversationId, sequenceNumber)` | Messages in a conversation have a strict order |
| `MessageStatus (messageId, userId)` | One status per recipient per message |

The sender has no `MessageStatus` row for their own message. Only recipients do.

## REST API

Request data is validated with Zod schemas in [`conversations.schemas.ts`](src/conversations/conversations.schemas.ts). Invalid data gets a `400` response that lists the problems.

### Create a conversation

`POST /conversations`

| Field | Type | Rules |
|---|---|---|
| `type` | string | `DIRECT` or `GROUP` |
| `creatorId` | UUID | The user starting the conversation |
| `participantIds` | UUID[] | Everyone except the creator. Exactly 1 for `DIRECT`, 1 to 255 for `GROUP` |
| `name` | string | Required for `GROUP`, 1 to 100 characters. Ignored for `DIRECT` |

```json
{
  "type": "GROUP",
  "creatorId": "11111111-1111-4111-8111-111111111111",
  "participantIds": [
    "22222222-2222-4222-8222-222222222222",
    "33333333-3333-4333-8333-333333333333"
  ],
  "name": "Project team"
}
```

The response is the conversation:

```json
{
  "id": "44444444-4444-4444-8444-444444444444",
  "type": "GROUP",
  "name": "Project team",
  "createdAt": "2027-01-01T09:00:00.000Z",
  "updatedAt": "2027-01-01T09:00:00.000Z",
  "participants": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "username": "Samad",
      "role": "ADMIN"
    }
  ],
  "lastMessage": null
}
```

The example shows one participant to keep it short. The real response lists everyone.

| Status | Meaning |
|---|---|
| `201` | A new conversation was created |
| `200` | The two users already had a direct conversation, which is returned |
| `400` | The request is invalid, for example a chat with yourself |
| `404` | One or more users don't exist. The message lists their IDs |

```mermaid
flowchart TD
    A["POST /conversations"] --> B{"Body valid?"}
    B -- No --> E400["400 Bad Request"]
    B -- Yes --> C{"All users exist?"}
    C -- No --> E404["404 Not Found"]
    C -- Yes --> D{"Type?"}
    D -- GROUP --> G["Create the group, creator is ADMIN"]
    G --> R201["201 Created"]
    D -- DIRECT --> S["Sort the two user IDs"]
    S --> F{"Pair already has a conversation?"}
    F -- Yes --> R200["200 OK, existing conversation"]
    F -- No --> I["Insert the conversation"]
    I --> U{"Unique constraint hit?"}
    U -- No --> R201
    U -- "Yes, the other user got there first" --> R200
```

**Why the IDs are sorted.** The unique constraint treats (Samad, John) and (John, Samad) as different pairs. Sorting means the same two people always produce the same pair, whoever starts the chat.

**Why the constraint error is caught.** Two people can start the same chat at once, and both can find no existing conversation. The database accepts one insert and rejects the other. The rejected request then returns the conversation that won.

Creating a conversation does not notify the other participants. See [Known limitations](#known-limitations).

### List a user's conversations

`GET /conversations?userId=<uuid>`

Returns an array of conversations in the same shape as above, most recently active first. It includes only conversations the user hasn't left.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as ConversationsController
    participant S as ConversationsService
    participant D as PostgreSQL

    C->>A: GET /conversations?userId=...
    A->>S: findAllForUser(userId)
    S->>D: Active conversations, newest activity first
    D-->>S: Conversations, participants, last message
    S-->>A: Response objects
    A-->>C: 200 OK
```

Sending a message updates the conversation's `updatedAt`, which is what moves it to the top. `lastMessage` is `null` for an empty conversation and skips deleted messages.

The client calls this when the app opens. The server never runs it by itself.

## WebSocket API

Connect with any Socket.IO 4 client. All events are handled in [`chat.gateway.ts`](src/chat/chat.gateway.ts).

### Event summary

**Client to server**

| Event | Payload | Reply to the client |
|---|---|---|
| `join_conversation` | `{ conversationId, userId }` | `joined_conversation`, then `conversation_history` |
| `join_all_conversations` | `{ userId }` | `joined_all_conversations` |
| `get_pending_messages` | `{ userId, since? }` | `pending_messages`, then `missed_receipts` |
| `send_message` | `{ conversationId, senderId, clientMessageId, content }` | `message_sent` or `message_error` |
| `message_delivered` | `{ messageId, userId }` | None. The sender gets `delivery_receipt` |
| `message_read` | `{ messageId, userId }` | None. The sender gets `read_receipt` |

**Server to client**

| Event | Payload | Who receives it |
|---|---|---|
| `joined_conversation` | `{ conversationId }` | The socket that joined |
| `conversation_history` | `{ conversationId, messages, done }` | The socket that joined |
| `joined_all_conversations` | `{ conversationIds }` | The socket that joined |
| `new_message` | A message | Everyone in the conversation room except the sending socket |
| `message_sent` | A message | The sending socket |
| `message_error` | `{ message }` | The sending socket |
| `pending_messages` | `{ messages, done }` | The socket that asked |
| `missed_receipts` | `{ receipts, done, syncedAt }` | The socket that asked |
| `delivery_receipt` | `{ messageId, conversationId, userId, deliveredAt }` | All of the sender's sockets |
| `read_receipt` | `{ messageId, conversationId, userId, deliveredAt, readAt }` | All of the sender's sockets |
| `exception` | `{ status, message }` and the failed request | The socket whose request failed |

In receipts, `userId` is the recipient who received or read the message.

A message contains every `Message` column plus the `sender`. Messages in `conversation_history` also have a `statuses` list.

### Rooms

A room is a named group of sockets. Sending to a room reaches every socket in it.

| Room | Who is in it | Used for |
|---|---|---|
| `conversation:<id>` | Sockets that joined that conversation | `new_message` |
| `user:<id>` | Every socket of one user | Receipts |

```mermaid
flowchart LR
    subgraph Conv["conversation:42"]
        S1["Samad, laptop"]
        S2["Samad, phone"]
        J["John, phone"]
    end
    subgraph User["user:samad"]
        S1b["Samad, laptop"]
        S2b["Samad, phone"]
    end
    M["new_message"] --> Conv
    R["delivery_receipt and read_receipt"] --> User
```

A socket joins both kinds of room through `join_conversation` or `join_all_conversations`. Rooms are lost when a socket disconnects, so clients must rejoin on every connection. A user who hasn't joined can still send messages, but won't receive messages or receipts live.

### Opening a conversation

The client sends `join_conversation` when the user opens a chat. The server checks membership, adds the socket to the room and sends the full history.

```mermaid
sequenceDiagram
    participant C as Client
    participant G as ChatGateway
    participant S as ChatService
    participant D as PostgreSQL

    C->>G: join_conversation
    G->>S: isActiveParticipant()
    S->>D: Find an active participant
    D-->>S: Result
    alt Not an active participant
        G-->>C: exception
    else Active participant
        G->>G: Join the conversation and user rooms
        G-->>C: joined_conversation
        loop Until a batch has fewer than 100 messages
            G->>S: getHistory(after last sequence number)
            S->>D: Next 100 messages with statuses
            D-->>S: Messages
            G-->>C: conversation_history
        end
    end
```

- **Batches.** History arrives oldest first, up to 100 messages at a time. `done: true` marks the last batch, which can be empty.
- **Paging by sequence number.** Each query continues after the last sequence number instead of skipping rows, so new messages can't shift the pages.
- **Joining before loading.** A message sent while history loads isn't missed, but it can arrive twice. Clients must match messages by `id`.
- **Private statuses.** On messages the user sent, `statuses` lists every recipient. On other people's messages, it holds only the user's own status.
- **Deleted messages** are left out.

### Sending a message

The client generates a unique `clientMessageId` for each message and reuses it when retrying.

```mermaid
sequenceDiagram
    participant A as Sender
    participant G as ChatGateway
    participant S as ChatService
    participant D as PostgreSQL
    participant B as Recipients in the room

    A->>G: send_message
    G->>S: sendMessage()
    rect rgba(128, 128, 128, 0.15)
        Note over S,D: One transaction
        S->>D: Is the sender an active participant?
        S->>D: Was this clientMessageId already saved?
        S->>D: Add 1 to lastMessageSequence, locking the row
        S->>D: Insert the message
        S->>D: Insert one MessageStatus per recipient
    end
    D-->>S: Committed
    S-->>G: message and isNew
    opt isNew is true
        G-->>B: new_message
    end
    G-->>A: message_sent
```

**Ordering.** Adding 1 to `lastMessageSequence` locks the conversation row until the transaction ends. Messages to the same conversation are therefore numbered one at a time, and different conversations don't block each other. If anything fails, the increment is undone too, so numbers have no gaps.

**Retries.** There are two layers of protection:

```mermaid
flowchart TD
    A["send_message"] --> B{"clientMessageId already saved?"}
    B -- Yes --> OLD["Return the saved message, isNew = false"]
    B -- No --> C["Insert the message"]
    C --> D{"Unique constraint hit?"}
    D -- No --> NEW["Return the new message, isNew = true"]
    D -- "Yes, an identical retry won" --> OLD
    NEW --> E["Broadcast new_message and confirm with message_sent"]
    OLD --> F["Confirm with message_sent only"]
```

**Several devices.** `new_message` skips only the sending socket, so the sender's other devices receive it too. Clients shouldn't acknowledge their own messages.

### Delivery receipts

The recipient's client sends `message_delivered` when a message arrives. The server saves the time and tells the sender.

```mermaid
sequenceDiagram
    participant A as Sender
    participant G as ChatGateway
    participant D as PostgreSQL
    participant B as Recipient

    G-->>B: new_message
    B->>G: message_delivered
    G->>D: Set deliveredAt where it is null
    D-->>G: Rows changed and current status
    alt No status row for this user
        G-->>B: exception
    else First acknowledgement
        G-->>A: delivery_receipt to all of the sender's devices
    else Already delivered
        Note over G: Nothing is sent
    end
```

The update applies only where `deliveredAt` is null. This keeps the first delivery time, and it means that when several devices acknowledge at once, only one triggers a receipt.

Each recipient in a group has their own status, so a message can be delivered to one member and pending for another.

### Read receipts

These work like delivery receipts. The client sends `message_read` when the message is visible on screen, not when it arrives.

```mermaid
sequenceDiagram
    participant A as Sender
    participant G as ChatGateway
    participant D as PostgreSQL
    participant B as Recipient

    B->>G: message_read
    rect rgba(128, 128, 128, 0.15)
        Note over G,D: One transaction
        G->>D: Set deliveredAt where it is null
        G->>D: Set readAt where it is null
    end
    D-->>G: Rows changed and current status
    opt First time read
        G-->>A: read_receipt to all of the sender's devices
    end
```

Reading counts as delivery. If `message_read` arrives first, the server sets both times and sends only `read_receipt`. Clients should treat a read message as delivered.

```mermaid
stateDiagram-v2
    [*] --> Pending: message saved
    Pending --> Delivered: message_delivered
    Delivered --> Read: message_read
    Pending --> Read: message_read
    Read --> [*]
```

### Reconnecting and offline delivery

Nothing special happens when a message is sent to an offline user. It is saved as usual with `deliveredAt` empty, and that is what marks it as pending.

```mermaid
sequenceDiagram
    participant B as Returning client
    participant G as ChatGateway
    participant D as PostgreSQL
    participant A as Original sender

    Note over B: Offline. Messages are saved as pending.
    B->>G: join_all_conversations
    G->>D: Find the user's active conversations
    G-->>B: joined_all_conversations
    B->>G: get_pending_messages with since
    loop Batches of up to 100
        G->>D: Undelivered messages for this user
        G-->>B: pending_messages
    end
    loop Batches of up to 100
        G->>D: Status changes since the last sync
        G-->>B: missed_receipts with syncedAt
    end
    B->>G: message_delivered for each message
    G-->>A: delivery_receipt
```

**Order matters.** Join first, then ask for pending messages. In the other order, a message sent between the two steps would be missed until the next reconnect.

**Pending messages** are messages sent *to* the user that haven't been acknowledged. Messages from the same conversation arrive in the order they were sent. Deleted messages and conversations the user has left are skipped. A message stays pending until the client sends `message_delivered` or `message_read`, so a connection that drops halfway loses nothing.

**Missed receipts** are status changes on messages the user *sent*. The server doesn't record which receipts a client has seen, so the client keeps track:

1. Save `syncedAt` from the `missed_receipts` batch where `done` is `true`.
2. Send it as `since` in the next `get_pending_messages`.

Without `since`, such as on the first connection, the receipts list is empty but `syncedAt` is still sent. Clients may get a receipt they already saw live, and applying it again is harmless.

### Errors

| Situation | Event | `message` |
|---|---|---|
| `send_message` with a missing field | `message_error` | `<field> is required` |
| `send_message` from a non-participant | `message_error` | `You are not an active participant in this conversation` |
| `send_message` with any other failure | `message_error` | `Message could not be sent` |
| Another event with a missing field | `exception` | `<field> is required` |
| Joining a conversation you aren't in | `exception` | `You cannot join this conversation` |
| Acknowledging a message not sent to you | `exception` | `This message was not sent to you` |
| An invalid `since` | `exception` | `since must be a valid date` |
| Any other failure, such as an ID that isn't a UUID | `exception` | `Internal server error` |

Unexpected errors are logged on the server, and their details are never sent to the client.

Every field is checked before any query. This is a security measure: Prisma ignores a filter whose value is `undefined`, so a missing `userId` would otherwise match any participant and let a stranger into the conversation.

After a `message_error`, retry with the same `clientMessageId`.

## Client example

Functions such as `showMessage` stand for your own UI code. `showMessage` must update an existing message when the `id` is already on screen.

```js
import { io } from 'socket.io-client';

const socket = io('http://localhost:3000');

// Runs on the first connection and on every reconnect.
socket.on('connect', () => {
  socket.emit('join_all_conversations', { userId: myUserId });
});

socket.on('joined_all_conversations', () => {
  socket.emit('get_pending_messages', {
    userId: myUserId,
    since: localStorage.getItem('syncedAt') ?? undefined,
  });
});

function receive(message) {
  showMessage(message);
  if (message.senderId !== myUserId) {
    socket.emit('message_delivered', {
      messageId: message.id,
      userId: myUserId,
    });
  }
}

socket.on('new_message', receive);
socket.on('pending_messages', ({ messages }) => messages.forEach(receive));
socket.on('conversation_history', ({ messages }) =>
  messages.forEach(showMessage),
);
socket.on('message_sent', showMessage);

socket.on('delivery_receipt', updateTicks);
socket.on('read_receipt', updateTicks);
socket.on('missed_receipts', ({ receipts, done, syncedAt }) => {
  receipts.forEach(updateTicks);
  if (done) localStorage.setItem('syncedAt', syncedAt);
});

socket.on('message_error', ({ message }) => showError(message));
socket.on('exception', ({ message }) => showError(message));

// When the user opens a chat.
function openConversation(conversationId) {
  socket.emit('join_conversation', { conversationId, userId: myUserId });
}

// When another person's message becomes visible on screen.
function onMessageVisible(message) {
  if (message.senderId !== myUserId) {
    socket.emit('message_read', { messageId: message.id, userId: myUserId });
  }
}

// Pass the same clientMessageId again to retry.
function send(conversationId, content, clientMessageId = crypto.randomUUID()) {
  socket.emit('send_message', {
    conversationId,
    senderId: myUserId,
    clientMessageId,
    content,
  });
}
```

## Testing

```bash
npm test            # unit tests
npm run test:e2e    # end-to-end test
npm run lint
npm run build
```

None of the tests need a database: they replace Prisma with a stand-in. This means they don't cover the real queries, locking or constraints.

## Known limitations

**Fix before production**

- **No authentication.** `userId`, `senderId` and `creatorId` come from the client. Take them from a verified session or token instead.
- **Open CORS.** Both REST and WebSockets accept any origin. Restrict this in [`main.ts`](src/main.ts) and [`chat.gateway.ts`](src/chat/chat.gateway.ts).
- **No rate limiting** and no maximum message length.

**Behaviour to know about**

- **New conversations aren't announced.** Participants who are online see a new conversation only after they list conversations again, and get its messages live only after joining it.
- **Delivery is tracked per user, not per device.** Once one device acknowledges a message, the others won't get it as pending. They catch up through `conversation_history`.
- **The whole history is sent** each time a conversation is opened, which will be slow for very long chats.
- **New group members can see messages** from before they joined.
- **Very fast sending to one conversation can fail.** Messages are numbered one at a time, so a large burst can time out with `message_error`. Retrying is safe.
- **One server only.** Rooms are kept in memory. Running several instances needs a Socket.IO adapter, such as the Redis one.

**Not built yet**

- Creating and listing users
- Adding or removing group members, and leaving a conversation
- Editing and deleting messages (the `editedAt` and `deletedAt` columns exist but are never set)
