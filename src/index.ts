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

export {
  MongoServiceError,
  MongoConnectionError,
  MongoArgumentError,
} from "./errors";

export {
  MongoService,
  DEFAULT_MONGO_CLIENT_OPTIONS,
} from "./mongo.service";
export type { MongoServiceOptions, MongoServiceLogger } from "./mongo.service";

export { NestMongoModule } from "./nest-mongo.module";
