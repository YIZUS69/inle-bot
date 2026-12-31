// -*- coding: utf-8 -*-
/**
 * Servidor de WhatsApp 24/7 para Diagnóstico Citopatológico INLE, C.A.
 * Utiliza @whiskeysockets/baileys (Ilimitado y 100% Gratis)
 * Dra. Aramís Romero - Maturín, Monagas
 */

const express = require('express');
const pino = require('pino');
const QRCode = require('qrcode');
const qrcodeTerminal = require('qrcode-terminal');
const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const cron = require('node-cron');
const { Pool } = require('pg');

// @whiskeysockets/baileys v7+ es ESM puro; se carga de forma asíncrona con import()
let baileysModPromise = null;
async function getBaileys() {
    if (!baileysModPromise) {
        baileysModPromise = import('@whiskeysockets/baileys');
    }
    return baileysModPromise;
}

// Cargar variables desde .env local si existe (sin dependencias externas)
for (const envPath of [path.join(__dirname, '.env'), path.join(__dirname, '..', '.env')]) {
    if (fs.existsSync(envPath)) {
        try {
            const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line || line.startsWith('#') || !line.includes('=')) continue;
                const idx = line.indexOf('=');
                const k = line.slice(0, idx).trim();
                const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
                if (k && !(k in process.env)) process.env[k] = v;
            }
        } catch (e) {}
    }
}

const app = express();
const PORT = process.env.PORT || 3000;
const API_TOKEN = (process.env.WHATSAPP_API_TOKEN || '').trim();
const TORK_PANEL_URL = (process.env.TORK_PANEL_URL || 'https://siap-backend-jr0l.onrender.com/whatsapp').trim();

function hasValidApiAuth(req) {
    if (!API_TOKEN) return false;
    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const headerToken = (req.headers['x-api-token'] || '').toString().trim();
    const provided = bearer || headerToken;
    if (!provided) return false;
    const expectedBuf = Buffer.from(API_TOKEN);
    const providedBuf = Buffer.from(provided);
    return providedBuf.length === expectedBuf.length && crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function requireApiAuth(req, res, next) {
    if (!API_TOKEN) {
        return res.status(503).json({ ok: false, error: 'WHATSAPP_API_TOKEN no configurado en el servidor.' });
    }
    if (!hasValidApiAuth(req)) {
        return res.status(401).json({ ok: false, error: 'No autorizado. Token inválido o faltante.' });
    }
    next();
}

// Configuración de PostgreSQL (Supabase) para persistencia permanente de sesión
const DB_URL = (process.env.DATABASE_URL || "").trim();
let pool = null;
if (DB_URL) {
    try {
        pool = new Pool({
            connectionString: DB_URL,
            ssl: { rejectUnauthorized: false }
        });
        pool.on('error', (err) => {
            console.error('[PostgreSQL Pool Error]:', err.message || err);
        });
        console.log('[PostgreSQL] Conexión configurada con Supabase.');
    } catch (err) {
        console.error('[PostgreSQL Error]:', err.message);
    }
}

// Prevención de caídas por errores no controlados o desconexiones de socket
process.on('uncaughtException', (err) => {
    console.error('[UNCAUGHT EXCEPTION PREVENIDA]:', err.message || err);
});
process.on('unhandledRejection', (reason) => {
    console.error('[UNHANDLED REJECTION PREVENIDA]:', reason);
});

// Normalizar barras dobles que envía el proxy reverso de nginx (ej. //api/... -> /api/...)
app.use((req, res, next) => {
    req.url = req.url.replace(/\/+/g, '/');
    next();
});

// Bloquear payloads sin autenticación antes de asignar buffers de 50 MB en memoria
app.use((req, res, next) => {
    if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
        if (!API_TOKEN) {
            return res.status(503).json({ ok: false, error: 'WHATSAPP_API_TOKEN no configurado en el servidor.' });
        }
        if (!hasValidApiAuth(req)) {
            return res.status(401).json({ ok: false, error: 'No autorizado. Token inválido o faltante.' });
        }
    }
    next();
});

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

let sock = null;
let lastQR = null;
let connectionStatus = 'desconectado'; // 'desconectado', 'esperando_qr', 'conectado'
let connectedPhone = '';
let waNormalizedHelper = null;
let isConnectingWA = false;
let isClosingBot = false;

// Cache de mensajes enviados para responder solicitudes retry-receipt de Signal/Baileys
const sentMessagesCache = new Map();
// Ventana corta para evitar que un envío automático de API/SIAP sea confundido con respuesta manual humana
const recentApiSendTimestamps = new Map();
function markRecentApiSend(jid) {
    try {
        if (!jid) return;
        const clean = String(jid).split('@')[0].split(':')[0].replace(/\D/g, '') || String(jid);
        recentApiSendTimestamps.set(clean, Date.now());
        if (recentApiSendTimestamps.size > 300) {
            const firstKey = recentApiSendTimestamps.keys().next().value;
            if (firstKey) recentApiSendTimestamps.delete(firstKey);
        }
    } catch (e) {}
}
function isRecentApiSend(jid) {
    if (!jid) return false;
    const clean = String(jid).split('@')[0].split(':')[0].replace(/\D/g, '') || String(jid);
    const ts = recentApiSendTimestamps.get(clean);
    return !!(ts && (Date.now() - ts) < 15000);
}
function storeSentMessage(msgObj) {
    try {
        const id = msgObj?.key?.id;
        if (!id || !msgObj?.message) return;
        sentMessagesCache.set(id, msgObj.message);
        if (sentMessagesCache.size > 500) {
            const firstKey = sentMessagesCache.keys().next().value;
            if (firstKey) sentMessagesCache.delete(firstKey);
        }
    } catch (e) {}
}

// Registro en memoria de los últimos eventos y envíos (sin exponer teléfonos completos)
const waDeliveryLogs = [];
function maskPhone(tel) {
    const d = String(tel || '').replace(/\D/g, '');
    return d.length > 4 ? `***${d.slice(-4)}` : (d || 'n/a');
}
function addWaLog(event, detail) {
    waDeliveryLogs.push({
        time: new Date().toISOString(),
        event,
        ...detail,
    });
    if (waDeliveryLogs.length > 60) {
        waDeliveryLogs.shift();
    }
}

// Captions para los 3 estados oficiales de WhatsApp
const CAPTIONS = {
    "01_TASA_BCV_HOY.png": "Tasa Oficial B.C.V. del día. Aceptamos Pago Móvil, Transferencias, Punto de Venta y Efectivo. Diagnóstico Citopatológico INLE, C.A.",
    "02_SEDE_Y_RECEPCION_OFICIAL.png": "Sede INLE: Av. Bicentenario, Edif. Multicentro Profesional, Piso Mezzanina Local 03. Horario corrido Lun a Vie 8:30 AM – 5:00 PM | Sáb 9:00 AM – 1:00 PM.",
    "03_SERVICIOS_ESPECIALIZADOS.png": "Estamos a su servicio: Citomorfológico, Bloques celulares, Tipificación VPH, Inmunohistoquímica, Citologías y Biopsias. Tel: (0426) 960.18.58."
};

const DEFAULT_ESTADOS_RECIPIENTS = (process.env.ESTADOS_DESTINATARIOS || '04249175106').trim();
const SEND_ESTADOS_TO_SELF = (process.env.ESTADOS_ENVIAR_SELF || 'true').trim().toLowerCase() !== 'false';

// ==============================================================================
// GESTOR DE CONTACTOS (Requerido para publicar estados en WhatsApp multi-dispositivo)
// ==============================================================================
const contactsPath = path.join(__dirname, 'contactos_guardados.json');
let knownContacts = new Set();
try {
    if (fs.existsSync(contactsPath)) {
        const arr = JSON.parse(fs.readFileSync(contactsPath, 'utf8'));
        if (Array.isArray(arr)) knownContacts = new Set(arr);
    }
} catch (e) {
    console.error('[Aviso contactos]:', e.message);
}

function normalizeAnyJid(jid) {
    if (!jid || typeof jid !== 'string') return '';
    if (typeof waNormalizedHelper === 'function') {
        try {
            return waNormalizedHelper(jid) || jid;
        } catch (e) {}
    }
    const atIdx = jid.indexOf('@');
    if (atIdx === -1) return `${jid}@s.whatsapp.net`;
    const userPart = jid.slice(0, atIdx).split(':')[0];
    const domainPart = jid.slice(atIdx + 1);
    return `${userPart}@${domainPart}`;
}

let contactsFlushTimer = null;
function scheduleContactsFlush() {
    if (contactsFlushTimer) return;
    contactsFlushTimer = setTimeout(() => {
        contactsFlushTimer = null;
        const payload = JSON.stringify(Array.from(knownContacts), null, 2);
        fs.promises.writeFile(contactsPath, payload, 'utf8').catch(() => {});
    }, 1500);
}

function guardarContacto(jid) {
    if (!jid || jid.includes('@g.us') || jid.includes('broadcast')) return;
    const cleanJid = normalizeAnyJid(jid);
    if (!cleanJid.endsWith('@s.whatsapp.net')) return;
    if (!knownContacts.has(cleanJid)) {
        knownContacts.add(cleanJid);
        scheduleContactsFlush();
    }
}

