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
  MongoClient,
  Db,
  Collection,
  MongoClientOptions,
  Document,
} from "mongodb";

/**
 * Tipos de erro customizados para a lib.
 */
export class MongoServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MongoServiceError";
  }
}

export class MongoConnectionError extends MongoServiceError {
  constructor(message: string) {
    super(message);
    this.name = "MongoConnectionError";
  }
}

export class MongoArgumentError extends MongoServiceError {
  constructor(message: string) {
    super(message);
    this.name = "MongoArgumentError";
  }
}

/**
 * Options for configuring the MongoService.
 * @property {string} mongoUrl - MongoDB connection string (required).
 * @property {number} [maxConnections] - Maximum number of concurrent connections.
 * @property {number} [connectionTimeoutMs] - Timeout in milliseconds for idle connections.
 * @property {Partial<MongoClientOptions>} [mongoClientOptions] - Additional MongoClient options.
 */
export interface MongoServiceOptions {
  mongoUrl: string;
  maxConnections?: number;
  connectionTimeoutMs?: number;
  mongoClientOptions?: Partial<MongoClientOptions>;
  /** Optional custom logger (defaults to console) */
  logger?: { log: (...args: any[]) => void; error?: (...args: any[]) => void };
}

interface ConnectionInfo {
  client: MongoClient;
  lastUsed: number;
  activeOperations: number;
  isClosing: boolean;
}

/**
 * MongoService manages multi-tenant MongoDB connections with pooling and cleanup.
 */
export class MongoService {
  private readonly mongoUrl: string;
  private readonly MAX_CONNECTIONS: number;
  private readonly CONNECTION_TIMEOUT_MS: number;
  private readonly mongoClientOptions: MongoClientOptions;
  private readonly mongoClients: Map<string, ConnectionInfo> = new Map();
  private readonly connectionSemaphore = new Map<
    string,
    Promise<MongoClient>
  >();
  private readonly cleanupInterval: NodeJS.Timeout;
  private readonly connectionCheckInterval: NodeJS.Timeout;
  private readonly logger: {
    log: (...args: any[]) => void;
    error?: (...args: any[]) => void;
  };

  /**
   * Creates a new MongoService instance.
   * @param {MongoServiceOptions} options - Configuration options for the service.
   */
  constructor(options: MongoServiceOptions) {
    if (!options.mongoUrl) throw new MongoArgumentError("mongoUrl is required");
    this.mongoUrl = options.mongoUrl;
    this.MAX_CONNECTIONS = options.maxConnections ?? 30;
    this.CONNECTION_TIMEOUT_MS = options.connectionTimeoutMs ?? 15 * 60 * 1000;
    this.mongoClientOptions = {
      maxPoolSize: 10,
      minPoolSize: 1,
      maxIdleTimeMS: this.CONNECTION_TIMEOUT_MS,
      connectTimeoutMS: 5000,
      serverSelectionTimeoutMS: 5000,
      heartbeatFrequencyMS: 10000,
      maxConnecting: 2,
      ...(options.mongoClientOptions || {}),
    };
    this.logger = options.logger || console;
    this.cleanupInterval = setInterval(() => {
      this.cleanupIdleConnections().catch((err) =>
        this.logger.error?.("Cleanup error", err)
      );
    }, 5 * 60 * 1000);
    this.connectionCheckInterval = setInterval(() => {
      this.logConnectionStats();
    }, 15 * 60 * 1000);
  }

  /**
   * Gets a MongoDB collection for a specific company and collection name.
   * @param {string} companyId - The company (database) identifier.
   * @param {string} collectionName - The collection name.
   * @return {Promise<Collection<T>>} The MongoDB collection instance.
   * @throws {MongoArgumentError} Se argumentos inválidos forem fornecidos.
   * @throws {MongoConnectionError} Se houver erro de conexão.
   */
  async getCompanyDb<T extends Document = Document>(
    companyId: string,
    collectionName: string
  ): Promise<Collection<T>> {
    if (!companyId || !collectionName) {
      throw new MongoArgumentError(
        "companyId e collectionName são obrigatórios"
      );
    }
    const companyDbUri = `${this.mongoUrl}/${companyId}`;
    let client: MongoClient;
    try {
      client = await this.getOrCreateClient(companyDbUri);
    } catch (err) {
      throw new MongoConnectionError(
        `Erro ao conectar no banco da empresa: ${(err as Error).message}`
      );
    }
    const db: Db = client.db(companyId);
    return db.collection<T>(collectionName);
  }

