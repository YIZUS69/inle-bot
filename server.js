// -*- coding: utf-8 -*-
/**
 * Servidor de WhatsApp 24/7 para Diagnóstico Citopatológico INLE, C.A.
 * Utiliza @whiskeysockets/baileys (Ilimitado y 100% Gratis)
 * Dra. Aramís Romero - Maturín, Monagas
 */

const express = require('express');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const qrcodeTerminal = require('qrcode-terminal');
const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const cron = require('node-cron');
const { Pool } = require('pg');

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

function requireApiAuth(req, res, next) {
    if (!API_TOKEN) {
        return res.status(503).json({ ok: false, error: 'WHATSAPP_API_TOKEN no configurado en el servidor.' });
    }
    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const headerToken = (req.headers['x-api-token'] || '').toString().trim();
    const provided = bearer || headerToken;
    const expectedBuf = Buffer.from(API_TOKEN);
    const providedBuf = Buffer.from(provided);
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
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

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

let sock = null;
let lastQR = null;
let connectionStatus = 'desconectado'; // 'desconectado', 'esperando_qr', 'conectado'
let connectedPhone = '';

// Captions para los 3 estados oficiales de WhatsApp
const CAPTIONS = {
    "01_TASA_BCV_HOY.png": "Tasa Oficial B.C.V. de hoy. Aceptamos transferencias y Pago Móvil. Diagnóstico Citopatológico INLE, C.A.",
    "02_SEDE_Y_RECEPCION_OFICIAL.png": "Estamos ubicados en Av. Bicentenario, Edif. Multicentro Profesional Bicentenario, Piso Mezzanina Local 03 (frente a la escalera), cerca del Hospital Manuel Núñez Tovar, al lado de COBY y MRW.",
    "03_SERVICIOS_ESPECIALIZADOS.png": "Estamos a su servicio. Citologías, Biopsias, PAAF, Tipificación VPH e Inmunohistoquímica con criterio de especialista. Tel: (0426) 960.18.58."
};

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

function guardarContacto(jid) {
    if (!jid || jid.includes('@g.us') || jid.includes('broadcast')) return;
    const cleanJid = jid.split(':')[0] + '@s.whatsapp.net';
    if (!knownContacts.has(cleanJid)) {
        knownContacts.add(cleanJid);
        try {
            fs.writeFileSync(contactsPath, JSON.stringify(Array.from(knownContacts), null, 2), 'utf8');
        } catch (e) {}
    }
}

// ==============================================================================
// GESTOR DE PAUSAS DEL BOT (Atención Humana / Handoff a la Dra. Aramís o Recepción)
// Cuando un paciente solicita atención humana, el bot se silencia por 24 horas
// para que el personal pueda conversar libremente sin interrupciones automáticas.
// ==============================================================================
const pausasPath = path.join(__dirname, 'pausas_bot.json');
let pausasBot = {};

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
    const cleanId = jid.split(':')[0].replace(/[^0-9]/g, '');
    const expira = pausasBot[cleanId];
    if (!expira) return false;
    if (Date.now() > expira) {
        delete pausasBot[cleanId];
        guardarPausas();
        return false;
    }
    return true;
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
    const expira = Date.now() + (horas * 60 * 60 * 1000);
    pausasBot[cleanId] = expira;
    guardarPausas();
    const fechaExpira = new Date(expira).toLocaleString('es-VE', { timeZone: 'America/Caracas' });
    console.log(`🔇 [PAUSA DE BOT ACTIVADA] Paciente +${cleanId} silenciado por ${horas}h (hasta ${fechaExpira}).`);
}

function pausarHastaSiguienteDia(jid, motivo = 'Atención humana') {
    if (!jid) return;
    const cleanId = jid.split(':')[0].replace(/[^0-9]/g, '');
    const expira = obtenerMedianocheSiguienteCaracas();
    pausasBot[cleanId] = expira;
    guardarPausas();
    const fechaExpira = new Date(expira).toLocaleString('es-VE', { timeZone: 'America/Caracas' });
    console.log(`🔇 [SILENCIO HASTA MAÑANA - ${motivo}] Paciente +${cleanId} silenciado hasta ${fechaExpira}. Solo se permitirá envío manual de PDF.`);
}