// ==============================================================================
// GESTOR DE PAUSAS DEL BOT (Atención Humana / Handoff a la Dra. Aramís o Recepción)
// Cuando un paciente solicita atención humana, el bot se silencia por 24 horas
// para que el personal pueda conversar libremente sin interrupciones automáticas.
// ==============================================================================
const pausasPath = path.join(__dirname, 'pausas_bot.json');
let pausasBot = {};
const esperandoDatosConsulta = new Set();

function cargarPausas() {
    try {
        if (fs.existsSync(pausasPath)) {
            pausasBot = JSON.parse(fs.readFileSync(pausasPath, 'utf8')) || {};
            // Limpiar pausas vencidas
            const now = Date.now();
            let modificado = false;
            for (const [tel, expira] of Object.entries(pausasBot)) {
                if (now > expira) {
                    delete pausasBot[tel];
                    modificado = true;
                }
            }
            if (modificado) guardarPausas();
        }
    } catch (e) {
        console.error('[Aviso pausas bot]:', e.message);
        pausasBot = {};
    }
}

function guardarPausas() {
    try {
        fs.writeFileSync(pausasPath, JSON.stringify(pausasBot, null, 2), 'utf8');
    } catch (e) {
        console.error('[Error guardando pausas_bot.json]:', e.message);
    }
}

function estaEnPausa(jid) {
    if (!jid) return false;
    const rawDigits = String(jid).split(':')[0].replace(/[^0-9]/g, '');
    const normDigits = normalizarNumeroVE(rawDigits);
    const candidates = rawDigits && normDigits && normDigits !== rawDigits ? [rawDigits, normDigits] : [rawDigits];
    const now = Date.now();
    for (const key of candidates) {
        if (!key) continue;
        const expira = pausasBot[key];
        if (!expira) continue;
        if (now > expira) {
            delete pausasBot[key];
            guardarPausas();
            deletePauseFromDB(key).catch(() => {});
            continue;
        }
        return true;
    }
    return false;
}

function obtenerMedianocheSiguienteCaracas() {
    // Caracas es UTC-4 todo el año; 00:00 del día siguiente en Caracas = 04:00 UTC del día siguiente
    const ahoraCaracasMs = Date.now() - (4 * 60 * 60 * 1000);
    const ahoraCaracas = new Date(ahoraCaracasMs);
    const y = ahoraCaracas.getUTCFullYear();
    const m = ahoraCaracas.getUTCMonth();
    const d = ahoraCaracas.getUTCDate();
    return Date.UTC(y, m, d + 1, 4, 0, 0, 0);
}

function pausarBot(jid, horas = 24) {
    if (!jid) return;
    const cleanId = jid.split(':')[0].replace(/[^0-9]/g, '');
    if (!cleanId) return;
    const expira = Date.now() + (horas * 60 * 60 * 1000);
    pausasBot[cleanId] = expira;
    guardarPausas();
    savePauseToDB(cleanId, expira).catch(() => {});
    const fechaExpira = new Date(expira).toLocaleString('es-VE', { timeZone: 'America/Caracas' });
    console.log(`🔇 [PAUSA DE BOT ACTIVADA] Paciente +${cleanId} silenciado por ${horas}h (hasta ${fechaExpira}).`);
}

function pausarHastaSiguienteDia(jid, motivo = 'Atención humana') {
    if (!jid) return;
    const cleanId = jid.split(':')[0].replace(/[^0-9]/g, '');
    if (!cleanId) return;
    const expira = obtenerMedianocheSiguienteCaracas();
    pausasBot[cleanId] = expira;
    guardarPausas();
    savePauseToDB(cleanId, expira).catch(() => {});
    const fechaExpira = new Date(expira).toLocaleString('es-VE', { timeZone: 'America/Caracas' });
    console.log(`🔇 [SILENCIO HASTA MAÑANA - ${motivo}] Paciente +${cleanId} silenciado hasta ${fechaExpira}. Solo se permitirá envío manual de PDF.`);
}

function despausarBot(jid) {
    if (!jid) return;
    const cleanId = jid.split(':')[0].replace(/[^0-9]/g, '');
    if (!cleanId) return;
    if (pausasBot[cleanId]) {
        delete pausasBot[cleanId];
        guardarPausas();
        console.log(`🔊 [PAUSA DE BOT REMOVIDA] Bot reactivado para paciente +${cleanId}.`);
    }
    deletePauseFromDB(cleanId).catch(() => {});
}

function cargarRespuestas() {
    try {
        const respPath = path.join(__dirname, 'respuestas.json');
        if (fs.existsSync(respPath)) {
            return JSON.parse(fs.readFileSync(respPath, 'utf8'));
        }
    } catch (e) {
        console.error('[Error leyendo respuestas.json]:', e.message);
    }
    return {};
}

cargarPausas();

/**
 * Llama al motor en Python (bot_motor.py) de forma asíncrona, concurrente y resistente a fallos.
 */
function consultarBotPython(texto) {
    return new Promise((resolve) => {
        let resuelto = false;

        let py = null;
        const temporizador = setTimeout(() => {
            if (!resuelto) {
                resuelto = true;
                try { if (py && !py.killed) py.kill('SIGKILL'); } catch (e) {}
                resolve("Estimado paciente, en breve un especialista de *Diagnóstico Citopatológico INLE, C.A.* se pondrá en contacto con usted.");
            }
        }, 4000);

        try {
            py = spawn('python3', [
                '-c',
                `import bot_motor, sys; sys.stdout.reconfigure(encoding='utf-8'); print(bot_motor.responder_mensaje(sys.stdin.read()))`
            ], { cwd: __dirname });

            let salida = '';
            py.stdout.on('data', (data) => {
                salida += data.toString('utf-8');
            });

            py.stderr.on('data', (err) => {
                console.error('[Error Python Bot]:', err.toString());
            });

            py.on('close', () => {
                clearTimeout(temporizador);
                if (!resuelto) {
                    resuelto = true;
                    if (salida.trim()) {
                        resolve(salida.trim());
                    } else {
                        resolve("Estimado paciente, en breve un especialista de *Diagnóstico Citopatológico INLE, C.A.* se pondrá en contacto con usted.");
                    }
                }
            });

            py.on('error', (err) => {
                clearTimeout(temporizador);
                console.error('[Error spawn python]:', err);
                if (!resuelto) {
                    resuelto = true;
                    resolve("Estimado paciente, en breve un especialista de *Diagnóstico Citopatológico INLE, C.A.* se pondrá en contacto con usted.");
                }
            });

            py.stdin.write(texto || "");
            py.stdin.end();

        } catch (e) {
            clearTimeout(temporizador);
            console.error('[Excepción consultarBotPython]:', e);
            if (!resuelto) {
                resuelto = true;
                resolve("Estimado paciente, en breve un especialista de *Diagnóstico Citopatológico INLE, C.A.* se pondrá en contacto con usted.");
            }
        }
    });
}

// ==============================================================================
// PERSISTENCIA DE SESIÓN EN SUPABASE (Evita tener que reescanear el QR en Render)
// ==============================================================================
let sessionKeyCol = 'key'; // Detectado automáticamente ('key' o 'id') según esquema real en Supabase
let sessionSyncRunning = false;
let sessionSyncPending = false;
let sessionCleanupRunning = false;
const syncedFileHashes = new Map();
const SESSION_SECRET_RETENTION_DAYS = Math.max(3, parseInt(process.env.WA_SECRET_RETENTION_DAYS || '14', 10) || 14);
const SESSION_MIN_VALID_UNIX_S = 1700000000; // Nov 2023: evita purgas accidentales si el reloj está desajustado

function sha1Hex(rawStr) {
    return crypto.createHash('sha1').update(String(rawStr || ''), 'utf8').digest('hex');
}

function isExpiredMessageSecretContent(fileName, rawData, nowSec = Math.floor(Date.now() / 1000), retentionDays = SESSION_SECRET_RETENTION_DAYS) {
    if (!fileName || !fileName.startsWith('message-secret-') || !fileName.endsWith('.json')) {
        return false;
    }
    if (!Number.isFinite(nowSec) || nowSec < SESSION_MIN_VALID_UNIX_S) {
        return false;
    }
    let obj;
    try {
        obj = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
    } catch (e) {
        return false;
    }
    if (!obj || typeof obj !== 'object') {
        return false;
    }
    if (typeof obj.expiresAtS === 'number' && Number.isFinite(obj.expiresAtS) && obj.expiresAtS > 0) {
        // Gracia de 1 hora tras expiración (ej. estados a las 24h o mensajes temporales)
        if (obj.expiresAtS < (nowSec - 3600)) {
            return true;
        }
    }
    const ts = obj.timestampS;
    if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
        if (fileName.startsWith('message-secret-status@broadcast') && ts < (nowSec - 48 * 3600)) {
            return true;
        }
        if (ts < (nowSec - retentionDays * 86400)) {
            return true;
        }
    }
    return false;
}

async function deleteSessionKeysBatch(keys) {
    if (!pool || !Array.isArray(keys) || keys.length === 0) return 0;
    let totalDeleted = 0;
    for (let i = 0; i < keys.length; i += 500) {
        const chunk = keys.slice(i, i + 500);
        const delRes = await pool.query(
            `DELETE FROM whatsapp_session WHERE "${sessionKeyCol}" = ANY($1::text[])`,
            [chunk]
        );
        totalDeleted += Number(delRes.rowCount || 0);
    }
    return totalDeleted;
}

