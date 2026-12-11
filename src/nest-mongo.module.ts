/*
 * Copyright (c) 2025 Proseia
 *
 * This file is licensed under the Mozilla Public License, version 2.0.
 * You are free to use, modify, and redistribute this file under the conditions of the MPL-2.0:
 *   - This copyright notice must be preserved;
 *   - This license notice must be included;
 *   - Proper attribution to the original author must be maintained in any redistributed or modified versions.
 *
 * Full license text: https://www.mozilla.org/MPL/2.0/
 */

import {
  Module,
  Global,
  DynamicModule,
  Inject,
  OnApplicationShutdown,
} from "@nestjs/common";
import { MongoService, MongoServiceOptions } from "./mongo.service";

/**
 * Módulo Nest. Cada `forRoot` cria um MongoService, mas todos os MongoService com
 * a mesma mongoUrl + opções compartilham UM MongoClient no processo.
 * No shutdown (`app.close()` / sinais com `app.enableShutdownHooks()`), cada
 * instância do módulo libera seu MongoService; o cliente fecha quando o último sai.
 *
 * O fechamento fica em `onApplicationShutdown`, que o Nest executa DEPOIS de
 * parar os servidores HTTP/WebSocket/microservices (`onModuleDestroy` roda antes,
 * com requisições ainda em andamento).
 */
@Global()
@Module({})
export class NestMongoModule implements OnApplicationShutdown {
  // Token explícito: não depende de emitDecoratorMetadata no consumidor.
  constructor(
    @Inject(MongoService) private readonly mongoService: MongoService
  ) {}

  static forRoot(options: MongoServiceOptions): DynamicModule {
    return {
      module: NestMongoModule,
      providers: [
        {
          provide: MongoService,
          useFactory: () => new MongoService(options),
        },
      ],
      exports: [MongoService],
    };
  }

  async onApplicationShutdown(): Promise<void> {
    await this.mongoService?.closeAllConnections();
  }
}
