const express = require('express');
const mysql = require('mysql2/promise');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const OPENPLAY_CAPACITY = 8;
const connectionConfig = {
    host: process.env.MYSQL_HOST || 'localhost',
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER || 'root',
    password: process.env.MYSQL_PASSWORD || ''
};
const MYSQL_DATABASE = process.env.MYSQL_DATABASE || 'dnkq';
let pool = null;

app.use(express.json({ limit: '25mb' }));

app.get('/api/state', async (req, res) => {
    if (!pool) {
        return res.json({ state: null, database: false });
    }
    try {
        const [rows] = await pool.execute('SELECT data FROM app_state WHERE id = 1');
        const state = rows.length ? rows[0].data : null;
        res.json({ state: typeof state === 'string' ? JSON.parse(state) : state, database: true });
    } catch (error) {
        console.error('Could not load application state:', error.message || error.code || String(error));
        res.status(500).json({ error: 'Could not load application data from MySQL.' });
    }
});

app.put('/api/state', async (req, res) => {
    const state = req.body && req.body.state;
    if (!state || typeof state !== 'object'
        || !Array.isArray(state.users)
        || !Array.isArray(state.bookings)
        || !Array.isArray(state.openplays)
        || !Array.isArray(state.orders)
        || !Array.isArray(state.items)
        || !Array.isArray(state.inquiries)
        || !state.settings || typeof state.settings !== 'object') {
        return res.status(400).json({ error: 'Invalid application state.' });
    }
    if (state.openplays.some(session => !session || !Array.isArray(session.players) || session.players.length > OPENPLAY_CAPACITY)) {
        return res.status(400).json({ error: `OpenPlay sessions can have at most ${OPENPLAY_CAPACITY} players.` });
    }
    if (state.inquiries.some(inquiry => !inquiry
        || typeof inquiry.id !== 'string'
        || typeof inquiry.userId !== 'string'
        || typeof inquiry.name !== 'string'
        || typeof inquiry.username !== 'string'
        || typeof inquiry.contact !== 'string'
        || !['Inquiry', 'Suggestion'].includes(inquiry.category)
        || typeof inquiry.message !== 'string'
        || inquiry.message.trim().length < 5
        || inquiry.message.length > 2000
        || typeof inquiry.created !== 'string')) {
        return res.status(400).json({ error: 'Invalid inquiry data.' });
    }
    if (state.users.some(user => user && user.caption !== undefined
        && (typeof user.caption !== 'string' || user.caption.length > 280))) {
        return res.status(400).json({ error: 'Profile descriptions must be 280 characters or fewer.' });
    }
    if (!pool) {
        return res.status(503).json({ error: 'MySQL is unavailable. Changes are saved in browser storage.' });
    }

    const connection = await pool.getConnection();
    try {
        await connection.beginTransaction();
        const [currentRows] = await connection.execute(
            `SELECT
                JSON_UNQUOTE(JSON_EXTRACT(data, '$.settings.playerSeedVersion')) AS version,
                JSON_EXTRACT(data, '$.inquiries') AS inquiries
             FROM app_state WHERE id = 1 FOR UPDATE`
        );
        if (currentRows.length && Number(currentRows[0].version) > Number(state.settings.playerSeedVersion || 0)) {
            await connection.rollback();
            return res.status(409).json({ error: 'Application data is out of date. Refresh the page and try again.' });
        }
        if (currentRows.length) {
            const storedInquiries = typeof currentRows[0].inquiries === 'string'
                ? JSON.parse(currentRows[0].inquiries)
                : currentRows[0].inquiries;
            if (Array.isArray(storedInquiries)) {
                const storedIds = new Set(storedInquiries.map(inquiry => inquiry.id));
                state.inquiries = [
                    ...storedInquiries,
                    ...state.inquiries.filter(inquiry => !storedIds.has(inquiry.id))
                ];
            }
        }

        await connection.execute(
            `INSERT INTO app_state (id, data) VALUES (1, ?)
             ON DUPLICATE KEY UPDATE data = VALUES(data)`,
            [JSON.stringify(state)]
        );
        await syncReadableTables(connection, state);
        await connection.commit();
        res.json({ ok: true });
    } catch (error) {
        await connection.rollback();
        console.error('Could not save application state:', error.message || error.code || String(error));
        res.status(500).json({ error: 'Could not save application data to MySQL.' });
    } finally {
        connection.release();
    }
});

app.use(express.static(__dirname));

