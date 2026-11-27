"use strict";

// CÓPIA LOCAL do Khala: o que sobrevive quando a API ou o OpenSearch cai.
//
// Sem isto, o Khala sumia calado: o digest do início de sessão não vinha e a destilação do
// fim de sessão se perdia — a única cópia dela era a requisição que falhou. Aqui ficam duas
// coisas por projeto, em `~/.khala/<projectId>/`:
//
//   digest.json → a última cópia do digest (com a data), para mostrar algo quando a API cai;
//   queue.json  → a FILA de reenvio dos ingests que falharam por rede/5xx, em ordem.
//
// Regras:
//   · dir 0700, arquivos 0600 — é memória de engenharia, não é para outro usuário ler;
//   · NUNCA guarda segredo: a API key e a URL não entram no arquivo (o reenvio usa as da hora);
//   · arquivo corrompido não derruba nada: vira "vazio", e a fila ruim é posta de lado
//     (`queue.json.corrupt-<ts>`) em vez de apagada, para não destruir o que dá para salvar;
//   · escrita atômica (tmp + rename): um processo morto no meio não deixa JSON pela metade.
//
// Só módulos nativos (o diretório hooks/ não tem node_modules).

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const DIGEST_FILE = "digest.json";
const QUEUE_FILE = "queue.json";
const DAY_MS = 24 * 60 * 60 * 1000;
// Teto da fila: servidor fora por semanas não pode encher o disco. Descarta o mais antigo.
const MAX_QUEUE_ENTRIES = 200;
// Campos que nunca vão para o disco, mesmo que alguém os passe no payload.
const SECRET_KEYS = ["apiKey", "url", "authorization", "headers"];

/** Diretório padrão: `~/.khala`. */
function defaultBaseDir() {
    return path.join(os.homedir(), ".khala");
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
 * @returns {Promise<Set<number>>} os índices aceitos
 */
async function sendInOrder(queue, send, owner) {
    const sentAt = new Set();
    for (const [index, entry] of queue.entries()) {
        if (!ownedBy(entry, owner)) continue;
        let accepted = false;
        try {
            accepted = (await send(entry && entry.payload)) === true;
        } catch {
            accepted = false;
        }
        if (!accepted) break;
        sentAt.add(index);
    }
    return sentAt;
}

/**
 * Cria o store. `baseDir` e `now` são injetáveis (os testes não escrevem no `~/.khala` real).
 * @param {object} [options]
 * @param {string} [options.baseDir]
 * @param {Function} [options.now] - () => number (ms)
 * @returns {object} a API do store
 */
function createLocalStore({ baseDir = defaultBaseDir(), now = () => Date.now() } = {}) {
    /** Diretório do projeto (criado com 0700), ou null para projectId inválido. */
    function projectDir(projectId, { create = false } = {}) {
        const name = safeProjectDir(projectId);
        if (!name) return null;
        const dir = path.join(baseDir, name);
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
            const queue = readQueue(dir);
            const next = [...queue, { enqueuedAt: new Date(now()).toISOString(), owner, payload: withoutSecrets(payload) }];
            writeJson(path.join(dir, QUEUE_FILE), next.slice(-MAX_QUEUE_ENTRIES));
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
        if (!dir) return { sent: 0, remaining: 0 };
        let queue;
        try {
            queue = readQueue(dir);
        } catch {
            return { sent: 0, remaining: 0 };
        }
        const sentAt = await sendInOrder(queue, send, owner);
        if (sentAt.size === 0) return { sent: 0, remaining: queue.length };
        try {
            // Relê antes de gravar: outro processo pode ter enfileirado (no fim) durante o envio.
            const rest = readQueue(dir).filter((_, index) => !sentAt.has(index));
            if (rest.length === 0) fs.rmSync(path.join(dir, QUEUE_FILE), { force: true });
            else writeJson(path.join(dir, QUEUE_FILE), rest);
            return { sent: sentAt.size, remaining: rest.length };
        } catch {
            return { sent: sentAt.size, remaining: queue.length - sentAt.size };
        }
    }

    return { saveDigest, loadDigest, clearDigest, enqueueIngest, drainQueue, queueSize, baseDir };
}

// Instância padrão (`~/.khala`), para quem só quer usar.
const defaultStore = createLocalStore();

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