async function initSessionTable() {
    if (!pool) return;
    try {
        const colsRes = await pool.query(`
            SELECT column_name
            FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'whatsapp_session';
        `);
        const cols = (colsRes.rows || []).map(r => r.column_name);
        if (cols.length === 0) {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS whatsapp_session (
                    key TEXT PRIMARY KEY,
                    data TEXT NOT NULL,
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                );
            `);
            sessionKeyCol = 'key';
        } else if (cols.includes('key')) {
            sessionKeyCol = 'key';
        } else if (cols.includes('id')) {
            sessionKeyCol = 'id';
        } else {
            await pool.query('ALTER TABLE whatsapp_session ADD COLUMN IF NOT EXISTS key TEXT UNIQUE;');
            sessionKeyCol = 'key';
        }
        await pool.query(`
            CREATE TABLE IF NOT EXISTS whatsapp_pausas (
                tel TEXT PRIMARY KEY,
                expires_at BIGINT NOT NULL,
                updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await pool.query('DELETE FROM whatsapp_pausas WHERE expires_at < $1', [Date.now()]);
        const pRes = await pool.query('SELECT tel, expires_at FROM whatsapp_pausas WHERE expires_at >= $1', [Date.now()]);
        for (const row of (pRes.rows || [])) {
            const exp = Number(row.expires_at);
            if (row.tel && Number.isFinite(exp)) {
                pausasBot[row.tel] = Math.max(Number(pausasBot[row.tel] || 0), exp);
            }
        }
        guardarPausas();
        console.log(`[Supabase Auth] Tabla whatsapp_session verificada en Supabase (columna='${sessionKeyCol}').`);
    } catch (e) {
        console.error('[Error initSessionTable]:', e.message);
        addWaLog('db_init_error', { error: e.message });
    }
}

async function savePauseToDB(cleanId, expiresAt) {
    if (!pool || !cleanId) return;
    try {
        await pool.query(`
            INSERT INTO whatsapp_pausas (tel, expires_at, updated_at)
            VALUES ($1, $2, NOW())
            ON CONFLICT (tel) DO UPDATE SET expires_at = EXCLUDED.expires_at, updated_at = NOW();
        `, [cleanId, Math.trunc(expiresAt)]);
    } catch (e) {
        console.error('[Error savePauseToDB]:', e.message);
    }
}

async function deletePauseFromDB(cleanId) {
    if (!pool || !cleanId) return;
    try {
        await pool.query('DELETE FROM whatsapp_pausas WHERE tel = $1', [cleanId]);
    } catch (e) {
        console.error('[Error deletePauseFromDB]:', e.message);
    }
}

async function clearSessionFromDB() {
    syncedFileHashes.clear();
    if (!pool) return;
    try {
        await pool.query('DELETE FROM whatsapp_session');
        console.log('[OK] Sesión eliminada de Supabase.');
    } catch (e) {
        console.error('[Error clearSessionFromDB]:', e.message);
    }
}

async function restoreSessionFromDB(authDir) {
    syncedFileHashes.clear();
    if (!pool) return;
    try {
        if (!fs.existsSync(authDir)) {
            fs.mkdirSync(authDir, { recursive: true });
        }
        const res = await pool.query(`SELECT "${sessionKeyCol}" AS k, data FROM whatsapp_session`);
        if (res.rows && res.rows.length > 0) {
            const nowSec = Math.floor(Date.now() / 1000);
            const expiredKeys = [];
            let restoredCount = 0;
            console.log(`[Supabase Auth] 📥 Verificando ${res.rows.length} archivos de sesión en Supabase...`);
            for (const row of res.rows) {
                const rawKey = String(row.k || '');
                const safeName = path.basename(rawKey);
                if (!safeName) continue;
                const rawData = typeof row.data === 'string' ? row.data : String(row.data ?? '');
                if (isExpiredMessageSecretContent(safeName, rawData, nowSec)) {
                    expiredKeys.push(rawKey);
                    continue;
                }
                const filePath = path.join(authDir, safeName);
                fs.writeFileSync(filePath, rawData, 'utf-8');
                syncedFileHashes.set(safeName, sha1Hex(rawData));
                restoredCount++;
            }
            let purgedDb = 0;
            if (expiredKeys.length > 0) {
                purgedDb = await deleteSessionKeysBatch(expiredKeys);
                console.log(`[Supabase Auth] 🧹 Purgados ${purgedDb} message-secret expirados (estados >24h / mensajes >${SESSION_SECRET_RETENTION_DAYS}d).`);
                addWaLog('session_cleanup', { origin: 'startup', purgedDb, restoredCount });
            }
            console.log(`[Supabase Auth] ✅ ${restoredCount} archivos activos restaurados desde la nube.`);
            addWaLog('session_restored', { count: restoredCount, purged: purgedDb, col: sessionKeyCol });
        } else {
            console.log('[Supabase Auth] No hay sesión previa en Supabase. Esperando primer escaneo de QR.');
        }
    } catch (e) {
        console.error('[Error restoreSessionFromDB]:', e.message);
        addWaLog('session_restore_error', { error: e.message });
    }
}

async function syncAllSessionFilesToDB(authDir) {
    if (!pool) return;
    if (sessionSyncRunning || sessionCleanupRunning) {
        sessionSyncPending = true;
        return;
    }
    sessionSyncRunning = true;
    try {
        do {
            sessionSyncPending = false;
            if (!fs.existsSync(authDir)) break;
            const files = await fs.promises.readdir(authDir);
            let synced = 0;
            let skipped = 0;
            let processed = 0;
            const nowSec = Math.floor(Date.now() / 1000);
            for (const fileName of files) {
                if (fileName.endsWith('.tmp')) continue;
                const filePath = path.join(authDir, fileName);
                let fileData = null;
                try {
                    const st = await fs.promises.stat(filePath);
                    if (!st.isFile()) continue;
                    fileData = await fs.promises.readFile(filePath, 'utf-8');
                } catch (fe) {
                    if (fe.code === 'ENOENT') continue;
                    throw fe;
                }
                if (fileData !== null) {
                    if (isExpiredMessageSecretContent(fileName, fileData, nowSec)) {
                        skipped++;
                        continue;
                    }
                    const digest = sha1Hex(fileData);
                    if (syncedFileHashes.get(fileName) === digest) {
                        skipped++;
                        if (++processed % 250 === 0) {
                            await new Promise((r) => setImmediate(r));
                        }
                        continue;
                    }
                    await pool.query(`
                        INSERT INTO whatsapp_session ("${sessionKeyCol}", data, updated_at)
                        VALUES ($1, $2, NOW())
                        ON CONFLICT ("${sessionKeyCol}") DO UPDATE SET data = EXCLUDED.data, updated_at = NOW();
                    `, [fileName, fileData]);
                    syncedFileHashes.set(fileName, digest);
                    synced++;
                }
                if (++processed % 150 === 0) {
                    await new Promise((r) => setImmediate(r));
                }
            }
            if (synced > 0) {
                console.log(`[Supabase Auth] 💾 ${synced} archivos nuevos/actualizados respaldados (${skipped} sin cambios omitidos).`);
            }
        } while (sessionSyncPending && !sessionCleanupRunning);
    } catch (e) {
        console.error('[Error syncAllSessionFilesToDB]:', e.message);
        addWaLog('session_sync_error', { error: e.message });
    } finally {
        sessionSyncRunning = false;
    }
}

async function limpiarCacheSesion(authDir, origen = 'manual', retentionDays = SESSION_SECRET_RETENTION_DAYS) {
    if (sessionCleanupRunning) {
        return { ok: false, error: 'Ya hay una limpieza en curso.' };
    }
    sessionCleanupRunning = true;
    try {
        while (sessionSyncRunning) {
            await new Promise(r => setTimeout(r, 150));
        }
        const nowSec = Math.floor(Date.now() / 1000);
        const expiredDiskKeys = [];
        let inspectedDisk = 0;
        let remainingSecrets = 0;

        if (fs.existsSync(authDir)) {
            const files = fs.readdirSync(authDir);
            for (const fileName of files) {
                if (!fileName.startsWith('message-secret-') || !fileName.endsWith('.json')) continue;
                inspectedDisk++;
                const filePath = path.join(authDir, fileName);
                try {
                    const st = fs.statSync(filePath);
                    if (!st.isFile()) continue;
                    const rawData = fs.readFileSync(filePath, 'utf-8');
                    if (isExpiredMessageSecretContent(fileName, rawData, nowSec, retentionDays)) {
                        fs.unlinkSync(filePath);
                        syncedFileHashes.delete(fileName);
                        expiredDiskKeys.push(fileName);
                    } else {
                        remainingSecrets++;
                    }
                } catch (fe) {
                    if (fe.code !== 'ENOENT') {
                        console.error(`[Cleanup Error archivo ${fileName}]:`, fe.message);
                    }
                }
            }
        }

        let purgedDb = 0;
        if (pool) {
            if (expiredDiskKeys.length > 0) {
                purgedDb += await deleteSessionKeysBatch(expiredDiskKeys);
            }
            // Barrido en BD por si existieran registros huérfanos no presentes en disco local
            const dbSecrets = await pool.query(
                `SELECT "${sessionKeyCol}" AS k, data FROM whatsapp_session WHERE "${sessionKeyCol}" LIKE 'message-secret-%'`
            );
            const expiredDbOrphans = [];
            const diskSet = new Set(expiredDiskKeys);
            for (const row of (dbSecrets.rows || [])) {
                const rawKey = String(row.k || '');
                const safeName = path.basename(rawKey);
                if (!safeName || diskSet.has(rawKey)) continue;
                const rawData = typeof row.data === 'string' ? row.data : String(row.data ?? '');
                if (isExpiredMessageSecretContent(safeName, rawData, nowSec, retentionDays)) {
                    expiredDbOrphans.push(rawKey);
                    syncedFileHashes.delete(safeName);
                }
            }
            if (expiredDbOrphans.length > 0) {
                purgedDb += await deleteSessionKeysBatch(expiredDbOrphans);
            }
        }

        const totalFilesRemaining = fs.existsSync(authDir) ? fs.readdirSync(authDir).filter(f => !f.endsWith('.tmp')).length : 0;
        const summary = {
            ok: true,
            origin: origen,
            retentionDays,
            inspectedSecrets: inspectedDisk,
            purgedDisk: expiredDiskKeys.length,
            purgedDb,
            remainingSecrets,
            totalFilesRemaining,
        };
        console.log(`[Limpieza Caché Bot (${origen})] Purgados disco=${summary.purgedDisk}, BD=${summary.purgedDb} | message-secret activos=${summary.remainingSecrets} | archivos totales=${summary.totalFilesRemaining}`);
        addWaLog('session_cleanup', summary);
        return summary;
    } catch (e) {
        console.error('[Error limpiarCacheSesion]:', e.message);
        addWaLog('session_cleanup_error', { origin: origen, error: e.message });
        return { ok: false, error: e.message };
    } finally {
        sessionCleanupRunning = false;
        if (sessionSyncPending && pool) {
            syncAllSessionFilesToDB(authDir).catch(() => {});
        }
    }
}

/**
 * Inicia la conexión de WhatsApp con Baileys v7.
 */
async function conectarWhatsApp() {
    if (isConnectingWA) {
        console.log('[Baileys v7] Conexión ya en curso, omitiendo llamada duplicada.');
        return;
    }
    isConnectingWA = true;
    try {
    const {
        default: makeWASocketDefault,
        makeWASocket: makeWASocketNamed,
        useMultiFileAuthState,
        DisconnectReason,
        fetchLatestWaWebVersion,
        fetchLatestBaileysVersion,
        makeCacheableSignalKeyStore,
        jidNormalizedUser,
        Browsers,
    } = await getBaileys();

    const createSocket = makeWASocketNamed || makeWASocketDefault;
    waNormalizedHelper = jidNormalizedUser || null;

    const authDir = path.join(__dirname, 'auth_info_baileys');
    await initSessionTable();
    await restoreSessionFromDB(authDir);

    const { state, saveCreds } = await useMultiFileAuthState(authDir);

    let waVersionInfo;
    try {
        if (typeof fetchLatestWaWebVersion === 'function') {
            waVersionInfo = await fetchLatestWaWebVersion();
        }
        if (!waVersionInfo?.version || waVersionInfo?.error) {
            waVersionInfo = await fetchLatestBaileysVersion();
        }
    } catch (e) {
        waVersionInfo = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1060042243], isLatest: false }));
    }
    const waVersion = waVersionInfo?.version || [2, 3000, 1060042243];
    console.log(`[Baileys v7] Usando WhatsApp Web v${waVersion.join('.')} (isLatest=${!!waVersionInfo?.isLatest})`);

    const waLogger = pino({ level: 'error' });
    const cachedKeys = typeof makeCacheableSignalKeyStore === 'function'
        ? makeCacheableSignalKeyStore(state.keys, waLogger)
        : state.keys;

    sock = createSocket({
        version: waVersion,
        logger: waLogger,
        auth: {
            creds: state.creds,
            keys: cachedKeys,
        },
        printQRInTerminal: false,
        browser: Browsers?.macOS ? Browsers.macOS('Chrome') : ['Mac OS', 'Chrome', '14.4.1'],
        defaultQueryTimeoutMs: 60000,
        connectTimeoutMs: 60000,
        mediaUploadTimeoutMs: 60000,
        syncFullHistory: false,
        markOnlineOnConnect: false,
        getMessage: async (key) => {
            if (key?.id && sentMessagesCache.has(key.id)) {
                return sentMessagesCache.get(key.id);
            }
            return { conversation: '' };
        },
    });

    sock.ev.on('creds.update', async () => {
        await saveCreds();
        syncAllSessionFilesToDB(authDir).catch(() => {});
    });

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            lastQR = qr;
            connectionStatus = 'esperando_qr';
            console.log('\n=============================================================');
            console.log(' 📲 ESCANEE ESTE CÓDIGO QR CON EL WHATSAPP DE LA DOCTORA:');
            console.log(' (O abra https://inle-whatsapp-bot.onrender.com en su navegador)');
            console.log('=============================================================\n');
            qrcodeTerminal.generate(qr, { small: true });
        }

        if (connection === 'open') {
            connectionStatus = 'conectado';
            lastQR = null;
            connectedPhone = sock.user?.id ? sock.user.id.split(':')[0].split('@')[0] : 'Conectado';
            console.log(`\n[OK] WhatsApp Conectado exitosamente. Teléfono: +${connectedPhone}`);
            addWaLog('connection_open', { phone: maskPhone(connectedPhone), waVersion: waVersion.join('.') });
            if (sock.user?.id) guardarContacto(sock.user.id);
            syncAllSessionFilesToDB(authDir).catch(() => {});
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const errMsg = lastDisconnect?.error?.message || '';
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            connectionStatus = 'desconectado';
            console.log(`[Aviso] Conexión cerrada (${statusCode} ${errMsg}). Reconectando: ${shouldReconnect}`);
            addWaLog('connection_close', { statusCode, errMsg, shouldReconnect });

            if (isClosingBot) {
                console.log('[Aviso] Cierre controlado en curso (/api/cerrar-bot), omitiendo reconexión duplicada.');
                return;
            }
            if (shouldReconnect) {
                setTimeout(conectarWhatsApp, 4000);
            } else {
                console.log('[Aviso] Sesión cerrada. Limpiando credenciales para nuevo QR...');
                try {
                    fs.rmSync(authDir, { recursive: true, force: true });
                    await clearSessionFromDB();
                } catch (e) {}
                setTimeout(conectarWhatsApp, 2000);
            }
        }
    });

    // Sincronizar libreta de contactos y chats del teléfono para difusión de estados
    sock.ev.on('contacts.upsert', (contacts) => {
        if (!Array.isArray(contacts)) return;
        for (const c of contacts) {
            if (c && c.id && !c.id.includes('@g.us') && !c.id.includes('broadcast')) {
                guardarContacto(c.id);
            }
        }
    });

    sock.ev.on('contacts.update', (updates) => {
        if (!updates) return;
        for (const u of updates) {
            if (u.id && !u.id.includes('@g.us') && !u.id.includes('broadcast')) {
                guardarContacto(u.id);
            }
        }
    });

    sock.ev.on('messaging-history.set', ({ contacts, chats }) => {
        let count = 0;
        if (contacts) {
            for (const c of contacts) {
                if (c.id && !c.id.includes('@g.us') && !c.id.includes('broadcast')) {
                    guardarContacto(c.id);
                    count++;
                }
            }
        }
        if (chats) {
            for (const ch of chats) {
                if (ch.id && !ch.id.includes('@g.us') && !ch.id.includes('broadcast')) {
                    guardarContacto(ch.id);
                    count++;
                }
            }
        }
        console.log(`[Contactos sincronizados]: Guardados ${count} contactos para audiencia de estados.`);
    });

    // Escuchar llamadas entrantes: no responder y silenciar chat hasta el día siguiente
    sock.ev.on('call', async (calls) => {
        for (const c of calls) {
            if (c && c.from && !c.from.endsWith('@g.us') && !estaEnPausa(c.from)) {
                console.log(`📞 [LLAMADA ENTRANTE DE +${c.from.split('@')[0]}] Sin respuesta automática; bot silenciado hasta mañana.`);
                pausarHastaSiguienteDia(c.from, 'Llamada recibida');
            }
        }
    });

    // Escuchar mensajes entrantes de pacientes
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;

        for (const msg of messages) {
            if (!msg.message) continue;

            const from = msg.key.remoteJid;
            const fromAlt = msg.key.remoteJidAlt || msg.key.senderPn || '';
            const replyTarget = fromAlt && fromAlt.endsWith('@s.whatsapp.net') ? fromAlt : from;
            if (!from || from.endsWith('@g.us') || from.includes('broadcast')) continue;

            // Si el mensaje lo envió un humano desde el celular o WhatsApp Web (no está en sentMessagesCache
            // ni corresponde a un envío reciente de la API/SIAP), silenciar el bot automáticamente hasta mañana.
            if (msg.key.fromMe) {
                const msgId = msg.key.id || '';
                if (!sentMessagesCache.has(msgId) && !isRecentApiSend(from) && !(fromAlt && isRecentApiSend(fromAlt))) {
                    if (!estaEnPausa(from)) {
                        console.log(`👩‍⚕️ [RESPUESTA HUMANA A +${replyTarget.split('@')[0]}] Bot silenciado hasta mañana para no interrumpir.`);
                        pausarHastaSiguienteDia(from, 'Respuesta manual del personal');
                        if (fromAlt) pausarHastaSiguienteDia(fromAlt, 'Respuesta manual del personal');
                    }
                }
                continue;
            }

            guardarContacto(from);
            if (fromAlt) guardarContacto(fromAlt);

            const m = msg.message.ephemeralMessage?.message ||
                      msg.message.viewOnceMessage?.message ||
                      msg.message.viewOnceMessageV2?.message ||
                      msg.message.viewOnceMessageV2Extension?.message ||
                      msg.message.documentWithCaptionMessage?.message ||
                      msg.message;
            const esMultimedia = !!(
                m.imageMessage ||
                m.audioMessage ||
                m.videoMessage ||
                m.documentMessage ||
                m.stickerMessage ||
                m.ptvMessage
            );
            const texto = (m.conversation ||
                          m.extendedTextMessage?.text ||
                          '').trim();

            const remitente = replyTarget.split('@')[0];
            const nombre = msg.pushName || 'Paciente';

            // CASO 0: Paciente en silencio hasta el siguiente día (solo se permite envío manual de PDF desde TORK)
            if (estaEnPausa(from) || (fromAlt && estaEnPausa(fromAlt))) {
                const cleanId = remitente.replace(/[^0-9]/g, '');
                const expiraObj = new Date(pausasBot[cleanId] || Date.now());
                const expiraStr = expiraObj.toLocaleString('es-VE', { timeZone: 'America/Caracas' });
                console.log(`🔇 [BOT SILENCIADO] Mensaje de ${nombre} (+${remitente}) ignorado hasta ${expiraStr}.`);
                continue;
            }

            // CASO 1: Paciente envió imagen, audio/nota de voz, documento, video o sticker -> NO responder y silenciar hasta mañana
            if (esMultimedia) {
                console.log(`📎 [MULTIMEDIA / ARCHIVO DE ${nombre} (+${remitente})] El bot no responde; queda a cargo del personal hasta mañana.`);
                pausarHastaSiguienteDia(from, 'Multimedia/Archivo enviado');
                if (fromAlt) pausarHastaSiguienteDia(fromAlt, 'Multimedia/Archivo enviado');
                continue;
            }

            if (!texto) continue;

            // CASO 2: Paciente pide hablar con la doctora o atención humana -> no responder y silenciar hasta mañana
            const textoNorm = texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            const pideDoctora = /(hablar.*(con|dra|doctora|aramis|alguien|persona|humano|encargad|recepcion)|comunicar.*con|pasar.*con|atender.*con|necesito.*(doctora|dra|aramis|hablar)|quiero.*(doctora|dra|aramis|hablar)|atencion humana|persona real|asesor)/.test(textoNorm);
            if (pideDoctora || texto.trim() === '8') {
                console.log(`👤 [SOLICITUD DE DOCTORA / HUMANO DE ${nombre} (+${remitente})] Sin respuesta automática; silenciando bot hasta mañana.`);
                pausarHastaSiguienteDia(from, 'Pidió hablar con doctora/humano');
                if (fromAlt) pausarHastaSiguienteDia(fromAlt, 'Pidió hablar con doctora/humano');
                continue;
            }

            console.log(`\n📩 [MENSAJE DE ${nombre} (+${remitente})]: "${texto}"`);

            try {
                let respuesta;
                if (esperandoDatosConsulta.has(from) || (fromAlt && esperandoDatosConsulta.has(fromAlt))) {
                    esperandoDatosConsulta.delete(from);
                    if (fromAlt) esperandoDatosConsulta.delete(fromAlt);
                    respuesta = "✅ *Datos recibidos.*\n\nHemos recibido su información. Nuestro personal está verificando su estudio en el sistema y le atenderá por este mismo medio.\n\n_Gracias por su paciencia._";
                } else {
                    respuesta = await consultarBotPython(texto);
                }

                console.log(`🤖 [RESPUESTA INLE]:\n${respuesta.substring(0, 100)}...\n`);
                const sentReply = await sock.sendMessage(from, { text: respuesta }, { quoted: msg });
                storeSentMessage(sentReply);

                if (respuesta.includes("CONSULTA DE RETIRO O ESTATUS DE RESULTADOS")) {
                    esperandoDatosConsulta.add(from);
                    if (fromAlt) esperandoDatosConsulta.add(fromAlt);
                    if (esperandoDatosConsulta.size > 500) {
                        esperandoDatosConsulta.clear();
                    }
                }

                const esAtencionHumana = respuesta.includes("ATENCIÓN PERSONALIZADA") ||
                                         respuesta.includes("Hemos registrado su solicitud para hablar con nuestro equipo") ||
                                         respuesta.includes("Datos recibidos.") ||
                                         respuesta.includes("Mensaje recibido.");

                if (esAtencionHumana) {
                    pausarHastaSiguienteDia(from, 'Datos recibidos / Atención humana');
                    if (fromAlt) pausarHastaSiguienteDia(fromAlt, 'Datos recibidos / Atención humana');
                }
            } catch (err) {
                console.error('[Error respondiendo mensaje]:', err);
            }
        }
    });
    } finally {
        isConnectingWA = false;
    }
}

