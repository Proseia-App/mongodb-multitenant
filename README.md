# @proseia-app/mongodb-multitenant

Multi-tenant MongoDB access for Node.js and NestJS: one database per company
(`companyId`), served by **a single shared `MongoClient` per process**.

## Installation

```sh
npm install @proseia-app/mongodb-multitenant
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
  releases it. Calling it more than once (or concurrently) does nothing extra, and
  it never throws (close errors go to `logger.error`). A call still waiting for the
  connect when the client is closed rejects with `MongoConnectionError`; a call that
  starts after the close gets a new client.
- **No timers.** The driver's pool closes idle connections (`maxIdleTimeMS`).
  The library starts no `setInterval`.

### `mongoUrl` and the database path

The database is picked per call with `client.db(companyId)`, so the URL does not
need a database path. Pass the cluster URL, for example
`mongodb+srv://user:pass@cluster0.xxxx.mongodb.net` or
`mongodb://host:27017/?replicaSet=rs0`. A trailing slash is fine.

A path in the URL (`.../<db>`) does not select the companies' database. It only
changes the default `authSource` (the database used to authenticate) when
`authSource` is not given. With Atlas (`mongodb+srv://`), the SRV TXT record
supplies `authSource=admin`. With a non-SRV URL and users created in `admin`,
leave the path out or add `?authSource=admin`.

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
`DEFAULT_MONGO_CLIENT_OPTIONS`). Keys set to `undefined` are ignored, so
`{ maxPoolSize: undefined }` keeps 20. The options apply to the **whole process**
(per server of the cluster), not per company.

Services with the same `mongoUrl` and options share a client. Plain values
(strings, numbers, booleans, plain objects and arrays) are compared by value.
Functions, class instances (`Buffer`, `SecureContext`, `Date`, ...), symbols and
circular references are compared by identity: pass the same object to share.

### The shared pool: `maxPoolSize` caps the whole process

`maxPoolSize` (default 20) is the most connections the process opens to each
server, for **all companies and all `forRoot` imports together**. When every
connection is busy, an operation waits up to `waitQueueTimeoutMS` (5 s) and then
fails with a wait-queue timeout. Things that hold a connection for a long time
use up the pool:

- long aggregations, `$merge`/`$out` and big exports hold a connection for
  their whole run;
- each open change stream (`watch()`) keeps a connection busy;
- after an idle period (`minPoolSize: 0`), a burst of requests opens new
  connections at most `maxConnecting` (2) at a time per server, so the first
  requests of the burst wait a little longer.

Size `maxPoolSize` for the peak concurrent operations of one process, plus the
change streams it keeps open. Remember that the cluster's connection limit is
shared by every process of every API.

## Basic Usage (Node.js)

```typescript
import { MongoService } from "@proseia-app/mongodb-multitenant";

const mongoService = new MongoService({
  mongoUrl: "mongodb://localhost:27017", // required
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

- `mongoUrl` (**required**): MongoDB connection string (a database path is not needed; see above).
- `mongoClientOptions`: `MongoClient` options; they override the defaults above.
- `logger`: object with `log` (and optionally `warn` / `error`). Defaults to `console`.
- `maxConnections`: **deprecated, ignored** since 2.0.0.
- `connectionTimeoutMs`: **deprecated, ignored** since 2.0.0.

The deprecation warning is logged **only when a `logger` is passed**: one warning
per process, through `logger.warn` (or `logger.log`). Without a `logger` nothing is
logged. Nothing is thrown either way.

## Errors

- `MongoArgumentError`: invalid arguments. `companyId` must be a valid MongoDB
  database name: a non-empty string of at most 63 bytes (UTF-8), with none of
  `/ \ . " $`, spaces or NUL. (The extra `* < > : | ?` restrictions of a `mongod`
  running on Windows are not checked.) `collectionName` must be a non-empty string.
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
import { NestMongoModule } from "@proseia-app/mongodb-multitenant";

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
import { MongoService } from "@proseia-app/mongodb-multitenant";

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

`NestMongoModule` releases its `MongoService` in `onApplicationShutdown`. On
`app.close()`, Nest runs `onModuleDestroy`, then `beforeApplicationShutdown`, then
stops the HTTP/WebSocket/microservice servers, then runs `onApplicationShutdown`.
So requests still in flight while the servers stop can still use MongoDB, and the
client is closed after them. To also run this on `SIGTERM`/`SIGINT` (container
stop, deploys), the host app **must** enable shutdown hooks:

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
3. **Check `mongoUrl`.** 1.x added `/${companyId}` to it, which also made the
   company database the default `authSource` when none was set. 2.0 uses the URL as
   given. With Atlas SRV, `authSource=admin` comes from DNS. Otherwise, add
   `?authSource=admin` if your users live in `admin`.
4. **Check company ids.** Ids that are not valid database names (with `/`, `\`,
   `.`, `"`, `$`, spaces or NUL, or longer than 63 bytes) now fail with
   `MongoArgumentError` before reaching the server.
5. **Add `app.enableShutdownHooks()`** to the Nest app so connections close on
   `SIGTERM`. (In 1.x the module's shutdown hook did not work.) The client now
   closes in `onApplicationShutdown`, after the servers stop.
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
