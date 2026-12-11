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
 * Tipos de erro customizados para a lib.
 * O segundo parâmetro (opcional) permite preservar o erro original em `cause`.
 */
export class MongoServiceError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MongoServiceError";
  }
}

export class MongoConnectionError extends MongoServiceError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MongoConnectionError";
  }
}

export class MongoArgumentError extends MongoServiceError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MongoArgumentError";
  }
}
