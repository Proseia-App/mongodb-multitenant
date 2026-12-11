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

jest.mock("mongodb", () => ({
  MongoClient: require("./test-utils/fake-mongodb").FakeMongoClient,
}));

import { FakeMongoClient } from "./test-utils/fake-mongodb";
import {
  MongoService,
  MongoArgumentError,
  MongoConnectionError,
  MongoServiceError,
  DEFAULT_MONGO_CLIENT_OPTIONS,
} from "./index";
import { sharedClientCount } from "./mongo.service";

const URL = "mongodb+srv://user:pass@cluster0.example.net";
const silentLogger = { log: () => {}, error: () => {}, warn: () => {} };

describe("MongoService (cliente único compartilhado)", () => {
  const services: MongoService[] = [];
  const make = (opts: Partial<ConstructorParameters<typeof MongoService>[0]> = {}) => {
    const s = new MongoService({ mongoUrl: URL, logger: silentLogger, ...opts });
    services.push(s);
    return s;
  };

  beforeEach(() => FakeMongoClient.reset());

  afterEach(async () => {
    await Promise.all(services.splice(0).map((s) => s.closeAllConnections()));
    expect(sharedClientCount()).toBe(0);
  });

  it("não conecta no construtor (lazy)", () => {
    make();
    expect(FakeMongoClient.totals().constructed).toBe(0);
  });

  it("50 empresas diferentes => exatamente 1 MongoClient e 1 connect", async () => {
    const s = make();
    for (let i = 0; i < 50; i++) {
      const col: any = await s.getCompanyDb(`empresa_${i}`, "chats");
      expect(col.dbName).toBe(`empresa_${i}`);
      expect(col.collectionName).toBe("chats");
    }
    expect(FakeMongoClient.totals()).toEqual({ constructed: 1, connects: 1, closes: 0 });
  });

  it("usa a mongoUrl como recebida (sem sufixo /companyId) e client.db(companyId)", async () => {
    const s = make();
    const col: any = await s.getCompanyDb("abc123", "users");
    expect(FakeMongoClient.instances[0].url).toBe(URL);
    expect(col.namespace).toBe("abc123.users");
  });

  it("duas instâncias com mesma url+opções compartilham o cliente; fecha só após as duas fecharem", async () => {
    const a = make();
    const b = make();
    await a.getCompanyDb("e1", "c");
    await b.getCompanyDb("e2", "c");
    expect(FakeMongoClient.totals().constructed).toBe(1);
    const client = FakeMongoClient.instances[0];

    await a.closeAllConnections();
    expect(client.closeCalls).toBe(0);
    expect(sharedClientCount()).toBe(1);

    await b.closeAllConnections();
    expect(client.closeCalls).toBe(1);
    expect(sharedClientCount()).toBe(0);
  });

  it("opções diferentes => clientes diferentes; mesma opção em ordem diferente => mesmo cliente", async () => {
    const a = make({ mongoClientOptions: { maxPoolSize: 5, appName: "x" } });
    const b = make({ mongoClientOptions: { appName: "x", maxPoolSize: 5 } });
    const c = make({ mongoClientOptions: { maxPoolSize: 6 } });
    const d = make({ mongoUrl: "mongodb://outro-host:27017" });
    await Promise.all([a, b, c, d].map((s) => s.getCompanyDb("e", "c")));
    expect(FakeMongoClient.totals().constructed).toBe(3);
    expect(sharedClientCount()).toBe(3);
  });

  it("chamadas concorrentes na primeira utilização => 1 construção e 1 connect", async () => {
    FakeMongoClient.connectDelayMs = 20;
    const a = make();
    const b = make();
    await Promise.all(
      Array.from({ length: 30 }, (_, i) => (i % 2 ? a : b).getCompanyDb(`e${i}`, "c"))
    );
    expect(FakeMongoClient.totals()).toEqual({ constructed: 1, connects: 1, closes: 0 });
  });

  it("falha de connect não fica em cache: cliente falho é fechado e a próxima chamada reconecta", async () => {
    FakeMongoClient.failNextConnects = 1;
    const s = make();
    const err = await s.getCompanyDb("e", "c").catch((e) => e);
    expect(err).toBeInstanceOf(MongoConnectionError);
    expect(err).toBeInstanceOf(MongoServiceError);
    expect(err.message).toMatch(/^Erro ao conectar no banco da empresa: /);
    expect(err.message).toContain("ECONNREFUSED");
    expect(err.cause).toBeInstanceOf(Error);
    expect(FakeMongoClient.instances[0].closeCalls).toBe(1);

    const col: any = await s.getCompanyDb("e", "c");
    expect(col.collectionName).toBe("c");
    expect(FakeMongoClient.totals()).toEqual({ constructed: 2, connects: 2, closes: 1 });
    expect(FakeMongoClient.instances[1].connected).toBe(true);
  });

  it("falha concorrente: todas as chamadas recebem o erro de um único connect", async () => {
    FakeMongoClient.failNextConnects = 1;
    FakeMongoClient.connectDelayMs = 10;
    const s = make();
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => s.getCompanyDb("e", "c"))
    );
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(FakeMongoClient.totals().connects).toBe(1);
  });

  it("opções padrão do MongoClient exatamente como especificado", async () => {
    const s = make();
    await s.getCompanyDb("e", "c");
    const expected = {
      maxPoolSize: 20,
      minPoolSize: 0,
      maxIdleTimeMS: 300000,
      waitQueueTimeoutMS: 5000,
      connectTimeoutMS: 5000,
      serverSelectionTimeoutMS: 5000,
      heartbeatFrequencyMS: 10000,
      maxConnecting: 2,
    };
    expect(FakeMongoClient.instances[0].options).toEqual(expected);
    expect({ ...DEFAULT_MONGO_CLIENT_OPTIONS }).toEqual(expected);
  });

  it("mongoClientOptions sobrescrevem os padrões", async () => {
    const s = make({ mongoClientOptions: { maxPoolSize: 50, minPoolSize: 2, appName: "chat" } });
    await s.getCompanyDb("e", "c");
    expect(FakeMongoClient.instances[0].options).toMatchObject({
      maxPoolSize: 50,
      minPoolSize: 2,
      appName: "chat",
      maxIdleTimeMS: 300000,
      waitQueueTimeoutMS: 5000,
    });
  });

  it("opções obsoletas (maxConnections/connectionTimeoutMs) são ignoradas e não lançam", async () => {
    const a = make({ maxConnections: 1, connectionTimeoutMs: 10 });
    const b = make();
    await a.getCompanyDb("e1", "c");
    await a.getCompanyDb("e2", "c");
    await b.getCompanyDb("e3", "c");
    expect(FakeMongoClient.totals().constructed).toBe(1);
    expect(FakeMongoClient.instances[0].options).not.toHaveProperty("maxConnections");
  });

  it.each([
    ["vazio", ""],
    ["barra", "a/b"],
    ["contrabarra", "a\\b"],
    ["ponto", "a.b"],
    ["espaço", "a b"],
    ["aspas", 'a"b'],
    ["cifrão", "a$b"],
    ["NUL", "a\u0000b"],
    ["64 caracteres", "a".repeat(64)],
    ["não-string", 123 as unknown as string],
    ["undefined", undefined as unknown as string],
  ])("rejeita companyId inválido (%s) com MongoArgumentError", async (_label, companyId) => {
    const s = make();
    await expect(s.getCompanyDb(companyId, "c")).rejects.toBeInstanceOf(MongoArgumentError);
    await expect(s.withConnection(companyId, "c", async () => 1)).rejects.toBeInstanceOf(
      MongoArgumentError
    );
    expect(FakeMongoClient.totals().constructed).toBe(0);
  });

  it("aceita companyId com 63 caracteres, hífen, underscore e os caracteres restritos só no Windows", async () => {
    const s = make();
    for (const id of ["a".repeat(63), "empresa-01_x", "a*b", "a<b", "a>b", "a:b", "a|b", "a?b"]) {
      await expect(s.getCompanyDb(id, "c")).resolves.toBeDefined();
    }
  });

  it("rejeita companyId com mais de 63 bytes UTF-8 mesmo com menos de 63 caracteres", async () => {
    const s = make();
    await expect(s.getCompanyDb("é".repeat(32), "c")).rejects.toBeInstanceOf(MongoArgumentError);
  });

  it("rejeita collectionName vazio ou não-string", async () => {
    const s = make();
    await expect(s.getCompanyDb("e", "")).rejects.toBeInstanceOf(MongoArgumentError);
    await expect(s.getCompanyDb("e", null as unknown as string)).rejects.toBeInstanceOf(
      MongoArgumentError
    );
  });

  it("withConnection retorna o resultado da operação", async () => {
    const s = make();
    const r = await s.withConnection("e", "users", async (col: any) => col.namespace);
    expect(r).toBe("e.users");
  });

  it("withConnection envolve erros da operação em MongoServiceError mantendo cause", async () => {
    const s = make();
    const original = new Error("boom");
    const err = await s
      .withConnection("e", "c", async () => {
        throw original;
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(MongoServiceError);
    expect(err).not.toBeInstanceOf(MongoArgumentError);
    expect(err.message).toBe("Erro ao executar operação: boom");
    expect(err.cause).toBe(original);
  });

  it("withConnection repassa MongoArgumentError (argumentos e operation ausente)", async () => {
    const s = make();
    const err = await s.withConnection("", "c", async () => 1).catch((e) => e);
    expect(err).toBeInstanceOf(MongoArgumentError);
    expect(err.message).not.toMatch(/^Erro ao executar operação/);
    await expect(
      s.withConnection("e", "c", undefined as unknown as () => Promise<void>)
    ).rejects.toBeInstanceOf(MongoArgumentError);
  });

  it("withConnection repassa MongoConnectionError sem envolver", async () => {
    FakeMongoClient.failNextConnects = 1;
    const s = make();
    const err = await s.withConnection("e", "c", async () => 1).catch((e) => e);
    expect(err).toBeInstanceOf(MongoConnectionError);
  });

  it("closeAllConnections é idempotente e funciona sem uso prévio", async () => {
    const unused = make();
    await expect(unused.closeAllConnections()).resolves.toBeUndefined();

    const s = make();
    await s.getCompanyDb("e", "c");
    await s.closeAllConnections();
    await s.closeAllConnections();
    await s.closeAllConnections();
    expect(FakeMongoClient.totals().closes).toBe(1);
  });

  it("instância fechada pode ser reutilizada (readquire um cliente novo)", async () => {
    const s = make();
    await s.getCompanyDb("e", "c");
    await s.closeAllConnections();
    await s.getCompanyDb("e", "c");
    expect(FakeMongoClient.totals()).toEqual({ constructed: 2, connects: 2, closes: 1 });
  });

  it("close durante connect: a chamada pendente rejeita com MongoConnectionError e o cliente é fechado", async () => {
    FakeMongoClient.connectDelayMs = 20;
    const s = make();
    const pending = s.getCompanyDb("e", "c");
    await new Promise((r) => setImmediate(r));
    await s.closeAllConnections();
    const err = await pending.catch((e) => e);
    expect(err).toBeInstanceOf(MongoConnectionError);
    expect(err.message).toMatch(/fechado durante a conexão/);
    expect(FakeMongoClient.totals()).toEqual({ constructed: 1, connects: 1, closes: 1 });
    expect(sharedClientCount()).toBe(0);
  });

  it("chamada iniciada enquanto o cliente está fechando recebe um cliente novo", async () => {
    FakeMongoClient.closeDelayMs = 20;
    const a = make();
    const b = make();
    await a.getCompanyDb("e", "c");
    const old = FakeMongoClient.instances[0];

    const closing = a.closeAllConnections();
    await new Promise((r) => setImmediate(r));
    expect(old.closeCalls).toBe(1);
    expect(old.connected).toBe(true); // close ainda em andamento
    expect(sharedClientCount()).toBe(0);

    const col: any = await b.getCompanyDb("e2", "c");
    expect(col.dbName).toBe("e2");
    expect(FakeMongoClient.instances).toHaveLength(2);
    expect(FakeMongoClient.instances[1]).not.toBe(old);
    expect(FakeMongoClient.instances[1].connected).toBe(true);
    await closing;
    expect(old.connected).toBe(false);
    expect(FakeMongoClient.instances[1].closeCalls).toBe(0);
  });

  it("closeAllConnections concorrentes liberam uma única vez e nunca lançam", async () => {
    const a = make();
    const b = make();
    await a.getCompanyDb("e", "c");
    await b.getCompanyDb("e", "c");
    await Promise.all([a.closeAllConnections(), a.closeAllConnections()]);
    expect(FakeMongoClient.totals().closes).toBe(0); // b ainda segura o cliente
    await b.closeAllConnections();
    expect(FakeMongoClient.totals().closes).toBe(1);
  });

  it("closeAllConnections não lança se client.close falhar", async () => {
    const error = jest.fn();
    const s = make({ logger: { log: () => {}, error } });
    await s.getCompanyDb("e", "c");
    FakeMongoClient.instances[0].close = async () => {
      throw new Error("close falhou");
    };
    await expect(s.closeAllConnections()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
    expect(sharedClientCount()).toBe(0);
  });

  it("exige mongoUrl", () => {
    expect(() => new MongoService({} as any)).toThrow(MongoArgumentError);
  });

  it("não agenda timers ao construir, usar e fechar (sem setInterval de limpeza)", async () => {
    jest.useFakeTimers();
    try {
      const s = make({ maxConnections: 3, connectionTimeoutMs: 1000 });
      expect(jest.getTimerCount()).toBe(0);
      await s.getCompanyDb("e", "c");
      await s.withConnection("e2", "c", async () => 1);
      expect(jest.getTimerCount()).toBe(0);
      await s.closeAllConnections();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("chave do registro (opções não-JSON)", () => {
  const services: MongoService[] = [];
  const make = (mongoClientOptions: Record<string, unknown>) => {
    const s = new MongoService({
      mongoUrl: URL,
      logger: silentLogger,
      mongoClientOptions: mongoClientOptions as any,
    });
    services.push(s);
    return s;
  };
  const useAll = (...ss: MongoService[]) => Promise.all(ss.map((s) => s.getCompanyDb("e", "c")));

  beforeEach(() => FakeMongoClient.reset());
  afterEach(async () => {
    await Promise.all(services.splice(0).map((s) => s.closeAllConnections()));
    expect(sharedClientCount()).toBe(0);
  });

  it("valor undefined em mongoClientOptions mantém o padrão e a mesma chave de quem não passou", async () => {
    const a = make({ maxPoolSize: undefined, appName: undefined });
    const b = make({});
    await useAll(a, b);
    expect(FakeMongoClient.totals().constructed).toBe(1);
    expect(FakeMongoClient.instances[0].options.maxPoolSize).toBe(20);
    expect(FakeMongoClient.instances[0].options).not.toHaveProperty("appName");
  });

  it("funções: mesma referência compartilha, referências diferentes separam", async () => {
    const fn = () => undefined;
    const a = make({ monitorCommands: true, checkServerIdentity: fn });
    const b = make({ checkServerIdentity: fn, monitorCommands: true });
    const c = make({ monitorCommands: true, checkServerIdentity: () => undefined });
    await useAll(a, b, c);
    expect(FakeMongoClient.totals().constructed).toBe(2);
  });

  it("instâncias de classe: comparadas por identidade", async () => {
    const buf = Buffer.from("ca");
    const a = make({ ca: buf });
    const b = make({ ca: buf });
    const c = make({ ca: Buffer.from("ca") });
    const d = make({ secureContext: new (class Ctx {})() });
    await useAll(a, b, c, d);
    expect(FakeMongoClient.totals().constructed).toBe(3);
  });

  it("referência circular não estoura a pilha e é determinística", async () => {
    const circular: Record<string, unknown> = { level: 1 };
    circular.self = circular;
    const a = make({ driverInfo: circular });
    const b = make({ driverInfo: circular });
    const c = make({ driverInfo: { level: 1, nested: [circular, circular] } });
    await useAll(a, b, c);
    expect(FakeMongoClient.totals().constructed).toBe(2);
  });

  it("símbolos, bigint e NaN não quebram a chave", async () => {
    const sym = Symbol("x");
    const a = make({ x: sym, y: 10n, z: NaN });
    const b = make({ x: sym, y: 10n, z: NaN });
    const c = make({ x: Symbol("x"), y: 10n, z: NaN });
    await useAll(a, b, c);
    expect(FakeMongoClient.totals().constructed).toBe(2);
  });
});

describe("aviso de opções obsoletas", () => {
  it("avisa uma única vez pelo logger fornecido e nunca lança", () => {
    jest.isolateModules(() => {
      const { MongoService: Fresh } = require("./mongo.service");
      const warn = jest.fn();
      const logger = { log: jest.fn(), warn };
      new Fresh({ mongoUrl: URL, logger, maxConnections: 30 });
      new Fresh({ mongoUrl: URL, logger, connectionTimeoutMs: 1000 });
      new Fresh({ mongoUrl: URL, logger });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(/maxConnections/);
    });
  });

  it("usa logger.log quando não há warn; sem logger não loga nada", () => {
    jest.isolateModules(() => {
      const { MongoService: Fresh } = require("./mongo.service");
      const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const consoleLog = jest.spyOn(console, "log").mockImplementation(() => {});
      new Fresh({ mongoUrl: URL, maxConnections: 30 });
      expect(consoleWarn).not.toHaveBeenCalled();
      expect(consoleLog).not.toHaveBeenCalled();
      const log = jest.fn();
      new Fresh({ mongoUrl: URL, logger: { log }, maxConnections: 30 });
      expect(log).toHaveBeenCalledTimes(1);
      consoleWarn.mockRestore();
      consoleLog.mockRestore();
    });
  });
});
