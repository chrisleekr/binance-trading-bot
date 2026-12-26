// Migration 0101 moves the saved Claude model to the new default. A fresh database cannot show that an operator's own choice survives, so everything below 0101 is applied first, the model is saved, and only then is 0101 applied.

import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { migrate } from '../src/migrate.js';
import { HAS_INFRA, sharedDatabaseUrl } from './_infra.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(HERE, '..', 'migrations');
const TARGET = '0101_anthropic_model_sonnet_5_6.sql';

describe.skipIf(!HAS_INFRA)('anthropic model default migration', () => {
  const dbName = `anthropic_model_${randomUUID().replaceAll('-', '')}_test`;
  let adminUrl: URL;
  let stageDir: string;
  let client: Client;

  /**
   * Runs one statement on its own connection to the `postgres` database, because a database cannot be created or dropped from a connection to itself.
   *
   * @param sql - The create or drop statement for this suite's throwaway database.
   */
  const withAdmin = async (sql: string): Promise<void> => {
    const admin = new Client({ connectionString: adminUrl.toString() });
    await admin.connect();
    try {
      await admin.query(sql);
    } finally {
      await admin.end();
    }
  };

  beforeAll(async () => {
    stageDir = mkdtempSync(join(HERE, '.tmp-anthropic-model-mig-'));
    const baseUrl = await sharedDatabaseUrl();
    adminUrl = new URL(baseUrl);
    adminUrl.pathname = '/postgres';
    const target = new URL(baseUrl);
    target.pathname = `/${dbName}`;
    await withAdmin(`create database "${dbName}"`);

    for (const name of readdirSync(MIGRATIONS_DIR)) {
      if (name.endsWith('.sql') && name < TARGET) {
        copyFileSync(join(MIGRATIONS_DIR, name), join(stageDir, name));
      }
    }
    await migrate({
      connectionString: target.toString(),
      migrationsDir: stageDir,
      log: () => undefined,
    });
    client = new Client({ connectionString: target.toString() });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end();
    if (adminUrl) await withAdmin(`drop database if exists "${dbName}" with (force)`);
    if (stageDir) rmSync(stageDir, { recursive: true, force: true });
  });

  it.each([
    ['moves the old default', 'claude-sonnet-5', 'claude-sonnet-5-6'],
    ["keeps an operator's own choice", 'claude-opus-4-8', 'claude-opus-4-8'],
  ])('%s', async (_name, saved, expected) => {
    await client.query('begin');
    try {
      await client.query(
        'insert into ai_provider_config (id, anthropic_model) values (1, $1) on conflict (id) do update set anthropic_model = excluded.anthropic_model',
        [saved],
      );
      await client.query(readFileSync(join(MIGRATIONS_DIR, TARGET), 'utf8'));
      const { rows } = await client.query<{ model: string }>(
        'select anthropic_model as model from ai_provider_config where id = 1',
      );
      expect(rows[0]?.model).toBe(expected);
    } finally {
      await client.query('rollback');
    }
  });

  it('gives a new row the new default', async () => {
    await client.query('begin');
    try {
      await client.query(readFileSync(join(MIGRATIONS_DIR, TARGET), 'utf8'));
      await client.query('delete from ai_provider_config');
      await client.query('insert into ai_provider_config (id) values (1)');
      const { rows } = await client.query<{ model: string }>(
        'select anthropic_model as model from ai_provider_config where id = 1',
      );
      expect(rows[0]?.model).toBe('claude-sonnet-5-6');
    } finally {
      await client.query('rollback');
    }
  });
});
