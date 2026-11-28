"use strict";

// CÓPIA LOCAL do Khala: o que sobrevive quando a API ou o OpenSearch cai.
//
// Sem isto, o Khala sumia calado: o digest do início de sessão não vinha e a destilação do
// fim de sessão se perdia — a única cópia dela era a requisição que falhou. Aqui ficam duas
// coisas por projeto, em `~/.khala/projects/<projectId>/` (a separate subdirectory, so a project
// named `bar`, `tmp` or `credentials` never lands on the plugin's own files):
//
//   digest.json → a última cópia do digest (com a data), para mostrar algo quando a API cai;
//   queue.json  → a FILA de reenvio dos ingests que falharam por rede/5xx, em ordem.
//
// Regras:
//   · dir 0700, arquivos 0600 — é memória de engenharia, não é para outro usuário ler;
//   · NUNCA guarda segredo: a API key e a URL não entram no arquivo (o reenvio usa as da hora);
//   · arquivo corrompido não derruba nada: vira "vazio", e a fila ruim é posta de lado
//     (`queue.json.corrupt-<ts>`) em vez de apagada, para não destruir o que dá para salvar;
//   · escrita atômica (tmp + rename): um processo morto no meio não deixa JSON pela metade;
//   · hooks run concurrently (two sessions ending together): every read-modify-write of the queue
//     runs under a per-project lock, and only one process drains a queue at a time — an entry is
//     never lost nor sent twice. Sent entries are removed by id, not by position.
//
// Só módulos nativos (o diretório hooks/ não tem node_modules).

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { tryLock, unlock, touch, withLock } = require("./file-lock");

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const DIGEST_FILE = "digest.json";
const QUEUE_FILE = "queue.json";
const DAY_MS = 24 * 60 * 60 * 1000;
// Teto da fila: servidor fora por semanas não pode encher o disco. Descarta o mais antigo.
const MAX_QUEUE_ENTRIES = 200;
// The write lock guards a few milliseconds of read-modify-write: wait up to LOCK_WAIT_MS for it,
// and treat one older than LOCK_STALE_MS as left behind by a dead process.
const WRITE_LOCK = "queue.lock";
// The drain lock is held while sending (each POST may take up to its own timeout). A second
// process does not wait for it: it skips the drain and leaves the queue to the first one.
const DRAIN_LOCK = "drain.lock";
const DRAIN_STALE_MS = 10 * 60 * 1000;
// Names the plugin itself uses under ~/.khala: a legacy project dir with one of these names is
// never migrated (it is not a project).
const RESERVED_NAMES = new Set(["bar", "tmp", "projects", "credentials"]);
// Campos que nunca vão para o disco, mesmo que alguém os passe no payload.
const SECRET_KEYS = ["apiKey", "url", "authorization", "headers"];

/** Default directory that holds one folder per project: `~/.khala/projects`. */
function defaultBaseDir() {
    return path.join(os.homedir(), ".khala", "projects");
}

/** Where project folders lived before 0.6.0: directly under `~/.khala`. */
function defaultLegacyDir() {
    return path.join(os.homedir(), ".khala");
}

/** A stable id for a queue entry: its own `id`, or a hash of its content (entries before 0.6.0). */
function entryId(entry) {
    if (entry && typeof entry.id === "string" && entry.id) return entry.id;
    return crypto.createHash("sha256").update(JSON.stringify(entry === undefined ? null : entry)).digest("hex");
}

/**
 * Nome de diretório seguro para o projectId: só `[A-Za-z0-9._-]`, e nunca `.`/`..`.
 * Retorna "" quando não sobra nome utilizável.
 * @param {string} projectId
 * @returns {string}
 */
function safeProjectDir(projectId) {
    const cleaned = String(projectId || "").replace(/[^A-Za-z0-9._-]/g, "_");
    if (!cleaned || /^\.+$/.test(cleaned)) return "";
    return cleaned;
}

/**
 * Impressão da conta dona de uma cópia: `sha256(url + "\n" + apiKey)`, em hex. Nunca a chave.
 * A cópia e a fila são por projeto; sem a impressão, trocar de conta (outro tenant com o mesmo
 * nome de projeto) mostraria o digest do tenant anterior, e a fila gravaria no tenant errado.
 * @param {{ url: string, apiKey: string }} auth
 * @returns {string}
 */
function ownerOf({ url, apiKey }) {
    const base = String(url || "").replace(/\/+$/, "");
    return crypto.createHash("sha256").update(`${base}\n${apiKey || ""}`).digest("hex");
}

/**
 * A entrada (ou cópia) é desta conta? Igualdade estrita, nos dois sentidos: quem não informa
 * `owner` só vê o que também foi gravado sem `owner` — nunca o de uma conta (fail-closed).
 */
function ownedBy(record, owner) {
    return Boolean(record) && record.owner === owner;
}

/**
 * Envia, em ordem, as entradas da conta `owner`; para no primeiro erro.
 * @param {Array<object>} queue
 * @param {Function} send - async (payload) => boolean
 * @param {(string|undefined)} owner
 * @returns {Promise<Set<string>>} the ids of the accepted entries
 */
