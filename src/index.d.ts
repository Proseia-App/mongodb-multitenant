import { Collection, MongoClientOptions } from "mongodb";

export interface MongoServiceOptions {
  mongoUrl: string;
  maxConnections?: number;
  connectionTimeoutMs?: number;
  mongoClientOptions?: Partial<MongoClientOptions>;
}

export declare class MongoService {
  constructor(options: MongoServiceOptions);
  getCompanyDb(
    companyId: string,
    collectionName: string
  ): Promise<Collection<any>>;
  withConnection<T>(
    companyId: string,
    collectionName: string,
    operation: (collection: Collection<any>) => Promise<T>
  ): Promise<T>;
  closeAllConnections(): Promise<void>;
}
