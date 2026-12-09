import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Checks the Grok Bot plugin (Cursor marketplace format) without network or
// dependencies. Field rules follow cursor/plugins schemas/*.schema.json.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pluginRoot = path.join(root, "plugins", "grok-bot");
const canonicalSkillRoot = path.join(root, "skills", "inline");
const bundledSkillRoot = path.join(pluginRoot, "skills", "inline");

const PLUGIN_FIELDS = new Set([
  "name", "displayName", "version", "description", "minClientVersions", "author", "publisher",
  "homepage", "repository", "license", "keywords", "category", "tags", "logo",
  "rules", "agents", "skills", "commands", "hooks", "mcpServers", "variables",
]);
const MARKETPLACE_ENTRY_FIELDS = new Set(["name", "source", "description", "minClientVersions"]);
const NAME = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function readJson(absolutePath) {
  return JSON.parse(await readFile(absolutePath, "utf8"));
}

async function requireFileInPlugin(relativePath, field) {
  check(typeof relativePath === "string" && !path.isAbsolute(relativePath), `${field} must be a relative path`);
  check(!relativePath.split(/[\\/]/).includes(".."), `${field} must not contain ..`);
  const absolutePath = path.resolve(pluginRoot, relativePath);
  check(absolutePath.startsWith(`${pluginRoot}${path.sep}`), `${field} must stay inside plugins/grok-bot`);
  const metadata = await lstat(absolutePath);
  check(!metadata.isSymbolicLink(), `${field} must not be a symbolic link`);
  return { absolutePath, metadata };
}

async function collectFiles(directory, prefix = "") {
  const files = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === ".DS_Store") continue;
    const relativePath = path.join(prefix, entry.name);
    check(!entry.isSymbolicLink(), `${relativePath} must not be a symbolic link`);
    if (entry.isDirectory()) files.push(...(await collectFiles(path.join(directory, entry.name), relativePath)));
    else if (entry.isFile()) files.push(relativePath);
  }
  return files;
}

function frontmatter(contents, file) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(contents);
  check(match, `${file} must start with YAML frontmatter`);
  const fields = {};
  for (const line of match[1].split("\n")) {
    const pair = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (pair) fields[pair[1]] = pair[2].trim();
  }
  return fields;
}

// Marketplace at the repository root.
const marketplace = await readJson(path.join(root, ".cursor-plugin", "marketplace.json"));
check(typeof marketplace.name === "string" && marketplace.name.length > 0, "marketplace name is required");
check(Array.isArray(marketplace.plugins) && marketplace.plugins.length > 0, "marketplace plugins must be a non-empty array");
const entry = marketplace.plugins.find((plugin) => plugin.source === "plugins/grok-bot");
check(entry, "marketplace must list plugins/grok-bot");
for (const key of Object.keys(entry)) check(MARKETPLACE_ENTRY_FIELDS.has(key), `marketplace entry field ${key} is not allowed`);

// Plugin manifest.
const manifest = await readJson(path.join(pluginRoot, ".cursor-plugin", "plugin.json"));
for (const key of Object.keys(manifest)) check(PLUGIN_FIELDS.has(key), `plugin.json field ${key} is not allowed`);
check(NAME.test(manifest.name), "plugin name must be kebab-case");
check(manifest.name === entry.name, "plugin and marketplace names must match");
check(/^\d+\.\d+\.\d+$/.test(manifest.version), "plugin version must be semver");
check(typeof manifest.description === "string" && manifest.description.trim(), "plugin description is required");
check(typeof manifest.author?.name === "string" && manifest.author.name.trim(), "plugin author name is required");
check(manifest.minClientVersions?.cursor === "never", "plugin is Grok Bot only (minClientVersions.cursor = never)");
check(JSON.stringify(manifest.minClientVersions) === JSON.stringify(entry.minClientVersions), "marketplace and plugin minClientVersions must match");
for (const field of ["homepage", "repository"]) check(new URL(manifest[field]).protocol === "https:", `${field} must use HTTPS`);

const logo = await requireFileInPlugin(manifest.logo, "logo");
check(logo.metadata.isFile() && /\.(svg|png)$/.test(manifest.logo), "logo must be an SVG or PNG file");
const skills = await requireFileInPlugin(manifest.skills, "skills");
check(skills.metadata.isDirectory(), "skills must be a directory");
const mcpFile = await requireFileInPlugin(manifest.mcpServers, "mcpServers");
check(mcpFile.metadata.isFile() && path.basename(manifest.mcpServers) === "mcp.json", "mcpServers must point at mcp.json");
await requireFileInPlugin("README.md", "README");

// Hosted Inline MCP server.
const mcp = await readJson(mcpFile.absolutePath);
const server = mcp.mcpServers?.inline;
check(Object.keys(mcp.mcpServers ?? {}).length === 1, "plugin must define only the inline MCP server");
check(server?.type === "http", "Inline MCP server must use HTTP");
check(server?.url === "https://mcp.inline.chat/mcp/v2", "Inline MCP server URL is incorrect");
check(server?.placement === "server", "Inline MCP must use the hosted path; Inline OAuth rejects grokbot:// callbacks");
check(!("auth" in server) && !("headers" in server), "Inline MCP uses dynamic client registration, not static credentials");

// Skills: each folder has SKILL.md whose name matches the folder.
for (const dirent of await readdir(skills.absolutePath, { withFileTypes: true })) {
  if (!dirent.isDirectory()) continue;
  const file = path.join(skills.absolutePath, dirent.name, "SKILL.md");
  const fields = frontmatter(await readFile(file, "utf8"), `skills/${dirent.name}/SKILL.md`);
  check(fields.name === dirent.name, `skills/${dirent.name}: name must match the folder`);
  check(SKILL_NAME.test(fields.name) && fields.name.length <= 64, `skills/${dirent.name}: invalid name`);
  check(fields.description && fields.description.length <= 1024, `skills/${dirent.name}: description is required (max 1024 chars)`);
}
await requireFileInPlugin("skills/inline-grok-bot/SKILL.md", "Grok Bot skill");

// The bundled inline skill mirrors the canonical skill byte for byte.
const canonicalFiles = await collectFiles(canonicalSkillRoot);
const bundledFiles = await collectFiles(bundledSkillRoot);
check(JSON.stringify(canonicalFiles) === JSON.stringify(bundledFiles), "plugins/grok-bot/skills/inline must contain the same files as skills/inline");
for (const relativePath of canonicalFiles) {
  const [canonical, bundled] = await Promise.all([
    readFile(path.join(canonicalSkillRoot, relativePath)),
    readFile(path.join(bundledSkillRoot, relativePath)),
  ]);
  check(canonical.equals(bundled), `plugins/grok-bot/skills/inline/${relativePath} differs from skills/inline/${relativePath}`);
}

console.log("Grok Bot plugin is valid and the Inline skill mirror is current.");