function generarImagenesEstados() {
    return new Promise((resolve) => {
        execFile('python3', ['generador_estados.py'], { cwd: __dirname, timeout: 45000 }, (error, stdout, stderr) => {
            if (error) {
                console.error('[Error generando estados]:', error.message || error);
                if (stderr) console.error('[Detalle stderr]:', stderr);
                resolve({ ok: false, error: error.message });
            } else {
                console.log((stdout || '').trim());
                resolve({ ok: true });
            }
        });
    });
}

function leerCaptionEstado(archivo) {
    if (archivo === '01_TASA_BCV_HOY.png') {
        try {
            const tasaPath = path.join(__dirname, 'ultima_tasa_bcv.json');
            if (fs.existsSync(tasaPath)) {
                const t = JSON.parse(fs.readFileSync(tasaPath, 'utf8'));
                if (t && t.usd) {
                    const usdFmt = Number(t.usd).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                    const fv = t.fecha_texto ? ` · ${t.fecha_texto}` : '';
                    return `Tasa Oficial B.C.V.: ${usdFmt} Bs./USD${fv}. Aceptamos Pago Móvil, Transferencias, Punto de Venta y Efectivo. Diagnóstico Citopatológico INLE, C.A.`;
                }
            }
        } catch (e) {}
    }
    return CAPTIONS[archivo] || 'Diagnóstico Citopatológico INLE, C.A.';
}

