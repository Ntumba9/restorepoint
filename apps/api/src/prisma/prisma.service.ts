import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createPrismaClient, PrismaClient } from '@restorepoint/database';

@Injectable()
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  private static readonly client: PrismaClient = createPrismaClient();

  get db(): PrismaClient {
    return PrismaService.client;
  }

  async onModuleInit(): Promise<void> {
    await PrismaService.client.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await PrismaService.client.$disconnect();
  }
}
