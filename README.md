# mongodb-multitenant

Multi-tenant MongoDB access for Node.js and NestJS: one database per company
(`companyId`), served by **a single shared `MongoClient` per process**.

## Installation

```sh
npm install mongodb-multitenant
```

## How it works (2.x)

- **One shared client.** Every `MongoService` instance with the same `mongoUrl`
  and the same effective `MongoClient` options uses the same `MongoClient`
  (module-level registry with reference counting). Each company is reached with
  `client.db(companyId)`, so 50 companies or 5 `NestMongoModule.forRoot(...)`
  calls with the same options still mean **one** client and **one** connection pool.
- **Lazy, deduplicated connect.** Nothing connects in the constructor. The first
  call connects; concurrent first calls wait on the same connect. A failed connect
  is not cached: the failed client is closed and the next call tries again.
- **Reference-counted close.** `closeAllConnections()` releases this instance's
  hold on the shared client. The client is closed only when the last holder
  releases it. Calling it more than once does nothing.
- **No timers.** The driver's pool closes idle connections (`maxIdleTimeMS`).
  The library starts no `setInterval`.

### `mongoUrl` must not include a database path

Pass the cluster URL only, for example
`mongodb+srv://user:pass@cluster0.xxxx.mongodb.net` or
`mongodb://host:27017/?replicaSet=rs0`. Do **not** add `/<database>`: the database
is picked per call with `client.db(companyId)`. With Atlas (`mongodb+srv://`), the
SRV TXT record supplies `authSource=admin`. With a non-SRV URL, add
`?authSource=admin` (or your auth database) as a query option if needed.

### Default `MongoClient` options

| Option                     | Default           |
| -------------------------- | ----------------- |
| `maxPoolSize`              | `20`              |
| `minPoolSize`              | `0`               |
| `maxIdleTimeMS`            | `300000` (5 min)  |
| `waitQueueTimeoutMS`       | `5000`            |
| `connectTimeoutMS`         | `5000`            |
| `serverSelectionTimeoutMS` | `5000`            |
| `heartbeatFrequencyMS`     | `10000`           |
| `maxConnecting`            | `2`               |

Values in `mongoClientOptions` override these defaults (also exported as
`DEFAULT_MONGO_CLIENT_OPTIONS`). They apply to the **whole process** (per
server of the cluster), not per company.

## Basic Usage (Node.js)

```typescript
import { MongoService } from "mongodb-multitenant";

const mongoService = new MongoService({
  mongoUrl: "mongodb://localhost:27017", // required, no database path
  mongoClientOptions: { maxPoolSize: 30 }, // optional, overrides the defaults
});

// Getting a collection (database = companyId)
const usersCollection = await mongoService.getCompanyDb("company1", "users");

// Using withConnection
const user = await mongoService.withConnection(
  "company1",
  "users",
  async (col) => col.findOne({ email: "user@example.com" })
);

// On shutdown
await mongoService.closeAllConnections();
```

## Options

- `mongoUrl` (**required**): MongoDB connection string, without a database path.
- `mongoClientOptions`: `MongoClient` options; they override the defaults above.
- `logger`: object with `log` (and optionally `warn` / `error`). Defaults to `console`.
- `maxConnections`: **deprecated, ignored** since 2.0.0.
- `connectionTimeoutMs`: **deprecated, ignored** since 2.0.0.

When a deprecated option is set and a `logger` is given, a single warning is
logged per process. Nothing is thrown.

## Errors

- `MongoArgumentError`: invalid arguments. `companyId` must be a valid MongoDB
  database name: a non-empty string of at most 63 bytes, with none of
  `/ \ . " $ * < > : | ?`, spaces or NUL. `collectionName` must be a non-empty string.
- `MongoConnectionError`: connecting failed (message starts with
  `Erro ao conectar no banco da empresa:`).
- `MongoServiceError`: base class. `withConnection` wraps any error thrown by
  your operation as `Erro ao executar operação: <message>`, with the original
  error in `cause`. Argument and connection errors are not wrapped.

All of them extend `MongoServiceError`.

---

## Usage with NestJS

```typescript
import { Module } from "@nestjs/common";
import { NestMongoModule } from "mongodb-multitenant";

@Module({
  imports: [
    NestMongoModule.forRoot({
      mongoUrl: process.env.MONGODB_URL!,
      // mongoClientOptions: { maxPoolSize: 30 },
    }),
  ],
})
export class AppModule {}
```

Inject `MongoService` into your providers:

```typescript
import { Injectable } from "@nestjs/common";
import { MongoService } from "mongodb-multitenant";

@Injectable()
export class UserService {
  constructor(private readonly mongoService: MongoService) {}

  async getUserByEmail(companyId: string, email: string) {
    return this.mongoService.withConnection(companyId, "users", (col) =>
      col.findOne({ email })
    );
  }
}
```

### Shutdown: call `app.enableShutdownHooks()`

`NestMongoModule` releases its `MongoService` in `onModuleDestroy`. Nest runs that
hook on `app.close()`. To also run it on `SIGTERM`/`SIGINT` (container stop,
deploys), the host app must enable shutdown hooks:

```typescript
const app = await NestFactory.create(AppModule);
app.enableShutdownHooks();
await app.listen(3000);
```

Importing `forRoot` more than once is fine: every `MongoService` with the same
options shares one client, and the client is closed once, when the last module
is destroyed.

---

## Migrating from 1.x to 2.0

1.x opened one `MongoClient` per company (`${mongoUrl}/${companyId}`, its own
pool of up to 10 connections, 15-minute idle cleanup timers), and each
`forRoot` had its own set of clients. 2.0 uses one shared client for the process.

1. **Remove `maxConnections` and `connectionTimeoutMs`.** They are ignored now.
2. **Remove per-company pool tuning.** `mongoClientOptions.maxPoolSize` now limits
   the connections of the **whole process** (per server), shared by all companies
   and all `forRoot` imports. Size it for the total load of the process: the new
   default is 20. Idle connections are closed by the driver after `maxIdleTimeMS`
   (default 5 minutes).
3. **Check `mongoUrl` has no database path.** 1.x added `/${companyId}` to it;
   2.0 uses it as given.
4. **Check company ids.** Ids that are not valid database names (with `.`, `$`,
   spaces, and so on, or longer than 63 bytes) now fail with `MongoArgumentError`
   before reaching the server.
5. **Add `app.enableShutdownHooks()`** to the Nest app so connections close on
   `SIGTERM`. (In 1.x the module's shutdown hook did not work.)
6. **`ConnectionInfo` type removed.** It described the per-company bookkeeping
   that no longer exists.
7. **`withConnection` connection failures** now reject with
   `MongoConnectionError` (still a `MongoServiceError`) instead of being wrapped as
   `Erro ao executar operação: ...`.
8. `closeAllConnections()` releases the shared client; it is closed only when no
   other `MongoService` with the same configuration still holds it.

---

## License

MPL-2.0