/**
 * Genera los 3 estados del día y los envía por chat directo al número propio ("Tú")
 * y a los destinatarios configurados (por defecto 04249175106) para reenviar a Mi Estado.
 */
async function publicarEstadosHoy(origen = 'manual') {
    if (connectionStatus !== 'conectado' || !sock) {
        console.log('[Alerta] No se pueden enviar estados: WhatsApp no está conectado.');
        addWaLog('estados_rejected_offline', { origin: origen, status: connectionStatus });
        return { ok: false, error: "WhatsApp no está vinculado. Escanee el código QR primero." };
    }

    console.log(`\n[ENVIANDO ESTADOS DE HOY POR CHAT (${origen})]...`);
    const estadosDir = path.join(__dirname, 'estados_hoy');

    const genRes = await generarImagenesEstados();
    if (!genRes.ok) {
        addWaLog('estados_gen_error', { origin: origen, error: genRes.error });
        return { ok: false, error: "Error al generar las imágenes de estados. Revise los registros del servidor." };
    }

    if (!fs.existsSync(estadosDir)) {
        return { ok: false, error: "No existe la carpeta con las imágenes de estados." };
    }

    const archivos = fs.readdirSync(estadosDir).filter(f => f.endsWith('.png')).sort();
    if (archivos.length === 0) {
        return { ok: false, error: "No se encontraron imágenes en la carpeta de estados." };
    }

    // Construir lista de destinatarios únicos: chat propio + números en ESTADOS_DESTINATARIOS
    const targetMap = new Map();
    const myJid = sock.user?.id ? normalizeAnyJid(sock.user.id) : null;
    const myPhone = myJid ? myJid.split('@')[0].replace(/\D/g, '') : '';
    if (SEND_ESTADOS_TO_SELF && myJid && myJid.endsWith('@s.whatsapp.net')) {
        targetMap.set(myPhone || myJid, {
            jid: myJid,
            phone: myPhone,
            label: 'Chat propio ("Tú")',
            isSelf: true,
        });
    }

    const extraTels = DEFAULT_ESTADOS_RECIPIENTS.split(',').map(s => s.trim()).filter(Boolean);
    for (const tel of extraTels) {
        const normPhone = normalizarNumeroVE(tel);
        if (!normPhone || normPhone.length < 10) continue;
        if (targetMap.has(normPhone)) continue;
        const resolved = await resolverJidWhatsApp(normPhone);
        if (resolved.exists && resolved.jid) {
            targetMap.set(normPhone, {
                jid: resolved.jid,
                phone: normPhone,
                label: `+${normPhone}`,
                isSelf: false,
            });
        } else {
            addWaLog('estados_target_not_on_wa', { origin: origen, phone: maskPhone(normPhone) });
        }
    }

    const targets = Array.from(targetMap.values());
    if (targets.length === 0) {
        addWaLog('estados_no_targets', { origin: origen });
        return { ok: false, error: "No hay destinatarios válidos configurados para recibir los estados." };
    }

    let enviosOk = 0;
    let chatsExitosos = 0;
    let lastError = null;
    const detalleChats = [];

    for (const target of targets) {
        let enviadosEnChat = 0;
        markRecentApiSend(target.jid);
        for (const archivo of archivos) {
            const rutaImg = path.join(estadosDir, archivo);
            try {
                const buffer = fs.readFileSync(rutaImg);
                const sentImg = await sock.sendMessage(target.jid, {
                    image: buffer,
                });
                storeSentMessage(sentImg);
                enviosOk++;
                enviadosEnChat++;
                addWaLog('estados_chat_ok', {
                    origin: origen,
                    target: maskPhone(target.phone),
                    isSelf: target.isSelf,
                    fileName: archivo,
                    msgId: sentImg?.key?.id || '',
                });
                await new Promise(r => setTimeout(r, 1200));
            } catch (e) {
                lastError = e?.message || String(e);
                console.error(`    [Error enviando ${archivo} a ${target.label}]:`, lastError);
                addWaLog('estados_chat_error', {
                    origin: origen,
                    target: maskPhone(target.phone),
                    fileName: archivo,
                    error: lastError,
                });
            }
        }
        if (enviadosEnChat > 0) {
            chatsExitosos++;
        }
        detalleChats.push(`${target.label}: ${enviadosEnChat}/${archivos.length}`);
    }

    console.log(`[FIN ESTADOS (${origen})] Chats ${chatsExitosos}/${targets.length} | Imágenes enviadas: ${enviosOk}\n`);
    return {
        ok: enviosOk > 0,
        subidos: enviosOk,
        chatsExitosos,
        totalChats: targets.length,
        totalImagenes: archivos.length,
        detalle: detalleChats.join(' · '),
        error: enviosOk === 0 ? (lastError || "No se pudo enviar ningún estado.") : undefined,
    };
}

