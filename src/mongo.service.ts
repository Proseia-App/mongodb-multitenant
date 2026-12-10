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

import { MongoClient, Collection, MongoClientOptions, Document } from "mongodb";
import {
  MongoArgumentError,
  MongoConnectionError,
  MongoServiceError,
} from "./errors";

/** Logger aceito pela lib (compatível com `console` e com o Logger do Nest). */
export interface MongoServiceLogger {
  log: (...args: any[]) => void;
  error?: (...args: any[]) => void;
  warn?: (...args: any[]) => void;
}

/**
 * Options for configuring the MongoService.
 * @property {string} mongoUrl - MongoDB connection string (required). Must NOT contain a database path.
 * @property {Partial<MongoClientOptions>} [mongoClientOptions] - MongoClient options; they win over the defaults.
 * @property {MongoServiceLogger} [logger] - Optional custom logger.
 */
export interface MongoServiceOptions {
  mongoUrl: string;
  /**
   * @deprecated Ignorado desde a 2.0.0: existe um único MongoClient compartilhado
   * por processo; o limite de conexões é `mongoClientOptions.maxPoolSize`.
   */
  maxConnections?: number;
  /**
   * @deprecated Ignorado desde a 2.0.0: conexões ociosas são fechadas pelo pool do
   * driver (`mongoClientOptions.maxIdleTimeMS`).
   */
  connectionTimeoutMs?: number;
  mongoClientOptions?: Partial<MongoClientOptions>;
  /** Optional custom logger (defaults to console) */
  logger?: MongoServiceLogger;
}

/**
 * Opções padrão do MongoClient compartilhado. `options.mongoClientOptions` sobrescreve.
 * Valem para o processo inteiro (um único pool), não por empresa.
 */
export const DEFAULT_MONGO_CLIENT_OPTIONS: Readonly<MongoClientOptions> =
  Object.freeze({
    maxPoolSize: 20,
    minPoolSize: 0,
    maxIdleTimeMS: 300_000,
    waitQueueTimeoutMS: 5000,
    connectTimeoutMS: 5000,
    serverSelectionTimeoutMS: 5000,
    heartbeatFrequencyMS: 10000,
    maxConnecting: 2,
  });

/* ------------------------------------------------------------------------- */
/* Registro de clientes compartilhados (nível de módulo, contagem de ref.)   */
/* ------------------------------------------------------------------------- */

interface SharedClientEntry {
  readonly key: string;
  readonly mongoUrl: string;
  readonly options: MongoClientOptions;
  refCount: number;
  client?: MongoClient;
  connecting?: Promise<MongoClient>;
  /** true quando o último detentor liberou a entrada (cliente fechado/fechando). */
  closed: boolean;
}

const sharedClients = new Map<string, SharedClientEntry>();

const objectIds = new WeakMap<object, number>();
const symbolIds = new Map<symbol, number>();
let nextObjectId = 1;

function identityOf(value: object): number {
  let id = objectIds.get(value);
  if (id === undefined) {
    id = nextObjectId++;
    objectIds.set(value, id);
  }
  return id;
}

function symbolIdentityOf(value: symbol): number {
  let id = symbolIds.get(value);
  if (id === undefined) {
    id = nextObjectId++;
    symbolIds.set(value, id);
  }
  return id;
}

/**
 * Serialização estável e segura para montar a chave do registro:
 * - objetos simples e arrays: por valor, com chaves ordenadas; chaves com
 *   valor `undefined` são ignoradas (como no JSON);
 * - funções, símbolos e instâncias de classe (Buffer, SecureContext, Date, Map…):
 *   por identidade do objeto (o mesmo objeto => mesma chave);
 * - referências circulares: por identidade (nunca estoura a pilha).
 */
function stableStringify(value: unknown, ancestors: object[] = []): string {
  switch (typeof value) {
    case "undefined":
      return "undefined";
    case "function":
      return `fn#${identityOf(value)}`;
    case "symbol":
      return `sym#${symbolIdentityOf(value)}`;
    case "bigint":
      return `${value}n`;
    case "number":
      return Number.isNaN(value) ? "NaN" : String(value);
    case "string":
    case "boolean":
      return JSON.stringify(value);
  }
  if (value === null) return "null";
  const obj = value as object;
  if (ancestors.includes(obj)) return `circ#${identityOf(obj)}`;
  const nextAncestors = [...ancestors, obj];
  if (Array.isArray(obj)) {
    return `[${obj.map((v) => stableStringify(v, nextAncestors)).join(",")}]`;
  }
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    return `obj#${identityOf(obj)}`;
  }
  const record = obj as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify(record[k], nextAncestors)}`)
    .join(",")}}`;
}

