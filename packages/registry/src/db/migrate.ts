/**
 * Creates the registry schema in an empty database and adds the tables that
 * replaced Val Town storage (kv, github_tokens) to an existing one.
 * Safe to run repeatedly: every statement is IF NOT EXISTS or only matches rows it hasn't fixed yet.
 *
 * The schema matches the final state of the Val Town migrations
 * (contentless FTS5 tables keyed by rowid).
 */
import { sqlite } from "./client.ts";

const LEGACY_ROOT = `json_extract(metadata, '$.directoryPath') = 'SKILL.md' AND deleted = 0
    AND json_extract(metadata, '$.rawFileUrl') NOT LIKE '%/SKILL.md/SKILL.md'`;
const FIXED_NAMESPACE = `'@' || json_extract(metadata, '$.repoOwner') || '/' || json_extract(metadata, '$.repoName')
      || '/' || json_extract(metadata, '$.repoName')`;

const statements = [
  `CREATE TABLE IF NOT EXISTS plugins (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    namespace TEXT NOT NULL,
    git_url TEXT NOT NULL,
    description TEXT,
    keywords TEXT,
    category TEXT,
    skills TEXT,
    version TEXT NOT NULL DEFAULT '1.0.0',
    author TEXT NOT NULL,
    metadata TEXT,
    stars INTEGER NOT NULL DEFAULT 0,
    verified INTEGER NOT NULL DEFAULT 0,
    downloads INTEGER NOT NULL DEFAULT 0,
    first_commit_at TEXT,
    content_hash TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS plugin_stats (
    plugin_id TEXT PRIMARY KEY,
    downloads_total INTEGER NOT NULL DEFAULT 0,
    downloads_week INTEGER NOT NULL DEFAULT 0,
    downloads_month INTEGER NOT NULL DEFAULT 0,
    last_downloaded_at TEXT,
    FOREIGN KEY (plugin_id) REFERENCES plugins(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_plugins_namespace ON plugins(namespace)`,
  `CREATE INDEX IF NOT EXISTS idx_plugins_name ON plugins(name)`,
  `CREATE INDEX IF NOT EXISTS idx_plugins_category ON plugins(category)`,
  `CREATE INDEX IF NOT EXISTS idx_plugins_content_hash ON plugins(content_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_plugins_skills ON plugins(skills)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_plugins_namespace_name ON plugins(namespace, name)`,
  `CREATE INDEX IF NOT EXISTS idx_plugins_downloads_stars ON plugins(downloads DESC, stars DESC)`,

  `CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    namespace TEXT NOT NULL,
    source_url TEXT NOT NULL,
    source_type TEXT NOT NULL DEFAULT 'github',
    description TEXT NOT NULL,
    version TEXT,
    dependencies TEXT,
    author TEXT NOT NULL,
    stars INTEGER NOT NULL DEFAULT 0,
    installs INTEGER NOT NULL DEFAULT 0,
    verified INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    duplicate INTEGER NOT NULL DEFAULT 0,
    metadata TEXT,
    first_commit_at TEXT,
    content_hash TEXT,
    last_checked_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS skill_stats (
    skill_id TEXT PRIMARY KEY,
    installs_total INTEGER NOT NULL DEFAULT 0,
    installs_week INTEGER NOT NULL DEFAULT 0,
    installs_month INTEGER NOT NULL DEFAULT 0,
    last_installed_at TEXT,
    FOREIGN KEY (skill_id) REFERENCES skills(id) ON DELETE CASCADE
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_namespace ON skills(namespace)`,
  `CREATE INDEX IF NOT EXISTS idx_skills_name ON skills(name)`,
  `CREATE INDEX IF NOT EXISTS idx_skills_author ON skills(author)`,
  `CREATE INDEX IF NOT EXISTS idx_skills_content_hash ON skills(content_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_skills_last_checked_at ON skills(last_checked_at)`,
  `CREATE INDEX IF NOT EXISTS idx_skills_health_queue ON skills(last_checked_at) WHERE deleted = 0 AND duplicate = 0`,
  `CREATE INDEX IF NOT EXISTS idx_skills_active ON skills(installs DESC, stars DESC, id) WHERE deleted = 0 AND duplicate = 0`,
  `CREATE INDEX IF NOT EXISTS idx_skills_active_covering ON skills(installs DESC, stars DESC) WHERE deleted = 0 AND duplicate = 0`,

  // Contentless FTS5 indexes, kept in sync by triggers using the base table's rowid
  `CREATE VIRTUAL TABLE IF NOT EXISTS plugins_fts USING fts5(
    name, description, keywords, namespace, skills,
    tokenize='porter unicode61 remove_diacritics 1', content=''
  )`,
  `CREATE TRIGGER IF NOT EXISTS plugins_ai AFTER INSERT ON plugins BEGIN
    INSERT INTO plugins_fts(rowid, name, description, keywords, namespace, skills)
    VALUES (NEW.rowid, NEW.name, NEW.description, NEW.keywords, NEW.namespace, NEW.skills);
  END`,
  `CREATE TRIGGER IF NOT EXISTS plugins_ad AFTER DELETE ON plugins BEGIN
    INSERT INTO plugins_fts(plugins_fts, rowid, name, description, keywords, namespace, skills)
    VALUES ('delete', OLD.rowid, OLD.name, OLD.description, OLD.keywords, OLD.namespace, OLD.skills);
  END`,
  `CREATE TRIGGER IF NOT EXISTS plugins_au AFTER UPDATE ON plugins
  WHEN OLD.name != NEW.name OR OLD.description != NEW.description OR OLD.keywords != NEW.keywords
    OR OLD.namespace != NEW.namespace OR OLD.skills != NEW.skills
  BEGIN
    INSERT INTO plugins_fts(plugins_fts, rowid, name, description, keywords, namespace, skills)
    VALUES ('delete', OLD.rowid, OLD.name, OLD.description, OLD.keywords, OLD.namespace, OLD.skills);
    INSERT INTO plugins_fts(rowid, name, description, keywords, namespace, skills)
    VALUES (NEW.rowid, NEW.name, NEW.description, NEW.keywords, NEW.namespace, NEW.skills);
  END`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS skills_fts USING fts5(
    name, description, namespace, author,
    tokenize='porter unicode61 remove_diacritics 1', content=''
  )`,
  `CREATE TRIGGER IF NOT EXISTS skills_ai AFTER INSERT ON skills
  WHEN NEW.deleted = 0 AND NEW.duplicate = 0 BEGIN
    INSERT INTO skills_fts(rowid, name, description, namespace, author)
    VALUES (NEW.rowid, NEW.name, NEW.description, NEW.namespace, NEW.author);
  END`,
  `CREATE TRIGGER IF NOT EXISTS skills_ad AFTER DELETE ON skills
  WHEN OLD.deleted = 0 AND OLD.duplicate = 0 BEGIN
    INSERT INTO skills_fts(skills_fts, rowid, name, description, namespace, author)
    VALUES ('delete', OLD.rowid, OLD.name, OLD.description, OLD.namespace, OLD.author);
  END`,
  `CREATE TRIGGER IF NOT EXISTS skills_au AFTER UPDATE ON skills
  WHEN OLD.name != NEW.name OR OLD.description != NEW.description OR OLD.namespace != NEW.namespace
    OR OLD.author != NEW.author OR OLD.deleted != NEW.deleted OR OLD.duplicate != NEW.duplicate
  BEGIN
    INSERT INTO skills_fts(skills_fts, rowid, name, description, namespace, author)
    SELECT 'delete', OLD.rowid, OLD.name, OLD.description, OLD.namespace, OLD.author
    WHERE OLD.deleted = 0 AND OLD.duplicate = 0;
    INSERT INTO skills_fts(rowid, name, description, namespace, author)
    SELECT NEW.rowid, NEW.name, NEW.description, NEW.namespace, NEW.author
    WHERE NEW.deleted = 0 AND NEW.duplicate = 0;
  END`,

  // Replaces Val Town blob storage
  `CREATE TABLE IF NOT EXISTS kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,

  // GitHub token pool, previously in the Val Town account database
  `CREATE TABLE IF NOT EXISTS github_tokens (
    id INTEGER PRIMARY KEY,
    github_user_id TEXT UNIQUE NOT NULL,
    github_username TEXT,
    avatar_url TEXT,
    encrypted_token TEXT NOT NULL,
    rate_limit_remaining INTEGER DEFAULT 5000,
    rate_limit_reset_at INTEGER,
    last_used_at INTEGER,
    is_healthy INTEGER DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tokens_healthy_lru ON github_tokens(is_healthy, last_used_at)`,

  // Skills whose SKILL.md sits at the repository root were stored as @owner/repo/SKILL.md with a
  // source URL ending in /SKILL.md, which the ZIP endpoint can't download. The indexer now names
  // them @owner/repo/repo and points at the branch. A directory named SKILL.md produced the same
  // directoryPath, so root files are told apart by their raw file URL.
  // First revive a deleted row under the fixed name, so retiring the legacy row leaves one live...
  `UPDATE skills SET deleted = 0
  WHERE deleted = 1 AND namespace IN (SELECT ${FIXED_NAMESPACE} FROM skills WHERE ${LEGACY_ROOT})`,
  // ...retire legacy rows whose fixed name already exists...
  `UPDATE skills SET deleted = 1
  WHERE ${LEGACY_ROOT}
    AND EXISTS (SELECT 1 FROM skills fixed WHERE fixed.id != skills.id
      AND fixed.namespace = ${FIXED_NAMESPACE.replaceAll("metadata", "skills.metadata")})`,
  // ...and rewrite the rest
  `UPDATE skills SET
    namespace = ${FIXED_NAMESPACE},
    source_url = substr(source_url, 1, length(source_url) - length('/SKILL.md')),
    metadata = json_set(metadata, '$.directoryPath', '')
  WHERE ${LEGACY_ROOT}`,
  // Raw file URLs were stored without encoding, so a directory like "c#-helper" was cut off at the
  // "#" and the health job deleted the skill. Raw URLs never contain a literal "#" or "?" otherwise.
  `UPDATE skills SET metadata = json_set(metadata, '$.rawFileUrl',
    replace(replace(json_extract(metadata, '$.rawFileUrl'), '#', '%23'), '?', '%3F'))
  WHERE json_extract(metadata, '$.rawFileUrl') LIKE '%#%' OR json_extract(metadata, '$.rawFileUrl') LIKE '%?%'`,
];

await sqlite.batch(statements, "write");
console.log(`Applied ${statements.length} schema statements`);