  /**
   * Executa uma operação com uma collection MongoDB de uma empresa específica.
   * @param {string} companyId - O identificador da empresa (database).
   * @param {string} collectionName - O nome da collection.
   * @param {(collection: Collection<T>) => Promise<R>} operation - Função assíncrona a ser executada.
   * @return {Promise<R>} O resultado da operação.
   * @throws {MongoArgumentError} Se argumentos inválidos forem fornecidos.
   * @throws {MongoServiceError} Se a operação falhar.
   */
  async withConnection<T extends Document = Document, R = any>(
    companyId: string,
    collectionName: string,
    operation: (collection: Collection<T>) => Promise<R>
  ): Promise<R> {
    if (!companyId || !collectionName || typeof operation !== "function") {
      throw new MongoArgumentError(
        "companyId, collectionName e operation são obrigatórios"
      );
    }
    const companyDbUri = `${this.mongoUrl}/${companyId}`;
    let connectionInfo = this.mongoClients.get(companyDbUri);
    let incremented = false;
    if (connectionInfo) {
      connectionInfo.activeOperations++;
      incremented = true;
    }
    try {
      const collection = await this.getCompanyDb<T>(companyId, collectionName);
      // Re-fetch connectionInfo in case it was created in getCompanyDb
      connectionInfo = this.mongoClients.get(companyDbUri);
      if (connectionInfo && !incremented) {
        connectionInfo.activeOperations++;
        incremented = true;
      }
      const result = await operation(collection);
      if (connectionInfo) connectionInfo.lastUsed = Date.now();
      return result;
    } catch (err) {
      throw new MongoServiceError(
        `Erro ao executar operação: ${(err as Error).message}`
      );
    } finally {
      // Always re-fetch the reference to ensure we decrement the right object
      const info = this.mongoClients.get(companyDbUri);
      if (info && incremented)
        info.activeOperations = Math.max(0, info.activeOperations - 1);
    }
  }

  /**
   * Gets or creates a MongoClient for a given URI, reusing if possible.
   * @param {string} uri - The MongoDB connection URI.
   * @return {Promise<MongoClient>} The MongoClient instance.
   * @throws {MongoConnectionError} Se não for possível conectar.
   */
  private async getOrCreateClient(uri: string): Promise<MongoClient> {
    if (this.mongoClients.has(uri)) {
      const connectionInfo = this.mongoClients.get(uri)!;
      if (!connectionInfo.isClosing) {
        connectionInfo.lastUsed = Date.now();
        return connectionInfo.client;
      }
    }
    if (this.connectionSemaphore.has(uri)) {
      return await this.connectionSemaphore.get(uri)!;
    }
    const connectionPromise = this._createNewConnection(uri);
    this.connectionSemaphore.set(uri, connectionPromise);
    try {
      const client = await connectionPromise;
      return client;
    } catch (err) {
      throw new MongoConnectionError(
        `Erro ao criar conexão: ${(err as Error).message}`
      );
    } finally {
      this.connectionSemaphore.delete(uri);
    }
  }

  /**
   * Creates a new MongoClient connection for a given URI.
   * @param {string} uri - The MongoDB connection URI.
   * @return {Promise<MongoClient>} The new MongoClient instance.
   * @throws {MongoConnectionError} Se não for possível conectar.
   */
  private async _createNewConnection(uri: string): Promise<MongoClient> {
    if (this.mongoClients.size >= this.MAX_CONNECTIONS) {
      await this.closeIdleConnection();
      if (this.mongoClients.size >= this.MAX_CONNECTIONS) {
        await this.closeLeastRecentlyUsedConnection();
      }
    }
    let client: MongoClient | null = null;
    try {
      client = new MongoClient(uri, this.mongoClientOptions);
      await client.connect();
      this.mongoClients.set(uri, {
        client,
        lastUsed: Date.now(),
        activeOperations: 0,
        isClosing: false,
      });
      return client;
    } catch (error) {
      if (client) {
        try {
          await client.close();
        } catch {}
      }
      throw new MongoConnectionError(
        `Erro ao conectar: ${(error as Error).message}`
      );
    }
  }