async function sendInOrder(queue, send, owner, onEach = () => undefined) {
    const sent = new Set();
    for (const entry of queue) {
        if (!ownedBy(entry, owner)) continue;
        onEach();
        let accepted = false;
        try {
            accepted = (await send(entry && entry.payload)) === true;
        } catch {
            accepted = false;
        }
        if (!accepted) break;
        sent.add(entryId(entry));
    }
    return sent;
}

/**
 * Cria o store. `baseDir` e `now` são injetáveis (os testes não escrevem no `~/.khala` real).
 * @param {object} [options]
 * @param {string} [options.baseDir] - the folder that holds one folder per project
 * @param {(string|null)} [options.legacyDir] - where project folders lived before 0.6.0; one found
 *   there is moved into `baseDir` on first use. `null` turns the migration off.
 * @param {Function} [options.now] - () => number (ms)
 * @returns {object} a API do store
 */
function createLocalStore({ baseDir = defaultBaseDir(), legacyDir = null, now = () => Date.now() } = {}) {
    /** Moves a project folder written before 0.6.0 (`~/.khala/<name>`) into `baseDir`, once. */
    function migrateLegacy(name, dir) {
        if (!legacyDir || RESERVED_NAMES.has(name) || fs.existsSync(dir)) return;
        const old = path.join(legacyDir, name);
        try {
            if (!fs.existsSync(path.join(old, DIGEST_FILE)) && !fs.existsSync(path.join(old, QUEUE_FILE))) return;
            fs.mkdirSync(baseDir, { recursive: true, mode: DIR_MODE });
            fs.renameSync(old, dir);
        } catch {
            // the old copy stays where it was; the store starts empty
        }
    }

    /** Diretório do projeto (criado com 0700), ou null para projectId inválido. */
    function projectDir(projectId, { create = false } = {}) {
        const name = safeProjectDir(projectId);
        if (!name) return null;
        const dir = path.join(baseDir, name);
        migrateLegacy(name, dir);
        if (create) {
            fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
            // mkdir respeita o umask; o chmod garante o 0700 mesmo num dir que já existia.
            fs.chmodSync(dir, DIR_MODE);
        }
        return dir;
    }

    /** Escrita atômica com 0600. */
    function writeJson(file, value) {
        const tmp = `${file}.${process.pid}.${now()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(value), { encoding: "utf8", mode: FILE_MODE });
        fs.chmodSync(tmp, FILE_MODE);
        fs.renameSync(tmp, file);
    }

    /** Lê JSON; `{ value }` quando deu, `{ missing }` sem arquivo, `{ corrupt }` ilegível. */
    function readJson(file) {
        let text;
        try {
            text = fs.readFileSync(file, "utf8");
        } catch {
            return { missing: true };
        }
        try {
            return { value: JSON.parse(text) };
        } catch {
            return { corrupt: true };
        }
    }

    /**
     * Guarda a última cópia do digest do projeto, com a data.
     * @param {string} projectId
     * @param {Array<object>} observations
     * @param {{ owner?: string }} [options] - impressão da conta (`ownerOf`)
     * @returns {boolean} true quando gravou
     */
    function saveDigest(projectId, observations, { owner } = {}) {
        try {
            const dir = projectDir(projectId, { create: true });
            if (!dir) return false;
            const list = Array.isArray(observations) ? observations : [];
            writeJson(path.join(dir, DIGEST_FILE), { savedAt: new Date(now()).toISOString(), owner, observations: list });
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Lê a cópia do digest se ela tiver no máximo `maxAgeDays`. Velha, ausente ou corrompida → null.
     * @param {string} projectId
     * @param {object} [options]
     * @param {number} [options.maxAgeDays=7]
     * @param {string} [options.owner] - só devolve a cópia gravada por esta conta
     * @returns {({ savedAt: string, ageMs: number, observations: Array<object> }|null)}
     */
    function loadDigest(projectId, { maxAgeDays = 7, owner } = {}) {
        try {
            const dir = projectDir(projectId);
            if (!dir) return null;
            const { value } = readJson(path.join(dir, DIGEST_FILE));
            if (!value || !Array.isArray(value.observations) || !ownedBy(value, owner)) return null;
            const savedMs = Date.parse(value.savedAt);
            if (!Number.isFinite(savedMs)) return null;
            const ageMs = now() - savedMs;
            if (ageMs > maxAgeDays * DAY_MS) return null;
            return { savedAt: value.savedAt, ageMs, observations: value.observations };
        } catch {
            return null;
        }
    }

    /**
     * Apaga a cópia do digest (chave revogada: quem perdeu o acesso não continua lendo).
     * With an `owner`, only that account's copy goes: a key refused by one server (e.g. a
     * local-stack key sent to the production default) must not wipe another account's copy.
     * @param {string} projectId
     * @param {{ owner?: string }} [opts]
     * @returns {boolean} true quando não sobrou cópia desta conta
     */
    function clearDigest(projectId, { owner } = {}) {
        try {
            const dir = projectDir(projectId);
            if (!dir) return false;
            const file = path.join(dir, DIGEST_FILE);
            if (owner !== undefined) {
                const { value } = readJson(file);
                if (value && !ownedBy(value, owner)) return true;
            }
            fs.rmSync(file, { force: true });
            return true;
        } catch {
            return false;
        }
    }

    /** A fila do projeto; a corrompida é posta de lado e vira vazia. */
    function readQueue(dir) {
        const file = path.join(dir, QUEUE_FILE);
        const result = readJson(file);
        if (result.corrupt || (result.value !== undefined && !Array.isArray(result.value))) {
            try {
                fs.renameSync(file, `${file}.corrupt-${now()}`);
            } catch {
                // não deu para mover: a próxima escrita sobrescreve
            }
            return [];
        }
        return result.value || [];
    }

    /** Payload sem nenhum campo de segredo (cópia rasa — não muta o original). */
    function withoutSecrets(payload) {
        const clean = { ...(payload || {}) };
        for (const key of SECRET_KEYS) delete clean[key];
        return clean;
    }

    /**
     * Põe um ingest no fim da fila do projeto.
     * @param {string} projectId
     * @param {object} payload - `{ projectId, observations, sessionId }` (segredos são descartados)
     * @param {{ owner?: string }} [options] - impressão da conta (`ownerOf`)
     * @returns {boolean} true quando enfileirou
     */
    function enqueueIngest(projectId, payload, { owner } = {}) {
        try {
            const dir = projectDir(projectId, { create: true });
            if (!dir) return false;
            const entry = { id: crypto.randomUUID(), enqueuedAt: new Date(now()).toISOString(), owner, payload: withoutSecrets(payload) };
            withLock(path.join(dir, WRITE_LOCK), () => {
                const next = [...readQueue(dir), entry];
                writeJson(path.join(dir, QUEUE_FILE), next.slice(-MAX_QUEUE_ENTRIES));
            });
            return true;
        } catch {
            return false;
        }
    }

    /** Quantos ingests esperam reenvio. */
    function queueSize(projectId) {
        try {
            const dir = projectDir(projectId);
            return dir ? readQueue(dir).length : 0;
        } catch {
            return 0;
        }
    }

    /**
     * Reenvia a fila EM ORDEM. Com `owner`, só as entradas desta conta (as outras ficam, na
     * mesma ordem, para a conta delas). Remove só o que foi aceito e PARA no primeiro erro.
     * @param {string} projectId
     * @param {Function} send - async (payload) => boolean (true = aceito)
     * @param {{ owner?: string }} [options]
     * @returns {Promise<{ sent: number, remaining: number }>}
     */
    async function drainQueue(projectId, send, { owner } = {}) {
        const dir = projectDir(projectId);
        if (!dir || !fs.existsSync(dir)) return { sent: 0, remaining: 0 };
        const drainLock = path.join(dir, DRAIN_LOCK);
        let queue;
        try {
            // Another process is already draining this queue: leave it to that one.
            if (!tryLock(drainLock, DRAIN_STALE_MS)) return { sent: 0, remaining: readQueue(dir).length };
        } catch {
            return { sent: 0, remaining: 0 };
        }
        try {
            queue = readQueue(dir);
            // Each send renews the drain lock: a long drain never looks abandoned to another process.
            const sent = await sendInOrder(queue, send, owner, () => touch(drainLock));
            if (sent.size === 0) return { sent: 0, remaining: queue.length };
            return removeSent(dir, sent, queue.length);
        } catch {
            return { sent: 0, remaining: queue ? queue.length : 0 };
        } finally {
            unlock(drainLock);
        }
    }

    /**
     * Removes the sent entries by id, re-reading the queue under the write lock: another process
     * may have enqueued (at the end) while this one was sending.
     */
    function removeSent(dir, sent, sizeBefore) {
        try {
            return withLock(path.join(dir, WRITE_LOCK), () => {
                const rest = readQueue(dir).filter((entry) => !sent.has(entryId(entry)));
                if (rest.length === 0) fs.rmSync(path.join(dir, QUEUE_FILE), { force: true });
                else writeJson(path.join(dir, QUEUE_FILE), rest);
                return { sent: sent.size, remaining: rest.length };
            });
        } catch {
            return { sent: sent.size, remaining: sizeBefore - sent.size };
        }
    }

    return { saveDigest, loadDigest, clearDigest, enqueueIngest, drainQueue, queueSize, baseDir };
}

// Default instance (`~/.khala/projects`, migrating folders left in `~/.khala` by older versions).
const defaultStore = createLocalStore({ legacyDir: defaultLegacyDir() });

module.exports = {
    createLocalStore,
    safeProjectDir,
    saveDigest: (...args) => defaultStore.saveDigest(...args),
    loadDigest: (...args) => defaultStore.loadDigest(...args),
    clearDigest: (...args) => defaultStore.clearDigest(...args),
    ownerOf,
    enqueueIngest: (...args) => defaultStore.enqueueIngest(...args),
    drainQueue: (...args) => defaultStore.drainQueue(...args),
    queueSize: (...args) => defaultStore.queueSize(...args),
    MAX_QUEUE_ENTRIES,
};