app.get('/api/health', (req, res) => {
    res.json({ ok: true, database: Boolean(pool), databaseName: pool ? MYSQL_DATABASE : null });
});

app.use((error, req, res, next) => {
    console.error('Request error:', error.message || error.code || String(error));
    res.status(error.status || 500).json({ error: 'The request could not be processed.' });
});

async function replaceRows(connection, table, columns, rows) {
    await connection.execute(`DELETE FROM \`${table}\``);
    if (!rows.length) return;

    const columnList = columns.map(column => `\`${column}\``).join(', ');
    const placeholders = columns.map(() => '?').join(', ');
    const sql = `INSERT INTO \`${table}\` (${columnList}) VALUES (${placeholders})`;
    for (const row of rows) {
        await connection.execute(sql, row);
    }
}

async function syncReadableTables(connection, state) {
    await replaceRows(connection, 'users',
        ['id', 'role', 'name', 'caption', 'username', 'contact', 'joined', 'preferences'],
        state.users.map(user => [
            user.id, user.role, user.name, user.caption || '', user.username, user.contact, user.joined,
            JSON.stringify(user.preferences || {})
        ]));

    await replaceRows(connection, 'inquiries',
        ['id', 'user_id', 'name', 'username', 'contact', 'category', 'message', 'created'],
        (state.inquiries || []).map(inquiry => [
            inquiry.id, inquiry.userId, inquiry.name, inquiry.username, inquiry.contact,
            inquiry.category, inquiry.message, inquiry.created
        ]));

    await replaceRows(connection, 'bookings',
        ['id', 'user_id', 'booking_date', 'type', 'hours', 'price', 'status', 'created'],
        state.bookings.map(booking => [
            booking.id, booking.userId, booking.date, booking.type,
            JSON.stringify(booking.hours || []), booking.price, booking.status, booking.created || null
        ]));

    await replaceRows(connection, 'orders',
        ['id', 'user_id', 'total', 'status', 'created'],
        state.orders.map(order => [order.id, order.userId, order.total, order.status, order.created || null]));

    await replaceRows(connection, 'order_items',
        ['order_id', 'item_id', 'name', 'type', 'price', 'quantity'],
        state.orders.flatMap(order => (order.items || []).map(item => [
            order.id, item.id, item.name, item.type, item.price, item.qty
        ])));

    await replaceRows(connection, 'items',
        ['id', 'name', 'type', 'price', 'stock'],
        state.items.map(item => [item.id, item.name, item.type, item.price, item.stock]));

    await replaceRows(connection, 'openplays',
        ['id', 'session_date', 'start_hour', 'status', 'price'],
        state.openplays.map(session => [
            session.id, session.date, session.startHour, session.status, session.price
        ]));

    await replaceRows(connection, 'openplay_players',
        ['session_id', 'user_id', 'is_paid'],
        state.openplays.flatMap(session => (session.players || []).map(userId => [
            session.id, userId, (session.paidPlayers || []).includes(userId)
        ])));

    await replaceRows(connection, 'settings', ['setting_key', 'setting_value'],
        Object.entries(state.settings).map(([key, value]) => [key, JSON.stringify(value)]));
}

