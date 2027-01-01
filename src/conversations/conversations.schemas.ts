import { z } from 'zod';

// Lowercase, so the same ID always compares equal.
export const userIdSchema = z.uuid().toLowerCase();

// creatorId is supplied by the client for development only. With
// authentication, take it from the signed-in user instead.
export const createConversationSchema = z
  .discriminatedUnion('type', [
    z.object({
      type: z.literal('DIRECT'),
      creatorId: userIdSchema,
      participantIds: z.array(userIdSchema).length(1),
    }),
    z.object({
      type: z.literal('GROUP'),
      creatorId: userIdSchema,
      participantIds: z.array(userIdSchema).min(1).max(255),
      name: z.string().trim().min(1).max(100),
    }),
  ])
  .refine((body) => !body.participantIds.includes(body.creatorId), {
    path: ['participantIds'],
    error: 'must not include the creator, who is added automatically',
  });

export type CreateConversation = z.infer<typeof createConversationSchema>;
