import {
  Body,
  Controller,
  Get,
  HttpStatus,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  createConversationSchema,
  userIdSchema,
  type CreateConversation,
} from './conversations.schemas.js';
import { ConversationsService } from './conversations.service.js';

@Controller('conversations')
export class ConversationsController {
  constructor(private readonly conversations: ConversationsService) {}

  // 201 for a new conversation, 200 for a direct one that already existed.
  @Post()
  async create(
    @Body({ schema: createConversationSchema }) body: CreateConversation,
    @Res({ passthrough: true }) response: Response,
  ) {
    const { conversation, created } = await this.conversations.create(body);
    response.status(created ? HttpStatus.CREATED : HttpStatus.OK);
    return conversation;
  }

  // userId is supplied by the client for development only, like creatorId.
  @Get()
  findAll(@Query('userId', { schema: userIdSchema }) userId: string) {
    return this.conversations.findAllForUser(userId);
  }
}
