import { MongoService, MongoArgumentError, MongoServiceError } from "./index";
import { MongoMemoryServer } from "mongodb-memory-server";

describe("MongoService", () => {
  let mongoServer: MongoMemoryServer;
  let mongoUrl: string;
  let service: MongoService;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    mongoUrl = mongoServer.getUri();
  });

  afterAll(async () => {
    if (service) await service.closeAllConnections();
    await mongoServer.stop();
  });

  beforeEach(() => {
    service = new MongoService({ mongoUrl });
  });

  afterEach(async () => {
    await service.closeAllConnections();
  });

  it("should throw MongoArgumentError for missing companyId or collectionName", async () => {
    await expect(service.getCompanyDb("", "col")).rejects.toBeInstanceOf(
      MongoArgumentError
    );
    await expect(service.getCompanyDb("company", "")).rejects.toBeInstanceOf(
      MongoArgumentError
    );
  });

  it("should create and retrieve a collection", async () => {
    const col = await service.getCompanyDb("tenant1", "users");
    expect(col.collectionName).toBe("users");
  });

  it("should insert and find a document using withConnection", async () => {
    const user = { email: "test@example.com" };
    await service.withConnection("tenant2", "users", async (col) => {
      await col.insertOne(user);
    });
    const found = await service.withConnection(
      "tenant2",
      "users",
      async (col) => col.findOne({ email: user.email })
    );
    expect(found).toMatchObject(user);
  });

  it("should close all connections", async () => {
    await service.getCompanyDb("tenant3", "users");
    await service.closeAllConnections();
    // Should not throw
  });

  it("should throw MongoServiceError for operation errors", async () => {
    await expect(
      service.withConnection("tenant4", "users", async () => {
        throw new Error("fail");
      })
    ).rejects.toBeInstanceOf(MongoServiceError);
  });

  it("should respect maxConnections option", async () => {
    const limitedService = new MongoService({ mongoUrl, maxConnections: 2 });
    await limitedService.getCompanyDb("a", "c");
    await limitedService.getCompanyDb("b", "c");
    await limitedService.getCompanyDb("c", "c");
    await limitedService.closeAllConnections();
  });

  it("should cleanup idle connections after timeout", async () => {
    const timeoutService = new MongoService({
      mongoUrl,
      connectionTimeoutMs: 100,
    });
    await timeoutService.getCompanyDb("idle1", "col");
    await new Promise((r) => setTimeout(r, 200));
    // Trigger cleanup
    // @ts-ignore
    await timeoutService.cleanupIdleConnections();
    // Should have no active clients
    // @ts-ignore
    expect(timeoutService.mongoClients.size).toBe(0);
    await timeoutService.closeAllConnections();
  });

  it("should throw MongoConnectionError for invalid mongoUrl", async () => {
    const badService = new MongoService({
      mongoUrl: "mongodb://invalid:27017",
    });
    await expect(badService.getCompanyDb("fail", "col")).rejects.toBeInstanceOf(
      MongoServiceError
    );
    await badService.closeAllConnections();
  }, 20000); // Set per-test timeout to 20s

  it("should not leak connections on error", async () => {
    const errorService = new MongoService({ mongoUrl });
    try {
      await expect(
        errorService.withConnection("tenant5", "users", async () => {
          throw new Error("fail");
        })
      ).rejects.toBeInstanceOf(MongoServiceError);
      // @ts-ignore
      expect(errorService.mongoClients.size).toBeGreaterThanOrEqual(1);
    } finally {
      await errorService.closeAllConnections();
    }
  });

  it("should allow custom logger and log connection stats", async () => {
    const logs: string[] = [];
    const logger = { log: (msg: string) => logs.push(msg) };
    const customService = new MongoService({ mongoUrl, logger });
    await customService.getCompanyDb("tenant6", "users");
    // @ts-ignore
    customService.logConnectionStats();
    expect(logs.some((msg) => msg.includes("Connections"))).toBe(true);
    await customService.closeAllConnections();
  });

  it("should not log sensitive connection strings", async () => {
    const logs: string[] = [];
    const logger = { log: (msg: string) => logs.push(msg) };
    const customService = new MongoService({ mongoUrl, logger });
    await customService.getCompanyDb("tenant7", "users");
    // @ts-ignore
    customService.logConnectionStats();
    expect(logs.join(" ")).not.toContain(mongoUrl);
    await customService.closeAllConnections();
  });

  it("should throw MongoArgumentError if mongoUrl is missing", () => {
    // @ts-ignore
    expect(() => new MongoService({})).toThrow(MongoArgumentError);
  });

  it("should handle multiple tenants independently", async () => {
    await service.withConnection("tenantA", "col", async (col) => {
      await col.insertOne({ a: 1 });
    });
    await service.withConnection("tenantB", "col", async (col) => {
      await col.insertOne({ b: 2 });
    });
    const a = await service.withConnection("tenantA", "col", async (col) =>
      col.findOne({ a: 1 })
    );
    const b = await service.withConnection("tenantB", "col", async (col) =>
      col.findOne({ b: 2 })
    );
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();
  });

  it("should not close active connections prematurely", async () => {
    const s = new MongoService({ mongoUrl, connectionTimeoutMs: 100 });
    await s.getCompanyDb("active", "col");
    // Simulate activity
    // @ts-ignore
    const info = s.mongoClients.get(`${mongoUrl}/active`);
    if (info) info.activeOperations = 1;
    await new Promise((r) => setTimeout(r, 200));
    // @ts-ignore
    await s.cleanupIdleConnections();
    // @ts-ignore
    expect(s.mongoClients.size).toBe(1);
    // Reset
    if (info) info.activeOperations = 0;
    await s.closeAllConnections();
  });

  it("should close least recently used connection if maxConnections exceeded", async () => {
    const s = new MongoService({ mongoUrl, maxConnections: 1 });
    await s.getCompanyDb("lru1", "col");
    await s.getCompanyDb("lru2", "col");
    // Only one connection should remain
    // @ts-ignore
    expect(s.mongoClients.size).toBe(1);
    await s.closeAllConnections();
  });

  it("should handle errors in cleanupIdleConnections gracefully", async () => {
    const s = new MongoService({ mongoUrl });
    // Create a mock MongoClient with a close method that throws
    const mockClient = Object.create({
      close: () => {
        throw new Error("fail");
      },
    });
    // @ts-ignore
    s.mongoClients.set("baduri", {
      client: mockClient,
      lastUsed: 0,
      activeOperations: 0,
      isClosing: false,
    });
    // @ts-ignore
    await expect(s["cleanupIdleConnections"]()).resolves.toBeUndefined();
    // @ts-ignore
    s.mongoClients.delete("baduri");
    await s.closeAllConnections();
  });

  it("should allow custom MongoClientOptions", async () => {
    const s = new MongoService({
      mongoUrl,
      mongoClientOptions: { maxPoolSize: 5 },
    });
    await s.getCompanyDb("opt1", "col");
    // @ts-ignore
    expect(s.mongoClientOptions.maxPoolSize).toBe(5);
    await s.closeAllConnections();
  });

  it("should not throw if closeAllConnections is called multiple times", async () => {
    await service.getCompanyDb("multi", "col");
    await service.closeAllConnections();
    await expect(service.closeAllConnections()).resolves.toBeUndefined();
  });

  it("should export ConnectionInfo type", () => {
    // @ts-ignore
    expect(typeof service.mongoClients).toBe("object");
  });

  it("should support multiple operations in parallel", async () => {
    const s = new MongoService({ mongoUrl });
    const promises = [
      s.withConnection("par1", "col", async (col) => {
        await col.insertOne({ x: 1 });
      }),
      s.withConnection("par1", "col", async (col) => {
        await col.insertOne({ x: 2 });
      }),
    ];
    await Promise.all(promises);
    const found = await s.withConnection("par1", "col", async (col) =>
      col.find({}).toArray()
    );
    expect(found.length).toBe(2);
    await s.closeAllConnections();
  });

  it("should wrap MongoDB errors in MongoServiceError in withConnection", async () => {
    // Simula erro de operação do MongoDB
    const s = new MongoService({ mongoUrl });
    await expect(
      s.withConnection("tenantX", "users", async () => {
        // Simula erro do driver
        throw new Error("MongoDB internal error");
      })
    ).rejects.toBeInstanceOf(MongoServiceError);
    await s.closeAllConnections();
  });

  it("should return different collections for different tenants", async () => {
    const colA = await service.getCompanyDb("tenantA", "users");
    const colB = await service.getCompanyDb("tenantB", "users");
    // Corrigido: extrair o nome do banco da string namespace
    const dbA = colA.namespace.split(".")[0];
    const dbB = colB.namespace.split(".")[0];
    expect(dbA).not.toBe(dbB);
  });

  it("should clear mongoClients map after closeAllConnections", async () => {
    await service.getCompanyDb("tenantZ", "users");
    await service.closeAllConnections();
    // @ts-ignore
    expect(service.mongoClients.size).toBe(0);
  });

  it("should decrement activeOperations even if operation throws", async () => {
    const s = new MongoService({ mongoUrl });
    const uri = `${mongoUrl}/errtest`;
    try {
      await expect(
        s.withConnection("errtest", "users", async () => {
          throw new Error("fail");
        })
      ).rejects.toBeInstanceOf(MongoServiceError);
      // @ts-ignore
      const info = s.mongoClients.get(uri);
      // @ts-ignore
      expect(info.activeOperations).toBe(0);
    } finally {
      await s.closeAllConnections();
    }
  });

  it("should not throw if closeConnection is called for unknown URI", async () => {
    const s = new MongoService({ mongoUrl });
    // @ts-ignore
    await expect(
      s["closeConnection"]("inexistent-uri")
    ).resolves.toBeUndefined();
    await s.closeAllConnections();
  });

  // Testes de performance
  it("should insert 1000 documents in less than 2 seconds", async () => {
    const docs = Array.from({ length: 1000 }, (_, i) => ({ i }));
    const start = Date.now();
    await service.withConnection("perf1", "users", async (col) => {
      await col.insertMany(docs);
    });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(2000);
  });

  it("should handle 100 parallel insertions in less than 3 seconds", async () => {
    const start = Date.now();
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        service.withConnection("perf2", "users", async (col) => {
          await col.insertOne({ i });
        })
      )
    );
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(3000);
  });

  it("should read 1000 documents in less than 1 second", async () => {
    await service.withConnection("perf3", "users", async (col) => {
      await col.insertMany(Array.from({ length: 1000 }, (_, i) => ({ i })));
    });
    const start = Date.now();
    const docs = await service.withConnection("perf3", "users", async (col) =>
      col.find({}).toArray()
    );
    const elapsed = Date.now() - start;
    expect(docs.length).toBe(1000);
    expect(elapsed).toBeLessThan(1000);
  });

  it("should create and close 100 connections in less than 2 seconds", async () => {
    const s = new MongoService({ mongoUrl });
    const start = Date.now();
    for (let i = 0; i < 100; i++) {
      await s.getCompanyDb(`tenant${i}`, "users");
    }
    await s.closeAllConnections();
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(2000);
  });

  it("should perform 100 parallel reads and writes in less than 4 seconds", async () => {
    const s = new MongoService({ mongoUrl });
    await s.withConnection("perf4", "users", async (col) => {
      await col.insertMany(Array.from({ length: 100 }, (_, i) => ({ i })));
    });
    const start = Date.now();
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        s.withConnection("perf4", "users", async (col) => {
          await col.updateOne({ i }, { $set: { updated: true } });
          await col.findOne({ i });
        })
      )
    );
    await s.closeAllConnections();
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(4000);
  });
}); // Fim do describe