/** Remove chaves com valor `undefined` (para não apagar os padrões no merge). */
function withoutUndefined<T extends object>(options: T | undefined): Partial<T> {
  const result: Partial<T> = {};
  if (!options) return result;
  for (const [k, v] of Object.entries(options)) {
    if (v !== undefined) (result as Record<string, unknown>)[k] = v;
  }
  return result;
}

function acquireSharedClient(
  mongoUrl: string,
  options: MongoClientOptions
): SharedClientEntry {
  const key = `${mongoUrl}\u0000${stableStringify(options)}`;
  let entry = sharedClients.get(key);
  if (!entry) {
    entry = { key, mongoUrl, options, refCount: 0, closed: false };
    sharedClients.set(key, entry);
  }
  entry.refCount++;
  return entry;
}

/** Conecta uma única vez (chamadas concorrentes aguardam a mesma promise). Falhas não ficam em cache. */
function getConnectedClient(entry: SharedClientEntry): Promise<MongoClient> {
  if (entry.client) return Promise.resolve(entry.client);
  if (entry.connecting) return entry.connecting;

  const connecting = (async () => {
    let client: MongoClient | undefined;
    try {
      client = new MongoClient(entry.mongoUrl, entry.options);
      await client.connect();
      return client;
    } catch (err) {
      if (client) {
        try {
          await client.close();
        } catch {
          /* ignora erro ao fechar cliente que falhou */
        }
      }
      throw err;
    }
  })();
  entry.connecting = connecting;
  connecting.then(
    (client) => {
      if (entry.connecting === connecting) {
        entry.client = client;
        entry.connecting = undefined;
      }
    },
    () => {
      if (entry.connecting === connecting) entry.connecting = undefined;
    }
  );
  return connecting;
}

async function releaseSharedClient(entry: SharedClientEntry): Promise<void> {
  entry.refCount = Math.max(0, entry.refCount - 1);
  if (entry.refCount > 0 || entry.closed) return;
  entry.closed = true;
  if (sharedClients.get(entry.key) === entry) sharedClients.delete(entry.key);

  let client = entry.client;
  if (!client && entry.connecting) {
    client = await entry.connecting.catch(() => undefined);
  }
  entry.client = undefined;
  entry.connecting = undefined;
  if (client) await client.close();
}

/**
 * Quantidade de MongoClients compartilhados vivos no processo.
 * @internal Usado em testes/diagnóstico; não faz parte da API pública.
 */
export function sharedClientCount(): number {
  return sharedClients.size;
}

/* ------------------------------------------------------------------------- */
/* Validação                                                                  */
/* ------------------------------------------------------------------------- */