  /**
   * Closes an idle connection if one exists.
   * @return {Promise<boolean>} True if a connection was closed, false otherwise.
   */
  private async closeIdleConnection(): Promise<boolean> {
    const now = Date.now();
    for (const [uri, info] of this.mongoClients.entries()) {
      if (
        now - info.lastUsed > this.CONNECTION_TIMEOUT_MS &&
        info.activeOperations === 0 &&
        !info.isClosing
      ) {
        await this.closeConnection(uri);
        return true;
      }
    }
    return false;
  }

  /**
   * Closes the least recently used idle connection.
   * @return {Promise<void>}
   */
  private async closeLeastRecentlyUsedConnection(): Promise<void> {
    let oldestUri: string | null = null;
    let oldestTime = Infinity;
    for (const [uri, info] of this.mongoClients.entries()) {
      if (
        info.lastUsed < oldestTime &&
        info.activeOperations === 0 &&
        !info.isClosing
      ) {
        oldestTime = info.lastUsed;
        oldestUri = uri;
      }
    }
    if (oldestUri) {
      await this.closeConnection(oldestUri);
    }
  }

  /**
   * Cleans up all idle connections that have timed out.
   * @return {Promise<void>}
   */
  private async cleanupIdleConnections(): Promise<void> {
    const now = Date.now();
    const urisToClose: string[] = [];
    for (const [uri, info] of this.mongoClients.entries()) {
      if (
        now - info.lastUsed > this.CONNECTION_TIMEOUT_MS &&
        info.activeOperations === 0 &&
        !info.isClosing
      ) {
        urisToClose.push(uri);
      }
    }
    for (const uri of urisToClose) {
      await this.closeConnection(uri);
    }
  }

  /**
   * Closes a specific MongoDB connection by URI.
   * @param {string} uri - The MongoDB connection URI.
   * @return {Promise<void>}
   */
  private async closeConnection(uri: string): Promise<void> {
    try {
      const info = this.mongoClients.get(uri);
      if (!info || info.isClosing) return;
      info.isClosing = true;
      const maxWaitTime = 30000;
      const startTime = Date.now();
      while (
        info.activeOperations > 0 &&
        Date.now() - startTime < maxWaitTime
      ) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await info.client.close(true);
      this.mongoClients.delete(uri);
    } catch {
      this.mongoClients.delete(uri);
    }
  }

  /**
   * Logs statistics about current MongoDB connections (optional).
   * Can be extended to emit events or log to a monitoring system.
   * @return {void}
   */
  private logConnectionStats(): void {
    // Never log full connection strings for security reasons!
    const totalConnections = this.mongoClients.size;
    let activeOperationsTotal = 0;
    let idleConnections = 0;
    const now = Date.now();
    for (const [_, info] of this.mongoClients.entries()) {
      activeOperationsTotal += info.activeOperations;
      if (
        now - info.lastUsed > this.CONNECTION_TIMEOUT_MS &&
        info.activeOperations === 0
      ) {
        idleConnections++;
      }
    }
    this.logger.log?.(
      `[MongoService] Connections: Total: ${totalConnections}, Active: ${activeOperationsTotal}, Idle: ${idleConnections}`
    );
  }

  /**
   * Closes all MongoDB connections and clears intervals.
   * @return {Promise<void>}
   */
  async closeAllConnections(): Promise<void> {
    const closePromises = Array.from(this.mongoClients.keys()).map((uri) =>
      this.closeConnection(uri)
    );
    await Promise.allSettled(closePromises);
    clearInterval(this.cleanupInterval);
    clearInterval(this.connectionCheckInterval);
    this.logger.log?.(
      "[MongoService] All connections closed and intervals cleared."
    );
  }
}

// Export all types for DX
export type { ConnectionInfo };

export { NestMongoModule } from "./nest-mongo.module";