// Programador Cron: Todos los días a las 5:00 AM (05:00 hora oficial Venezuela)
function iniciarCronsBot() {
    cron.schedule('0 5 * * *', () => {
        console.log('\n[05:00 AM VE DETECTADO] Enviando estados diarios al chat propio y 04249175106...');
        publicarEstadosHoy('cron_5am');
    }, {
        timezone: "America/Caracas"
    });

    // Limpieza automática semanal: todos los domingos a las 3:00 AM (VE) purga caché expirado sin cerrar sesión
    cron.schedule('0 3 * * 0', () => {
        console.log('\n[DOMINGO 3:00 AM VE] Ejecutando limpieza automática semanal de caché de sesión...');
        limpiarCacheSesion(path.join(__dirname, 'auth_info_baileys'), 'cron_semanal').catch((e) => {
            console.error('[Error cron limpieza semanal]:', e.message);
        });
    }, {
        timezone: "America/Caracas"
    });
}

// ==============================================================================
// RUTAS Y PANEL WEB (Accesible en /whatsapp)
// ==============================================================================

app.get(['/api/ping', '/whatsapp/api/ping'], (req, res) => {
    res.json({ status: 'ok', service: 'inle-whatsapp-bot', connection: connectionStatus, time: new Date().toISOString() });
});

app.get(['/', '/whatsapp'], async (req, res) => {
    // Seguridad: si se accede directo al dominio del bot sin pasar por el proxy autenticado de TORK,
    // redirigir al panel seguro /whatsapp dentro de TORK (evita exponer QR, teléfono o tokens).
    if (!hasValidApiAuth(req)) {
        return res.redirect(302, TORK_PANEL_URL);
    }

    let qrImageHtml = '';

    if (connectionStatus === 'esperando_qr' && lastQR) {
        const qrDataUrl = await QRCode.toDataURL(lastQR, { width: 320, margin: 2 });
        qrImageHtml = `
            <div class="bg-white p-6 rounded-2xl shadow-xl inline-block border-2 border-slate-200">
                <img src="${qrDataUrl}" alt="Código QR WhatsApp" class="mx-auto rounded-lg" />
                <p class="mt-4 text-sm font-semibold text-slate-700">Abra WhatsApp en el celular &rarr; Dispositivos vinculados &rarr; Vincular dispositivo</p>
            </div>
            <div class="mt-5">
                <button onclick="cerrarBotAhora()" class="px-4 py-2 bg-slate-700 hover:bg-slate-600 active:scale-95 text-slate-300 font-semibold text-xs rounded-xl shadow transition-all">
                    🔄 Reiniciar / Generar nuevo QR
                </button>
            </div>
        `;
    } else if (connectionStatus === 'conectado') {
        qrImageHtml = `
            <div class="bg-emerald-50 border-2 border-emerald-500 p-8 rounded-2xl shadow-lg max-w-md mx-auto">
                <div class="w-16 h-16 bg-emerald-500 rounded-full flex items-center justify-center mx-auto text-white text-3xl font-bold shadow">✓</div>
                <h3 class="text-xl font-bold text-emerald-800 mt-4">¡WhatsApp Vinculado con Éxito!</h3>
                <p class="text-emerald-700 text-sm mt-2">El bot está activo y atendiendo pacientes 24 horas al día.</p>
                <div class="mt-4 inline-block bg-white px-4 py-2 rounded-full border border-emerald-300 text-xs font-bold text-emerald-800">
                    Número en línea: +${connectedPhone}
                </div>
                <p class="text-[11px] text-emerald-800/80 mt-3 font-medium">
                    Envío automático diario a las <strong>5:00 AM (VE)</strong> al chat propio ("Tú") y al <strong>0424-9175106</strong> para reenviar a Mi Estado.
                </p>
                <p class="text-[10px] text-emerald-800/70 mt-1">
                    🧹 Limpieza automática de caché expirado cada <strong>domingo 3:00 AM (VE)</strong> (conserva su sesión activa).
                </p>
            </div>
            <div class="mt-6 flex flex-col sm:flex-row flex-wrap items-center justify-center gap-3">
                <button onclick="publicarEstadosAhora()" class="w-full sm:w-auto px-5 py-3 bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white font-bold text-sm rounded-xl shadow-lg transition-all flex items-center justify-center gap-2">
                    📲 Enviar 3 Estados al Chat Propio y 04249175106
                </button>
                <a href="/whatsapp/api/descargar-estados" download="INLE_Estados_Hoy.zip" class="w-full sm:w-auto px-5 py-3 bg-sky-600 hover:bg-sky-500 active:scale-95 text-white font-bold text-sm rounded-xl shadow-lg transition-all flex items-center justify-center gap-2">
                    ⬇️ Descargar 3 Imágenes (.zip)
                </a>
                <button onclick="limpiarCacheAhora()" class="w-full sm:w-auto px-4 py-3 bg-amber-600 hover:bg-amber-500 active:scale-95 text-white font-bold text-xs rounded-xl shadow-lg transition-all flex items-center justify-center gap-2" title="Elimina secretos de estados y mensajes viejos (>14 días) sin cerrar WhatsApp">
                    🧹 Limpiar Caché Ahora
                </button>
                <button onclick="cerrarBotAhora()" class="w-full sm:w-auto px-5 py-3 bg-rose-600 hover:bg-rose-500 active:scale-95 text-white font-bold text-sm rounded-xl shadow-lg transition-all flex items-center justify-center gap-2">
                    🔴 Cerrar Bot / Desconectar
                </button>
            </div>
        `;
    } else {
        qrImageHtml = `
            <div class="bg-slate-100 p-8 rounded-2xl text-slate-500">
                <div class="animate-spin w-8 h-8 border-4 border-emerald-500 border-t-transparent rounded-full mx-auto mb-3"></div>
                <p class="text-sm font-medium">Iniciando pasarela de WhatsApp... espere un momento.</p>
            </div>
        `;
    }

    const html = `
    <!DOCTYPE html>
    <html lang="es">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Panel de WhatsApp - Diagnóstico Citopatológico INLE, C.A.</title>
        <script src="https://cdn.tailwindcss.com"></script>
        ${connectionStatus !== 'conectado' ? '<meta http-equiv="refresh" content="5">' : ''}
    </head>
    <body class="bg-slate-900 text-slate-100 min-h-screen flex flex-col items-center justify-center p-4">
        <div class="max-w-xl w-full bg-slate-800 border border-slate-700 rounded-3xl p-6 sm:p-8 text-center shadow-2xl">
            <h1 class="text-2xl font-bold text-white tracking-wide">Diagnóstico Citopatológico INLE, C.A.</h1>
            <p class="text-emerald-400 text-sm font-medium mt-1">Pasarela Oficial de WhatsApp 24/7 • Dra. Aramís Romero</p>
            
            <div class="my-6">
                ${qrImageHtml}
            </div>

            <div id="status-msg" class="text-xs text-slate-400 min-h-[1.5rem] mt-3"></div>
            <div class="mt-5 pt-4 border-t border-slate-700/70">
                <a href="/" class="inline-flex items-center gap-2 text-xs font-semibold text-emerald-300 hover:text-emerald-200 underline underline-offset-4">
                    &larr; Volver al Sistema Médico TORK INLE
                </a>
            </div>
        </div>

        <script>
            function getApiUrl(endpoint) {
                return '/whatsapp' + endpoint;
            }

            async function fetchWithAuth(endpoint, options = {}) {
                const headers = {
                    'Content-Type': 'application/json',
                    ...(options.headers || {})
                };
                const res = await fetch(getApiUrl(endpoint), {
                    body: options.body || '{}',
                    ...options,
                    headers
                });
                if (res.status === 401) {
                    const msg = document.getElementById('status-msg');
                    if (msg) {
                        msg.innerText = '⚠️ Su sesión de TORK expiró. Vuelva a TORK e inicie sesión nuevamente.';
                        msg.className = 'text-xs text-amber-400 mt-3 font-semibold';
                    }
                }
                return res;
            }

            async function publicarEstadosAhora() {
                const msg = document.getElementById('status-msg');
                msg.innerText = '⏳ Generando tasa BCV y enviando los 3 estados al chat propio y 04249175106...';
                msg.className = 'text-xs text-emerald-300 mt-3 font-semibold animate-pulse';
                try {
                    const res = await fetchWithAuth('/api/publicar-estados', { method: 'POST' });
                    const data = await res.json();
                    if (data.ok) {
                        msg.innerText = '✅ ' + data.mensaje;
                        msg.className = 'text-xs text-emerald-400 mt-3 font-semibold';
                    } else {
                        msg.innerText = '⚠️ ' + (data.mensaje || 'No se pudieron enviar.');
                        msg.className = 'text-xs text-amber-400 mt-3 font-semibold';
                    }
                } catch(e) {
                    msg.innerText = '⚠️ Error comunicando con el servidor en la nube.';
                    msg.className = 'text-xs text-rose-400 mt-3 font-semibold';
                }
            }

            async function limpiarCacheAhora() {
                const msg = document.getElementById('status-msg');
                msg.innerText = '⏳ Purgando claves expiradas de mensajes/estados en disco y Supabase...';
                msg.className = 'text-xs text-amber-300 mt-3 font-semibold animate-pulse';
                try {
                    const res = await fetchWithAuth('/api/limpiar-sesion', { method: 'POST' });
                    const data = await res.json();
                    if (data.ok) {
                        msg.innerText = '✅ ' + data.mensaje;
                        msg.className = 'text-xs text-emerald-400 mt-3 font-semibold';
                    } else {
                        msg.innerText = '⚠️ ' + (data.error || data.mensaje || 'No se pudo limpiar caché.');
                        msg.className = 'text-xs text-amber-400 mt-3 font-semibold';
                    }
                } catch(e) {
                    msg.innerText = '⚠️ Error comunicando con el servidor en la nube.';
                    msg.className = 'text-xs text-rose-400 mt-3 font-semibold';
                }
            }

            async function cerrarBotAhora() {
                if (!confirm('¿Confirma que desea cerrar el bot y desconectar WhatsApp? Para volverlo a encender requerirá escanear el código QR.')) {
                    return;
                }
                const msg = document.getElementById('status-msg');
                msg.innerText = '⏳ Cerrando sesión de WhatsApp y limpiando conexión...';
                msg.className = 'text-xs text-amber-300 mt-3 font-semibold animate-pulse';
                try {
                    const res = await fetchWithAuth('/api/cerrar-bot', { method: 'POST' });
                    const data = await res.json();
                    if (data.ok) {
                        msg.innerText = '✅ Bot cerrado y desconectado con éxito. Recargando para nuevo QR...';
                        msg.className = 'text-xs text-emerald-400 mt-3 font-semibold';
                        setTimeout(() => window.location.reload(), 2000);
                    } else {
                        msg.innerText = '⚠️ ' + data.mensaje;
                        msg.className = 'text-xs text-amber-400 mt-3 font-semibold';
                    }
                } catch(e) {
                    msg.innerText = '⚠️ Error enviando solicitud de cierre al servidor.';
                    msg.className = 'text-xs text-rose-400 mt-3 font-semibold';
                }
            }
        </script>
    </body>
    </html>
    `;
    res.send(html);
});

