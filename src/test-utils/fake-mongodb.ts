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

/**
 * MongoClient falso usado pelos testes via `jest.mock("mongodb", ...)`.
 * Conta construções/connect/close e devolve Db/Collection falsos.
 */
export class FakeMongoClient {
  static instances: FakeMongoClient[] = [];
  /** Quantas das próximas chamadas a connect() devem falhar. */
  static failNextConnects = 0;
  /** Atraso artificial do connect (ms) para testar concorrência. */
  static connectDelayMs = 0;
  /** Atraso artificial do close (ms) para testar chamadas durante o fechamento. */
  static closeDelayMs = 0;

  connectCalls = 0;
  closeCalls = 0;
  connected = false;

  constructor(
    public readonly url: string,
    public readonly options: Record<string, unknown>
  ) {
    FakeMongoClient.instances.push(this);
  }

  static reset(): void {
    FakeMongoClient.instances = [];
    FakeMongoClient.failNextConnects = 0;
    FakeMongoClient.connectDelayMs = 0;
    FakeMongoClient.closeDelayMs = 0;
  }

  static totals() {
    const all = FakeMongoClient.instances;
    return {
      constructed: all.length,
      connects: all.reduce((n, c) => n + c.connectCalls, 0),
      closes: all.reduce((n, c) => n + c.closeCalls, 0),
    };
  }

  async connect(): Promise<this> {
    this.connectCalls++;
    if (FakeMongoClient.connectDelayMs > 0) {
      await new Promise((r) => setTimeout(r, FakeMongoClient.connectDelayMs));
    }
    if (FakeMongoClient.failNextConnects > 0) {
      FakeMongoClient.failNextConnects--;
      throw new Error("connect ECONNREFUSED");
    }
    this.connected = true;
    return this;
  }

  async close(): Promise<void> {
    this.closeCalls++;
    if (FakeMongoClient.closeDelayMs > 0) {
      await new Promise((r) => setTimeout(r, FakeMongoClient.closeDelayMs));
    }
    this.connected = false;
  }

  db(name: string) {
    return {
      databaseName: name,
      collection: (collectionName: string) => ({
        collectionName,
        dbName: name,
        namespace: `${name}.${collectionName}`,
      }),
    };
  }
}