async function startServer() {
    let databaseReady = false;
    try {
        const setupConnection = await mysql.createConnection(connectionConfig);
        await setupConnection.execute(
            `CREATE DATABASE IF NOT EXISTS \`${MYSQL_DATABASE.replace(/`/g, '``')}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
        );
        await setupConnection.end();

        pool = mysql.createPool({
            ...connectionConfig,
            database: MYSQL_DATABASE,
            waitForConnections: true,
            connectionLimit: 10
        });
        await pool.query('SELECT 1');
        await pool.execute(`
            CREATE TABLE IF NOT EXISTS app_state (
                id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
                data JSON NOT NULL,
                updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
                    ON UPDATE CURRENT_TIMESTAMP
            )
        `);
        const readableTableDefinitions = [
            `CREATE TABLE IF NOT EXISTS users (
                id VARCHAR(191) NOT NULL PRIMARY KEY,
                role VARCHAR(32) NOT NULL,
                name VARCHAR(191) NOT NULL,
                caption VARCHAR(280) NOT NULL DEFAULT '',
                username VARCHAR(191) NOT NULL,
                contact VARCHAR(64) NOT NULL,
                joined VARCHAR(40) NULL,
                preferences JSON NOT NULL
            )`,
            `CREATE TABLE IF NOT EXISTS inquiries (
                id VARCHAR(191) NOT NULL PRIMARY KEY,
                user_id VARCHAR(191) NOT NULL,
                name VARCHAR(191) NOT NULL,
                username VARCHAR(191) NOT NULL,
                contact VARCHAR(64) NOT NULL,
                category VARCHAR(32) NOT NULL,
                message TEXT NOT NULL,
                created VARCHAR(40) NOT NULL,
                INDEX (user_id),
                INDEX (created)
            )`,
            `CREATE TABLE IF NOT EXISTS bookings (
                id VARCHAR(191) NOT NULL PRIMARY KEY,
                user_id VARCHAR(191) NOT NULL,
                booking_date DATE NOT NULL,
                type VARCHAR(32) NOT NULL,
                hours JSON NOT NULL,
                price DECIMAL(10,2) NOT NULL,
                status VARCHAR(64) NOT NULL,
                created VARCHAR(40) NULL,
                INDEX (user_id),
                INDEX (booking_date)
            )`,
            `CREATE TABLE IF NOT EXISTS orders (
                id VARCHAR(191) NOT NULL PRIMARY KEY,
                user_id VARCHAR(191) NOT NULL,
                total DECIMAL(10,2) NOT NULL,
                status VARCHAR(64) NOT NULL,
                created VARCHAR(40) NULL,
                INDEX (user_id)
            )`,
            `CREATE TABLE IF NOT EXISTS order_items (
                order_id VARCHAR(191) NOT NULL,
                item_id VARCHAR(191) NOT NULL,
                name VARCHAR(191) NOT NULL,
                type VARCHAR(32) NOT NULL,
                price DECIMAL(10,2) NOT NULL,
                quantity INT UNSIGNED NOT NULL,
                PRIMARY KEY (order_id, item_id)
            )`,
            `CREATE TABLE IF NOT EXISTS items (
                id VARCHAR(191) NOT NULL PRIMARY KEY,
                name VARCHAR(191) NOT NULL,
                type VARCHAR(32) NOT NULL,
                price DECIMAL(10,2) NOT NULL,
                stock INT NOT NULL
            )`,
            `CREATE TABLE IF NOT EXISTS openplays (
                id VARCHAR(191) NOT NULL PRIMARY KEY,
                session_date DATE NOT NULL,
                start_hour TINYINT UNSIGNED NOT NULL,
                status VARCHAR(32) NOT NULL,
                price DECIMAL(10,2) NOT NULL
            )`,
            `CREATE TABLE IF NOT EXISTS openplay_players (
                session_id VARCHAR(191) NOT NULL,
                user_id VARCHAR(191) NOT NULL,
                is_paid BOOLEAN NOT NULL DEFAULT FALSE,
                PRIMARY KEY (session_id, user_id),
                INDEX (user_id)
            )`,
            `CREATE TABLE IF NOT EXISTS settings (
                setting_key VARCHAR(100) NOT NULL PRIMARY KEY,
                setting_value JSON NOT NULL
            )`
        ];
        for (const definition of readableTableDefinitions) {
            await pool.execute(definition);
        }
        const [captionColumns] = await pool.query("SHOW COLUMNS FROM users LIKE 'caption'");
        if (!captionColumns.length) {
            await pool.execute("ALTER TABLE users ADD COLUMN caption VARCHAR(280) NOT NULL DEFAULT '' AFTER name");
        }
        const [stateRows] = await pool.execute('SELECT data FROM app_state WHERE id = 1');
        if (stateRows.length) {
            const state = typeof stateRows[0].data === 'string'
                ? JSON.parse(stateRows[0].data)
                : stateRows[0].data;
            const connection = await pool.getConnection();
            try {
                await connection.beginTransaction();
                await syncReadableTables(connection, state);
                await connection.commit();
            } catch (error) {
                await connection.rollback();
                throw error;
            } finally {
                connection.release();
            }
        }
        databaseReady = true;
    } catch (error) {
        console.error('Could not connect to MySQL. Check your .env settings and ensure the database exists:', error.message || error.code || String(error));
    }

    app.listen(PORT, () => {
        console.log(`Server is running on http://localhost:${PORT}`);
        if (!databaseReady) {
            console.warn('MySQL is unavailable; the app will use browser storage until the database is configured.');
        }
    });
}

startServer().catch(error => {
    console.error('Could not start the web server:', error.message || error.code || String(error));
    process.exitCode = 1;
});