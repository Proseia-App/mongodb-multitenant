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

import "reflect-metadata";
import { Injectable, Module } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { FakeMongoClient } from "./test-utils/fake-mongodb";
import { MongoService, NestMongoModule } from "./index";
import { sharedClientCount } from "./mongo.service";

const options = {
  mongoUrl: "mongodb://localhost:27017",
  logger: { log: () => {}, error: () => {} },
};

describe("NestMongoModule (shutdown)", () => {
  beforeEach(() => FakeMongoClient.reset());
  afterEach(() => jest.restoreAllMocks());

  it("moduleRef.close() chama closeAllConnections e fecha o cliente exatamente uma vez", async () => {
    const closeSpy = jest.spyOn(MongoService.prototype, "closeAllConnections");
    const moduleRef = await Test.createTestingModule({
      imports: [NestMongoModule.forRoot(options)],
    }).compile();

    const service = moduleRef.get(MongoService);
    expect(service).toBeInstanceOf(MongoService);
    await service.getCompanyDb("e1", "c");

    await moduleRef.close();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(FakeMongoClient.totals()).toEqual({ constructed: 1, connects: 1, closes: 1 });
    expect(sharedClientCount()).toBe(0);
  });

  it("forRoot importado duas vezes: 1 cliente e close exatamente uma vez no shutdown", async () => {
    @Injectable()
    class ServiceA {
      constructor(readonly mongo: MongoService) {}
    }

    @Module({ imports: [NestMongoModule.forRoot(options)], providers: [ServiceA], exports: [ServiceA] })
    class FeatureA {}

    @Module({ imports: [NestMongoModule.forRoot({ ...options })] })
    class FeatureB {}

    const closeSpy = jest.spyOn(MongoService.prototype, "closeAllConnections");
    const moduleRef = await Test.createTestingModule({
      imports: [FeatureA, FeatureB, NestMongoModule.forRoot(options)],
    }).compile();

    // Todas as instâncias do MongoService (uma por módulo) usam o mesmo cliente.
    const instances = new Set<MongoService>();
    for (const mod of (moduleRef as any).container.getModules().values()) {
      const wrapper = mod.providers.get(MongoService);
      if (wrapper?.instance) instances.add(wrapper.instance);
    }
    // 3 imports de forRoot => 3 MongoService (um por instância de módulo).
    expect(instances.size).toBe(3);
    for (const s of instances) await s.getCompanyDb("e", "c");
    await moduleRef.get(ServiceA, { strict: false }).mongo.getCompanyDb("x", "c");
    expect(FakeMongoClient.totals().constructed).toBe(1);

    await moduleRef.close();
    expect(closeSpy).toHaveBeenCalledTimes(3);
    expect(FakeMongoClient.totals()).toEqual({ constructed: 1, connects: 1, closes: 1 });
    expect(sharedClientCount()).toBe(0);
  });

  it("shutdown sem uso prévio não cria nem fecha cliente", async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [NestMongoModule.forRoot(options)],
    }).compile();
    await moduleRef.close();
    expect(FakeMongoClient.totals()).toEqual({ constructed: 0, connects: 0, closes: 0 });
  });
});