// Endpoint para generar y enviar estados al chat propio y destinatarios configurados
app.post(['/api/publicar-estados', '/whatsapp/api/publicar-estados'], requireApiAuth, async (req, res) => {
    try {
        const resultado = await publicarEstadosHoy('manual');
        if (resultado.ok) {
            res.json({
                ok: true,
                ...resultado,
                mensaje: `¡Estados enviados a ${resultado.chatsExitosos}/${resultado.totalChats} chats (${resultado.detalle})! Ya pueden reenviarlos a Mi Estado.`,
            });
        } else {
            res.json({ ok: false, mensaje: resultado.error || "No se pudieron enviar los estados." });
        }
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: e.toString() });
    }
});

// Endpoint para descargar los 3 estados minimalistas actualizados en un ZIP
app.get(['/api/descargar-estados', '/whatsapp/api/descargar-estados'], requireApiAuth, async (req, res) => {
    const os = require('os');
    const tmpZip = path.join(os.tmpdir(), `INLE_Estados_${Date.now()}.zip`);
    try {
        const genRes = await generarImagenesEstados();
        if (!genRes.ok) {
            return res.status(500).json({ ok: false, error: 'Error generando imágenes de estados.' });
        }
        await new Promise((resolve, reject) => {
            const pyCode = [
                'import os, sys, zipfile',
                'd = os.path.join(os.getcwd(), "estados_hoy")',
                'zp = sys.argv[1]',
                'with zipfile.ZipFile(zp, "w", zipfile.ZIP_DEFLATED) as zf:',
                '    [zf.write(os.path.join(d, fn), fn) for fn in sorted(os.listdir(d)) if fn.endswith(".png")]',
            ].join('\n');
            execFile('python3', ['-c', pyCode, tmpZip], { cwd: __dirname, timeout: 20000 }, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
        const zipBuf = fs.readFileSync(tmpZip);
        try { fs.unlinkSync(tmpZip); } catch (e) {}
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', 'attachment; filename="INLE_Estados_Hoy.zip"');
        res.setHeader('Content-Length', String(zipBuf.length));
        res.send(zipBuf);
    } catch (e) {
        try { if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip); } catch (err2) {}
        res.status(500).json({ ok: false, error: e.message });
    }
});

// Endpoint para limpiar caché expirado de sesión WhatsApp sin cerrar sesión
app.post(['/api/limpiar-sesion', '/whatsapp/api/limpiar-sesion'], requireApiAuth, async (req, res) => {
    const authDir = path.join(__dirname, 'auth_info_baileys');
    const summary = await limpiarCacheSesion(authDir, 'manual');
    if (summary.ok) {
        return res.json({
            ...summary,
            mensaje: `Limpieza completada: ${summary.purgedDb} registros expirados eliminados de Supabase y ${summary.purgedDisk} de disco (${summary.remainingSecrets} claves recientes activas).`
        });
    }
    res.status(500).json(summary);
});

// Endpoint para cerrar sesión y desconectar el bot
app.post(['/api/cerrar-bot', '/whatsapp/api/cerrar-bot', '/api/desconectar'], requireApiAuth, async (req, res) => {
    isClosingBot = true;
    try {
        console.log('\n[SOLICITUD DE USUARIO] Cerrando bot y sesión de WhatsApp...');
        connectionStatus = 'desconectado';
        lastQR = null;
        connectedPhone = '';

        if (sock) {
            try {
                await sock.logout();
                console.log('[OK] Sesión desvinculada en WhatsApp.');
            } catch (err) {
                console.log('[Aviso logout]:', err.message);
            }
            try {
                sock.end(undefined);
            } catch (err) {}
            sock = null;
        }

        const authDir = path.join(__dirname, 'auth_info_baileys');
        if (fs.existsSync(authDir)) {
            fs.rmSync(authDir, { recursive: true, force: true });
            console.log('[OK] Credenciales locales eliminadas.');
        }
        await clearSessionFromDB();

        setTimeout(() => {
            isClosingBot = false;
            conectarWhatsApp();
        }, 1500);

        res.json({ ok: true, mensaje: "Sesión cerrada correctamente. El bot se ha desconectado." });
    } catch (e) {
        isClosingBot = false;
        console.error('[Error al cerrar bot]:', e);
        res.status(500).json({ ok: false, mensaje: e.message });
    }
});

// Normaliza números venezolanos e internacionales al formato E.164 sin '+'
function normalizarNumeroVE(telefono) {
    let d = String(telefono || '').replace(/\D/g, '');
    if (!d) return '';
    if (d.startsWith('00')) d = d.slice(2);
    if (d.startsWith('580')) d = '58' + d.slice(3);
    if (d.startsWith('0')) return '58' + d.slice(1);
    if (d.length === 10 && d.startsWith('4')) return '58' + d;
    if (d.startsWith('58')) return d;
    return d.length >= 11 ? d : ('58' + d);
}

async function resolverJidWhatsApp(telefono) {
    const waNumber = normalizarNumeroVE(telefono);
    const fallbackJid = `${waNumber}@s.whatsapp.net`;
    if (!waNumber || waNumber.length < 10) return { waNumber: '', jid: '', exists: false };
    try {
        if (sock && typeof sock.onWhatsApp === 'function') {
            const timeoutPromise = new Promise((_, rej) => setTimeout(() => rej(new Error('onWhatsApp timeout')), 8000));
            const res = await Promise.race([sock.onWhatsApp('+' + waNumber), timeoutPromise]);
            if (Array.isArray(res) && res.length > 0) {
                const r0 = res[0];
                if (r0.exists) {
                    return { waNumber, jid: r0.jid || fallbackJid, lid: r0.lid || null, exists: true };
                }
                return { waNumber, jid: fallbackJid, exists: false };
            }
            // Si WhatsApp devuelve [] por restricciones o caché, continuar con fallback E.164
            addWaLog('onwhatsapp_empty_fallback', { phone: maskPhone(waNumber) });
        }
    } catch (e) {
        console.log('[Aviso onWhatsApp fallback]:', e.message);
        addWaLog('onwhatsapp_err_fallback', { phone: maskPhone(waNumber), error: e.message });
    }
    return { waNumber, jid: fallbackJid, exists: true };
}

// Endpoint para enviar documentos e informes firmados digitalmente a pacientes
app.post(['/api/enviar-documento', '/whatsapp/api/enviar-documento'], requireApiAuth, async (req, res) => {
    try {
        if (connectionStatus !== 'conectado' || !sock) {
            addWaLog('doc_rejected_offline', { status: connectionStatus });
            return res.status(400).json({ ok: false, error: "El bot de WhatsApp no está vinculado actualmente. Escanee el código QR en el panel." });
        }
        const { telefono, fileName, caption, fileBase64 } = req.body;
        if (!telefono) {
            return res.status(400).json({ ok: false, error: "Falta el número de teléfono del paciente." });
        }
        if (!fileBase64 || typeof fileBase64 !== 'string') {
            return res.status(400).json({ ok: false, error: "El archivo de informe (fileBase64) no fue suministrado." });
        }
        const fileBuffer = Buffer.from(fileBase64, 'base64');
        if (!fileBuffer.length) {
            return res.status(400).json({ ok: false, error: "El archivo adjunto está vacío." });
        }

        const { waNumber, jid, exists } = await resolverJidWhatsApp(telefono);
        if (!waNumber || waNumber.length < 10) {
            addWaLog('doc_invalid_phone', { phone: maskPhone(telefono) });
            return res.status(400).json({ ok: false, error: `Número de teléfono inválido: ${telefono}` });
        }
        if (!exists) {
            addWaLog('doc_not_on_wa', { phone: maskPhone(waNumber) });
            return res.status(400).json({ ok: false, error: `El número +${waNumber} no parece tener cuenta activa de WhatsApp.` });
        }

        guardarContacto(jid);
        markRecentApiSend(jid);

        const safeFileName = path.basename(fileName || 'Informe_Medico.pdf');
        const mime = safeFileName.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

        const sentDoc = await sock.sendMessage(jid, {
            document: fileBuffer,
            mimetype: mime,
            fileName: safeFileName,
            caption: caption || "Informe Médico - Diagnóstico Citopatológico INLE, C.A."
        });
        storeSentMessage(sentDoc);

        console.log(`[OK] Informe '${safeFileName}' enviado exitosamente a +${waNumber} (${jid})`);
        addWaLog('doc_sent_ok', { phone: maskPhone(waNumber), fileName: safeFileName, bytes: fileBuffer.length, msgId: sentDoc?.key?.id || '' });
        res.json({ ok: true, mensaje: `Informe enviado con éxito a +${waNumber}`, messageId: sentDoc?.key?.id || '' });
    } catch (e) {
        console.error('[Error enviando documento por WhatsApp]:', e);
        addWaLog('doc_send_error', { phone: maskPhone(req.body?.telefono), error: e.message });
        res.status(500).json({ ok: false, error: e.message });
    }
});

// Endpoint para enviar mensaje de texto a un paciente
app.post(['/api/enviar-mensaje', '/whatsapp/api/enviar-mensaje'], requireApiAuth, async (req, res) => {
    try {
        if (connectionStatus !== 'conectado' || !sock) {
            addWaLog('msg_rejected_offline', { status: connectionStatus });
            return res.status(400).json({ ok: false, error: "El bot de WhatsApp no está vinculado actualmente." });
        }
        const { telefono, mensaje } = req.body;
        if (!telefono || !mensaje) {
            return res.status(400).json({ ok: false, error: "Faltan parámetros (teléfono o mensaje)." });
        }

        const { waNumber, jid, exists } = await resolverJidWhatsApp(telefono);
        if (!waNumber || waNumber.length < 10) {
            addWaLog('msg_invalid_phone', { phone: maskPhone(telefono) });
            return res.status(400).json({ ok: false, error: `Número de teléfono inválido: ${telefono}` });
        }
        if (!exists) {
            addWaLog('msg_not_on_wa', { phone: maskPhone(waNumber) });
            return res.status(400).json({ ok: false, error: `El número +${waNumber} no tiene WhatsApp activo.` });
        }

        // Los mensajes enviados explícitamente desde TORK (/api/enviar-mensaje) con prioridad=true
        // o sin respetarPausa=true son notificaciones oficiales del sistema y NO se bloquean aunque el chat esté silenciado.
        const esPrioritario = req.body?.prioridad === true || req.body?.respetarPausa !== true;
        if (!esPrioritario && (estaEnPausa(jid) || estaEnPausa(waNumber))) {
            addWaLog('msg_silenced', { phone: maskPhone(waNumber) });
            return res.json({ ok: false, silenciado: true, mensaje: `Chat +${waNumber} en silencio hasta mañana.` });
        }

        guardarContacto(jid);
        markRecentApiSend(jid);

        const sentText = await sock.sendMessage(jid, { text: mensaje });
        storeSentMessage(sentText);
        console.log(`[OK] Mensaje de registro/notificación enviado a +${waNumber} (${jid})`);
        addWaLog('msg_sent_ok', { phone: maskPhone(waNumber), msgId: sentText?.key?.id || '' });
        res.json({ ok: true, mensaje: `Mensaje enviado a +${waNumber}`, messageId: sentText?.key?.id || '' });
    } catch (e) {
        addWaLog('msg_send_error', { phone: maskPhone(req.body?.telefono), error: e.message });
        res.status(500).json({ ok: false, error: e.message });
    }
});

// Endpoint de diagnóstico protegido: consultar si un número existe en WhatsApp y ver últimos logs
app.get(['/api/wa-logs', '/whatsapp/api/wa-logs'], requireApiAuth, (req, res) => {
    res.json({
        ok: true,
        connectionStatus,
        connectedPhone: maskPhone(connectedPhone),
        sessionKeyCol,
        logs: waDeliveryLogs,
    });
});

app.get(['/api/verificar-whatsapp', '/whatsapp/api/verificar-whatsapp'], requireApiAuth, async (req, res) => {
    const tel = req.query.telefono || '';
    if (connectionStatus !== 'conectado' || !sock) {
        return res.status(400).json({ ok: false, error: 'Bot desconectado', connectionStatus });
    }
    try {
        const waNumber = normalizarNumeroVE(tel);
        if (!waNumber || waNumber.length < 10) {
            return res.status(400).json({ ok: false, error: 'Número inválido' });
        }
        const raw = await sock.onWhatsApp('+' + waNumber);
        res.json({ ok: true, waNumber, result: raw });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// Endpoint protegido para consultar las pausas activas del bot (atención personalizada)
app.get(['/api/pausas-bot', '/whatsapp/api/pausas-bot'], requireApiAuth, (req, res) => {
    cargarPausas();
    res.json({ ok: true, pausas: pausasBot });
});

// Endpoint para pausar manualmente el bot para un número
app.post(['/api/pausar-bot', '/whatsapp/api/pausar-bot'], requireApiAuth, (req, res) => {
    const { telefono, horas } = req.body;
    if (!telefono) {
        return res.status(400).json({ ok: false, error: "Indique el número de teléfono." });
    }
    const h = horas ? parseInt(horas) : 24;
    const normTel = normalizarNumeroVE(telefono) || telefono;
    pausarBot(normTel, h);
    res.json({ ok: true, mensaje: `Bot silenciado para ${telefono} por ${h} horas (atención humana).` });
});

// Endpoint para reactivar el bot antes de que expiren las 24 horas
app.post(['/api/despausar-bot', '/whatsapp/api/despausar-bot'], requireApiAuth, (req, res) => {
    const { telefono } = req.body;
    if (!telefono) {
        return res.status(400).json({ ok: false, error: "Indique el número de teléfono." });
    }
    const normTel = normalizarNumeroVE(telefono) || telefono;
    despausarBot(normTel);
    if (normTel !== telefono) despausarBot(telefono);
    res.json({ ok: true, mensaje: `Bot reactivado exitosamente para ${telefono}.` });
});

if (require.main === module) {
    iniciarCronsBot();
    app.listen(PORT, () => {
        console.log(`\n=============================================================`);
        console.log(` SERVIDOR WHATSAPP INLE ESCUCHANDO EN PUERTO ${PORT}`);
        console.log(` Panel web: http://localhost:${PORT}`);
        console.log(`=============================================================\n`);
        conectarWhatsApp();
    });
}

module.exports = {
    isExpiredMessageSecretContent,
    limpiarCacheSesion,
    restoreSessionFromDB,
    syncAllSessionFilesToDB,
    sha1Hex,
    _setPoolForTest: (p, keyCol = 'key') => { pool = p; sessionKeyCol = keyCol; },
};