function despausarBot(jid) {
    if (!jid) return;
    const cleanId = jid.split(':')[0].replace(/[^0-9]/g, '');
    if (pausasBot[cleanId]) {
        delete pausasBot[cleanId];
        guardarPausas();
        console.log(`🔊 [PAUSA DE BOT REMOVIDA] Bot reactivado para paciente +${cleanId}.`);
    }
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

        const temporizador = setTimeout(() => {
            if (!resuelto) {
                resuelto = true;
                resolve("Estimado paciente, en breve un especialista de *Diagnóstico Citopatológico INLE, C.A.* se pondrá en contacto con usted.");
            }
        }, 4000);

        try {
            const py = spawn('python3', [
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
async function initSessionTable() {
    if (!pool) return;
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS whatsapp_session (
                id VARCHAR(255) PRIMARY KEY,
                data TEXT NOT NULL,
                updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        `);
        console.log('[Supabase Auth] Tabla whatsapp_session verificada en Supabase.');
    } catch (e) {
        console.error('[Error initSessionTable]:', e.message);
    }
}

async function restoreSessionFromDB(authDir) {
    if (!pool) return;
    try {
        if (!fs.existsSync(authDir)) {
            fs.mkdirSync(authDir, { recursive: true });
        }
        const res = await pool.query('SELECT id, data FROM whatsapp_session');
        if (res.rows && res.rows.length > 0) {
            console.log(`[Supabase Auth] 📥 Restaurando ${res.rows.length} archivos de sesión desde Supabase...`);
            for (const row of res.rows) {
                const filePath = path.join(authDir, row.id);
                fs.writeFileSync(filePath, row.data, 'utf-8');
            }
            console.log('[Supabase Auth] ✅ Sesión de WhatsApp restaurada con éxito desde la nube.');
        } else {
            console.log('[Supabase Auth] No hay sesión previa en Supabase. Esperando primer escaneo de QR.');
        }
    } catch (e) {
        console.error('[Error restoreSessionFromDB]:', e.message);
    }
}

async function syncAllSessionFilesToDB(authDir) {
    if (!pool) return;
    try {
        if (!fs.existsSync(authDir)) return;
        const files = fs.readdirSync(authDir);
        for (const fileName of files) {
            const filePath = path.join(authDir, fileName);
            if (fs.statSync(filePath).isFile()) {
                const fileData = fs.readFileSync(filePath, 'utf-8');
                await pool.query(`
                    INSERT INTO whatsapp_session (id, data, updated_at)
                    VALUES ($1, $2, NOW())
                    ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW();
                `, [fileName, fileData]);
            }
        }
        console.log(`[Supabase Auth] 💾 ${files.length} archivos de sesión respaldados en Supabase.`);
    } catch (e) {
        console.error('[Error syncAllSessionFilesToDB]:', e.message);
    }
}

/**
 * Inicia la conexión de WhatsApp con Baileys.
 */
async function conectarWhatsApp() {
    const authDir = path.join(__dirname, 'auth_info_baileys');
    await initSessionTable();
    await restoreSessionFromDB(authDir);

    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        printQRInTerminal: false,
        browser: ['INLE Laboratorio', 'Chrome', '1.0.0']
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
            console.log(' (O abra https://inle.duckdns.org/whatsapp en su navegador)');
            console.log('=============================================================\n');
            qrcodeTerminal.generate(qr, { small: true });
        }

        if (connection === 'open') {
            connectionStatus = 'conectado';
            lastQR = null;
            connectedPhone = sock.user?.id ? sock.user.id.split(':')[0] : 'Conectado';
            console.log(`\n[OK] WhatsApp Conectado exitosamente. Teléfono: +${connectedPhone}`);
            if (sock.user?.id) guardarContacto(sock.user.id);
            syncAllSessionFilesToDB(authDir).catch(() => {});
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            connectionStatus = 'desconectado';
            console.log(`[Aviso] Conexión cerrada (${statusCode}). Reconectando: ${shouldReconnect}`);

            if (shouldReconnect) {
                setTimeout(conectarWhatsApp, 3000);
            } else {
                console.log('[Aviso] Sesión cerrada. Limpiando credenciales para nuevo QR...');
                try {
                    fs.rmSync(authDir, { recursive: true, force: true });
                    if (pool) pool.query('DELETE FROM whatsapp_session').catch(() => {});
                } catch (e) {}
                setTimeout(conectarWhatsApp, 2000);
            }
        }
    });

    // Registrar contactos cuando se sincronicen
    sock.ev.on('contacts.upsert', (contacts) => {
        if (Array.isArray(contacts)) {
            for (const c of contacts) {
                if (c && c.id) guardarContacto(c.id);
            }
        }
    });

    // Sincronizar libreta de contactos y chats del teléfono para difusión de estados
    sock.ev.on('contacts.upsert', (contacts) => {
        if (!contacts) return;
        for (const c of contacts) {
            if (c.id && !c.id.includes('@g.us') && !c.id.includes('broadcast')) {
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
            if (!msg.message || msg.key.fromMe) continue;

            const from = msg.key.remoteJid;
            if (!from || from.endsWith('@g.us') || from.includes('broadcast')) continue;

            guardarContacto(from);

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

            const remitente = from.split('@')[0];
            const nombre = msg.pushName || 'Paciente';

            // CASO 0: Paciente en silencio hasta el siguiente día (solo se permite envío manual de PDF desde TORK)
            if (estaEnPausa(from)) {
                const cleanId = remitente.replace(/[^0-9]/g, '');
                const expiraObj = new Date(pausasBot[cleanId]);
                const expiraStr = expiraObj.toLocaleString('es-VE', { timeZone: 'America/Caracas' });
                console.log(`🔇 [BOT SILENCIADO] Mensaje de ${nombre} (+${remitente}) ignorado hasta ${expiraStr}.`);
                continue;
            }

            // CASO 1: Paciente envió imagen, audio/nota de voz, documento, video o sticker -> NO responder y silenciar hasta mañana
            if (esMultimedia) {
                console.log(`📎 [MULTIMEDIA / ARCHIVO DE ${nombre} (+${remitente})] El bot no responde; queda a cargo del personal hasta mañana.`);
                pausarHastaSiguienteDia(from, 'Multimedia/Archivo enviado');
                continue;
            }

            if (!texto) continue;

            // CASO 2: Paciente pide hablar con la doctora o atención humana -> no responder y silenciar hasta mañana
            const textoNorm = texto.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
            const pideDoctora = /(hablar.*(con|dra|doctora|aramis|alguien|persona|humano|encargad|recepcion)|comunicar.*con|pasar.*con|atender.*con|necesito.*(doctora|dra|aramis|hablar)|quiero.*(doctora|dra|aramis|hablar)|atencion humana|persona real|asesor)/.test(textoNorm);
            if (pideDoctora || texto.trim() === '8') {
                console.log(`👤 [SOLICITUD DE DOCTORA / HUMANO DE ${nombre} (+${remitente})] Sin respuesta automática; silenciando bot hasta mañana.`);
                pausarHastaSiguienteDia(from, 'Pidió hablar con doctora/humano');
                continue;
            }

            console.log(`\n📩 [MENSAJE DE ${nombre} (+${remitente})]: "${texto}"`);

            try {
                const respuesta = await consultarBotPython(texto);
                console.log(`🤖 [RESPUESTA INLE]:\n${respuesta.substring(0, 100)}...\n`);
                await sock.sendMessage(from, { text: respuesta }, { quoted: msg });

                const esAtencionHumana = respuesta.includes("ATENCIÓN PERSONALIZADA") ||
                                         respuesta.includes("Hemos registrado su solicitud para hablar con nuestro equipo");

                if (esAtencionHumana) {
                    pausarHastaSiguienteDia(from, 'Transferencia a humano');
                }
            } catch (err) {
                console.error('[Error respondiendo mensaje]:', err);
            }
        }
    });
}

/**
 * Publica los 3 estados oficiales en WhatsApp Status.
 */
async function publicarEstadosHoy() {
    if (connectionStatus !== 'conectado' || !sock) {
        console.log('[Alerta] No se pueden publicar estados: WhatsApp no está conectado.');
        return { ok: false, error: "WhatsApp no está vinculado. Escanee el código QR primero." };
    }

    console.log('\n[PUBLICANDO ESTADOS DE HOY EN WHATSAPP STATUS]...');
    const estadosDir = path.join(__dirname, 'estados_hoy');

    // 1. Ejecutar el generador de estados en Python para actualizar la tasa BCV
    const genRes = await new Promise((resolve) => {
        execFile('python3', ['generador_estados.py'], { cwd: __dirname }, (error, stdout, stderr) => {
            if (error) {
                console.error('[Error generando estados]:', error.message || error);
                if (stderr) console.error('[Detalle stderr]:', stderr);
                resolve({ ok: false, error: error.message });
            } else {
                console.log(stdout.trim());
                resolve({ ok: true });
            }
        });
    });

    if (!genRes.ok) {
        return { ok: false, error: "Error al generar las imágenes de estados. Revise los registros del servidor." };
    }

    if (!fs.existsSync(estadosDir)) {
        console.log('[Error] No existe la carpeta estados_hoy.');
        return { ok: false, error: "No existe la carpeta con las imágenes de estados." };
    }

    const archivos = fs.readdirSync(estadosDir).filter(f => f.endsWith('.png')).sort();
    if (archivos.length === 0) {
        return { ok: false, error: "No se encontraron imágenes en la carpeta de estados." };
    }

    // Preparar lista de destinatarios (en multi-device se requiere statusJidList)
    const myJid = sock.user?.id ? (sock.user.id.split(':')[0] + '@s.whatsapp.net') : null;
    const recipients = Array.from(knownContacts);
    if (myJid && !recipients.includes(myJid)) {
        recipients.push(myJid);
    }
    // Si la lista solo tiene 1 persona (el remitente), no usamos statusJidList restrictivo
    const sendOptions = recipients.length > 1 ? { statusJidList: recipients } : {};

    let subidos = 0;
    for (const archivo of archivos) {
        const rutaImg = path.join(estadosDir, archivo);
        const caption = CAPTIONS[archivo] || "Diagnóstico Citopatológico INLE, C.A.";
        console.log(` -> Subiendo estado: ${archivo}... (Audiencia: ${recipients.length} contactos)`);

        try {
            const buffer = fs.readFileSync(rutaImg);
            await sock.sendMessage('status@broadcast', {
                image: buffer,
                caption: caption
            }, sendOptions);
            subidos++;
            console.log(`    [OK] Estado '${archivo}' publicado exitosamente.`);
            await new Promise(r => setTimeout(r, 2000));
        } catch (e) {
            console.error(`    [Error subiendo ${archivo}]:`, e.message || e);
        }
    }

    console.log(`[FIN] Proceso completado. Subidos ${subidos}/${archivos.length} estados.\n`);
    return { ok: subidos > 0, subidos, total: archivos.length };
}

// Programador Cron: Todos los días a las 00:00 (Medianoche hora Venezuela)
cron.schedule('0 0 * * *', () => {
    console.log('\n[00:00 DETECTADO] Iniciando ciclo automático diario de estados...');
    publicarEstadosHoy();
}, {
    timezone: "America/Caracas"
});

// ==============================================================================
// RUTAS Y PANEL WEB (Accesible en /whatsapp)
// ==============================================================================

app.get(['/api/ping', '/whatsapp/api/ping'], (req, res) => {
    res.json({ status: 'ok', service: 'inle-whatsapp-bot', connection: connectionStatus, time: new Date().toISOString() });
});

app.get(['/', '/whatsapp'], async (req, res) => {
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
            </div>
            <div class="mt-6 flex flex-col sm:flex-row items-center justify-center gap-3">
                <button onclick="publicarEstadosAhora()" class="w-full sm:w-auto px-6 py-3 bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white font-bold text-sm rounded-xl shadow-lg transition-all flex items-center justify-center gap-2">
                    📲 Publicar los 3 Estados en WhatsApp Ahora
                </button>
                <button onclick="cerrarBotAhora()" class="w-full sm:w-auto px-6 py-3 bg-rose-600 hover:bg-rose-500 active:scale-95 text-white font-bold text-sm rounded-xl shadow-lg transition-all flex items-center justify-center gap-2">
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
        </div>

        <script>
            function getApiUrl(endpoint) {
                return '/whatsapp' + endpoint;
            }

            function getAuthHeaders() {
                const token = sessionStorage.getItem('wa_api_token') || '';
                return token ? { 'Authorization': 'Bearer ' + token } : {};
            }

            async function fetchWithAuth(endpoint, options = {}) {
                let headers = { ...(options.headers || {}), ...getAuthHeaders() };
                let res = await fetch(getApiUrl(endpoint), { ...options, headers });
                if (res.status === 404) {
                    res = await fetch(endpoint, { ...options, headers });
                }
                if (res.status === 401) {
                    const token = prompt('Ingrese el token de seguridad (WHATSAPP_API_TOKEN):');
                    if (token) {
                        sessionStorage.setItem('wa_api_token', token.trim());
                        headers = { ...(options.headers || {}), 'Authorization': 'Bearer ' + token.trim() };
                        res = await fetch(getApiUrl(endpoint), { ...options, headers });
                        if (res.status === 404) {
                            res = await fetch(endpoint, { ...options, headers });
                        }
                    }
                }
                return res;
            }

            async function publicarEstadosAhora() {
                const msg = document.getElementById('status-msg');
                msg.innerText = '⏳ Consultando tasa BCV y subiendo los 3 estados a WhatsApp...';
                msg.className = 'text-xs text-emerald-300 mt-3 font-semibold animate-pulse';
                try {
                    const res = await fetchWithAuth('/api/publicar-estados', { method: 'POST' });
                    const data = await res.json();
                    if (data.ok) {
                        msg.innerText = '✅ ' + data.mensaje;
                        msg.className = 'text-xs text-emerald-400 mt-3 font-semibold';
                    } else {
                        msg.innerText = '⚠️ ' + (data.mensaje || 'No se pudieron publicar.');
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

// Endpoint para publicar estados
app.post(['/api/publicar-estados', '/whatsapp/api/publicar-estados'], requireApiAuth, async (req, res) => {
    try {
        const resultado = await publicarEstadosHoy();
        if (resultado.ok) {
            res.json({ ok: true, mensaje: `¡Los ${resultado.subidos} estados se publicaron exitosamente en WhatsApp!` });
        } else {
            res.json({ ok: false, mensaje: resultado.error || "No se pudieron publicar los estados." });
        }
    } catch (e) {
        res.status(500).json({ ok: false, mensaje: e.toString() });
    }
});

// Endpoint para cerrar sesión y desconectar el bot
app.post(['/api/cerrar-bot', '/whatsapp/api/cerrar-bot', '/api/desconectar'], requireApiAuth, async (req, res) => {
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
        if (pool) {
            await pool.query('DELETE FROM whatsapp_session').catch(() => {});
            console.log('[OK] Sesión eliminada de Supabase.');
        }

        setTimeout(() => {
            conectarWhatsApp();
        }, 1500);

        res.json({ ok: true, mensaje: "Sesión cerrada correctamente. El bot se ha desconectado." });
    } catch (e) {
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
    if (!waNumber) return { waNumber: '', jid: '', exists: false };
    try {
        if (sock && typeof sock.onWhatsApp === 'function') {
            const res = await sock.onWhatsApp(waNumber);
            if (Array.isArray(res) && res.length > 0) {
                return { waNumber, jid: res[0].jid || fallbackJid, exists: !!res[0].exists };
            }
            return { waNumber, jid: fallbackJid, exists: false };
        }
    } catch (e) {
        console.log('[Aviso onWhatsApp fallback]:', e.message);
    }
    return { waNumber, jid: fallbackJid, exists: true };
}

// Endpoint para enviar documentos e informes firmados digitalmente a pacientes
app.post(['/api/enviar-documento', '/whatsapp/api/enviar-documento'], requireApiAuth, async (req, res) => {
    try {
        if (connectionStatus !== 'conectado' || !sock) {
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

        const { waNumber, jid, exists } = await resolverJidWhatsApp(telefono);
        if (!waNumber || waNumber.length < 10) {
            return res.status(400).json({ ok: false, error: `Número de teléfono inválido: ${telefono}` });
        }
        if (!exists) {
            return res.status(400).json({ ok: false, error: `El número +${waNumber} no parece tener cuenta activa de WhatsApp.` });
        }

        guardarContacto(jid);

        const safeFileName = path.basename(fileName || 'Informe_Medico.pdf');
        const mime = safeFileName.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

        await sock.sendMessage(jid, {
            document: fileBuffer,
            mimetype: mime,
            fileName: safeFileName,
            caption: caption || "Informe Médico - Diagnóstico Citopatológico INLE, C.A."
        });

        console.log(`[OK] Informe '${safeFileName}' enviado exitosamente a +${waNumber} (${jid})`);
        res.json({ ok: true, mensaje: `Informe enviado con éxito a +${waNumber}` });
    } catch (e) {
        console.error('[Error enviando documento por WhatsApp]:', e);
        res.status(500).json({ ok: false, error: e.message });
    }
});

// Endpoint para enviar mensaje de texto a un paciente
app.post(['/api/enviar-mensaje', '/whatsapp/api/enviar-mensaje'], requireApiAuth, async (req, res) => {
    try {
        if (connectionStatus !== 'conectado' || !sock) {
            return res.status(400).json({ ok: false, error: "El bot de WhatsApp no está vinculado actualmente." });
        }
        const { telefono, mensaje } = req.body;
        if (!telefono || !mensaje) {
            return res.status(400).json({ ok: false, error: "Faltan parámetros (teléfono o mensaje)." });
        }

        const { waNumber, jid, exists } = await resolverJidWhatsApp(telefono);
        if (!waNumber || waNumber.length < 10) {
            return res.status(400).json({ ok: false, error: `Número de teléfono inválido: ${telefono}` });
        }
        if (!exists) {
            return res.status(400).json({ ok: false, error: `El número +${waNumber} no tiene WhatsApp activo.` });
        }

        // Si el chat está silenciado hasta el día siguiente, no enviar mensajes automáticos de texto (solo PDFs manuales)
        if (estaEnPausa(jid)) {
            return res.json({ ok: false, silenciado: true, mensaje: `Chat +${waNumber} en silencio hasta mañana (solo se permite envío manual de PDF).` });
        }

        guardarContacto(jid);

        await sock.sendMessage(jid, { text: mensaje });
        console.log(`[OK] Mensaje de registro/notificación enviado a +${waNumber} (${jid})`);
        res.json({ ok: true, mensaje: `Mensaje enviado a +${waNumber}` });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

// Endpoint para consultar las pausas activas del bot (atención personalizada)
app.get(['/api/pausas-bot', '/whatsapp/api/pausas-bot'], (req, res) => {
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
    pausarBot(telefono, h);
    res.json({ ok: true, mensaje: `Bot silenciado para ${telefono} por ${h} horas (atención humana).` });
});

// Endpoint para reactivar el bot antes de que expiren las 24 horas
app.post(['/api/despausar-bot', '/whatsapp/api/despausar-bot'], requireApiAuth, (req, res) => {
    const { telefono } = req.body;
    if (!telefono) {
        return res.status(400).json({ ok: false, error: "Indique el número de teléfono." });
    }
    despausarBot(telefono);
    res.json({ ok: true, mensaje: `Bot reactivado exitosamente para ${telefono}.` });
});

app.listen(PORT, () => {
    console.log(`\n=============================================================`);
    console.log(` SERVIDOR WHATSAPP INLE ESCUCHANDO EN PUERTO ${PORT}`);
    console.log(` Panel web: http://localhost:${PORT}`);
    console.log(`=============================================================\n`);
    conectarWhatsApp();
});
