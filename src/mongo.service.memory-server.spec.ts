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
 * Testes de integração com o driver real contra um mongod local
 * (mongodb-memory-server). Não acessam nenhum MongoDB externo.
 */
import {
  MongoService,
  MongoArgumentError,
  MongoServiceError,
  MongoConnectionError,
} from "./index";
import { sharedClientCount } from "./mongo.service";
import { MongoMemoryServer } from "mongodb-memory-server";

const silentLogger = { log: () => {}, error: () => {}, warn: () => {} };

describe("MongoService (driver real + mongodb-memory-server)", () => {
  let mongoServer: MongoMemoryServer;
  let mongoUrl: string;
  let service: MongoService;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    // getUri() termina com "/"; a 2.0 exige mongoUrl sem caminho de database.
    mongoUrl = mongoServer.getUri().replace(/\/$/, "");
  });

  afterAll(async () => {
    await mongoServer.stop();
  });

  beforeEach(() => {
    service = new MongoService({ mongoUrl, logger: silentLogger });
  });

  afterEach(async () => {
    await service.closeAllConnections();
    expect(sharedClientCount()).toBe(0);
  });

  it("cria e retorna a collection na database da empresa", async () => {
    const col = await service.getCompanyDb("tenant1", "users");
    expect(col.collectionName).toBe("users");
    expect(col.dbName).toBe("tenant1");
  });

  it("insere e lê documentos com withConnection, isolando empresas", async () => {
    await service.withConnection("tenantA", "col", (col) => col.insertOne({ a: 1 }));
    await service.withConnection("tenantB", "col", (col) => col.insertOne({ b: 2 }));
    const a = await service.withConnection("tenantA", "col", (col) => col.find({}).toArray());
    const b = await service.withConnection("tenantB", "col", (col) => col.find({}).toArray());
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ a: 1 });
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ b: 2 });
  });

  it("muitas empresas e operações paralelas usam um único cliente", async () => {
    const other = new MongoService({ mongoUrl, logger: silentLogger });
    try {
      await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          (i % 2 ? service : other).withConnection(`par${i % 10}`, "c", (col) =>
            col.insertOne({ i })
          )
        )
      );
      expect(sharedClientCount()).toBe(1);
      const total = await service.withConnection("par0", "c", (col) => col.countDocuments());
      expect(total).toBe(4);
    } finally {
      await other.closeAllConnections();
    }
  });

  it("envolve erros do driver em MongoServiceError", async () => {
    await service.withConnection("dup", "c", (col) => col.insertOne({ _id: 1 } as any));
    const err = await service
      .withConnection("dup", "c", (col) => col.insertOne({ _id: 1 } as any))
      .catch((e) => e);
    expect(err).toBeInstanceOf(MongoServiceError);
    expect(err.message).toMatch(/^Erro ao executar operação: .*duplicate key/);
  });

  it("rejeita companyId inválido antes de tocar no driver", async () => {
    await expect(service.getCompanyDb("a.b", "c")).rejects.toBeInstanceOf(MongoArgumentError);
  });

  it("lança MongoConnectionError para host inexistente e não deixa cliente no registro", async () => {
    const bad = new MongoService({
      mongoUrl: "mongodb://127.0.0.1:1",
      mongoClientOptions: { serverSelectionTimeoutMS: 500, connectTimeoutMS: 500 },
      logger: silentLogger,
    });
    try {
      const err = await bad.getCompanyDb("x", "c").catch((e) => e);
      expect(err).toBeInstanceOf(MongoConnectionError);
      expect(err.message).toMatch(/^Erro ao conectar no banco da empresa: /);
    } finally {
      await bad.closeAllConnections();
    }
  }, 10000);

  it("closeAllConnections é idempotente", async () => {
    await service.getCompanyDb("multi", "col");
    await service.closeAllConnections();
    await expect(service.closeAllConnections()).resolves.toBeUndefined();
  });
});