// Caracteres proibidos em nomes de database do MongoDB em servidores Linux/Atlas
// (/, \, ., espaço, ", $) e NUL. As restrições extras do mongod no Windows
// (* < > : | ?) não são aplicadas.
const INVALID_DB_NAME_CHARS = /[\/\\. "$\u0000]/;
const MAX_DB_NAME_LENGTH = 63;

function assertValidCompanyId(companyId: unknown): asserts companyId is string {
  if (typeof companyId !== "string" || companyId.length === 0) {
    throw new MongoArgumentError("companyId e collectionName são obrigatórios");
  }
  if (
    INVALID_DB_NAME_CHARS.test(companyId) ||
    Buffer.byteLength(companyId, "utf8") > MAX_DB_NAME_LENGTH
  ) {
    throw new MongoArgumentError(
      `companyId inválido como nome de database MongoDB: ${JSON.stringify(companyId)}`
    );
  }
}

function assertValidCollectionName(
  collectionName: unknown
): asserts collectionName is string {
  if (typeof collectionName !== "string" || collectionName.length === 0) {
    throw new MongoArgumentError("companyId e collectionName são obrigatórios");
  }
}

let deprecationWarned = false;

/* ------------------------------------------------------------------------- */
/* MongoService                                                               */
/* ------------------------------------------------------------------------- */

/**
 * MongoService dá acesso multi-tenant (uma database por empresa) usando UM
 * MongoClient compartilhado por processo para cada (mongoUrl + opções efetivas).
 * Instâncias com a mesma configuração compartilham o mesmo cliente; ele só é
 * fechado quando a última instância chama `closeAllConnections()`.
 */
export class MongoService {
  private readonly mongoUrl: string;
  private readonly mongoClientOptions: MongoClientOptions;
  private readonly logger: MongoServiceLogger;
  private entry?: SharedClientEntry;

  /**
   * Creates a new MongoService instance. Não abre conexão (conexão é lazy).
   * @param {MongoServiceOptions} options - Configuration options for the service.
   */
  constructor(options: MongoServiceOptions) {
    if (!options || !options.mongoUrl) {
      throw new MongoArgumentError("mongoUrl is required");
    }
    this.mongoUrl = options.mongoUrl;
    this.mongoClientOptions = {
      ...DEFAULT_MONGO_CLIENT_OPTIONS,
      ...withoutUndefined(options.mongoClientOptions),
    };
    this.logger = options.logger || console;

    if (
      options.logger &&
      !deprecationWarned &&
      (options.maxConnections !== undefined ||
        options.connectionTimeoutMs !== undefined)
    ) {
      deprecationWarned = true;
      const warn = options.logger.warn ?? options.logger.log;
      warn.call(
        options.logger,
        "[MongoService] As opções 'maxConnections' e 'connectionTimeoutMs' estão obsoletas e são ignoradas desde a 2.0.0 (um único MongoClient compartilhado; use mongoClientOptions.maxPoolSize / maxIdleTimeMS)."
      );
    }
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
    assertValidCompanyId(companyId);
    assertValidCollectionName(collectionName);
    const client = await this.getClient();
    return client.db(companyId).collection<T>(collectionName);
  }

  /**
   * Executa uma operação com uma collection MongoDB de uma empresa específica.
   * @param {string} companyId - O identificador da empresa (database).
   * @param {string} collectionName - O nome da collection.
   * @param {(collection: Collection<T>) => Promise<R>} operation - Função assíncrona a ser executada.
   * @return {Promise<R>} O resultado da operação.
   * @throws {MongoArgumentError} Se argumentos inválidos forem fornecidos.
   * @throws {MongoConnectionError} Se houver erro de conexão.
   * @throws {MongoServiceError} Se a operação falhar (erro original em `cause`).
   */
  async withConnection<T extends Document = Document, R = any>(
    companyId: string,
    collectionName: string,
    operation: (collection: Collection<T>) => Promise<R>
  ): Promise<R> {
    if (typeof operation !== "function") {
      throw new MongoArgumentError(
        "companyId, collectionName e operation são obrigatórios"
      );
    }
    const collection = await this.getCompanyDb<T>(companyId, collectionName);
    try {
      return await operation(collection);
    } catch (err) {
      throw new MongoServiceError(
        `Erro ao executar operação: ${(err as Error)?.message ?? String(err)}`,
        { cause: err }
      );
    }
  }

  /**
   * Libera o MongoClient compartilhado. O cliente só é fechado de fato quando a
   * última instância que o usa o libera. Idempotente.
   * @return {Promise<void>}
   */
  async closeAllConnections(): Promise<void> {
    const entry = this.entry;
    if (!entry) return;
    this.entry = undefined;
    try {
      await releaseSharedClient(entry);
      this.logger.log?.("[MongoService] Shared MongoClient released.");
    } catch (err) {
      this.logger.error?.("[MongoService] Error closing MongoClient", err);
    }
  }

  private async getClient(): Promise<MongoClient> {
    if (!this.entry) {
      this.entry = acquireSharedClient(this.mongoUrl, this.mongoClientOptions);
    }
    const entry = this.entry;
    let client: MongoClient;
    try {
      client = await getConnectedClient(entry);
    } catch (err) {
      throw new MongoConnectionError(
        `Erro ao conectar no banco da empresa: ${(err as Error)?.message ?? String(err)}`,
        { cause: err }
      );
    }
    if (entry.closed) {
      // closeAllConnections() rodou enquanto esta chamada aguardava o connect:
      // não entrega um cliente fechado (o driver o reabriria sem ninguém fechar).
      throw new MongoConnectionError(
        "Erro ao conectar no banco da empresa: MongoService foi fechado durante a conexão"
      );
    }
    return client;
  }
}
