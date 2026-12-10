import { Module, Global, DynamicModule, OnModuleDestroy } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { MongoService, MongoServiceOptions } from "./mongo.service";

@Global()
@Module({})
export class NestMongoModule implements OnModuleDestroy {
  constructor(private readonly moduleRef: ModuleRef) {}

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

  async onModuleDestroy() {
    const mongoService = this.moduleRef.get(MongoService, { strict: false });
    if (mongoService) {
      await mongoService.closeAllConnections();
    }
  }
}
